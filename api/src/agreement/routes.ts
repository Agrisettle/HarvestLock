import type { FastifyInstance } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import { BadRequestError } from "../errors.js";
import { fetchCanonicalTerms, hashTerms, type CanonicalTerms } from "./terms.js";
import { renderAgreementPdf, extractTermsHash } from "./pdf.js";
import { AGREEMENT_LABELS, isAgreementLocale, type AgreementLocale } from "./labels.js";
import { upsertAgreementHash, findContractIdByTermsHash } from "../db/agreementHashes.js";

function requireContractId(contractId: string) {
  if (!StrKey.isValidContract(contractId)) throw new BadRequestError(`not a valid contract ID: ${contractId}`);
}

function localeFromQuery(query: unknown): AgreementLocale {
  const lang = (query as { lang?: unknown } | null)?.lang;
  if (lang === undefined) return "en";
  if (!isAgreementLocale(lang)) throw new BadRequestError(`lang must be one of en, yo, ha, ig; got "${String(lang)}"`);
  return lang;
}

export interface AgreementRouteOptions {
  /** Overrides how terms are read from the chain (tests); production reads live via get_commitment/get_oracle_config. */
  fetchTerms?: (contractId: string) => Promise<CanonicalTerms>;
}

/** Signed agreement PDF generation and verification (#556): docs/agreement-pdf.md. */
export async function agreementRoutes(app: FastifyInstance, opts: AgreementRouteOptions = {}) {
  const fetchTerms = opts.fetchTerms ?? fetchCanonicalTerms;

  // Structured terms + localized labels, for coop-pwa/buyer-app to render
  // the bilingual on-screen view the PDF itself can't carry (see pdf.ts's
  // doc comment on why the PDF stays English-only).
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/agreement/terms", async (req) => {
    const { contractId } = req.params;
    requireContractId(contractId);
    const locale = localeFromQuery(req.query);
    const terms = await fetchTerms(contractId);
    return { terms, labels: AGREEMENT_LABELS[locale], locale };
  });

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/agreement.pdf", async (req, reply) => {
    const { contractId } = req.params;
    requireContractId(contractId);
    const terms = await fetchTerms(contractId);
    const termsHash = hashTerms(terms);
    const pdfBytes = await renderAgreementPdf(terms, termsHash);
    await upsertAgreementHash(contractId, termsHash, "en");
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `attachment; filename="agreement-${contractId}.pdf"`)
      .header("x-terms-hash", termsHash)
      .header("cache-control", "private, no-store")
      .send(Buffer.from(pdfBytes));
  });

  // Upload a previously-generated agreement PDF, get back which commitment
  // (if any) its embedded terms hash matches. The PDF travels as base64 in
  // a JSON body, matching how other binary payloads already go over this
  // API (e.g. signedEntryXdr) rather than adding a multipart dependency.
  app.post<{ Body: { fileBase64?: string } }>("/commitments/agreement/verify", async (req) => {
    const { fileBase64 } = req.body ?? {};
    if (typeof fileBase64 !== "string" || fileBase64.length === 0) {
      throw new BadRequestError("fileBase64 is required");
    }
    let pdfBytes: Buffer;
    try {
      pdfBytes = Buffer.from(fileBase64, "base64");
    } catch {
      throw new BadRequestError("fileBase64 is not valid base64");
    }

    let termsHash: string | null;
    try {
      termsHash = await extractTermsHash(pdfBytes);
    } catch {
      throw new BadRequestError("fileBase64 is not a readable PDF");
    }
    if (!termsHash) {
      return { matches: false, contractId: null, reason: "not a HarvestLock agreement PDF" };
    }

    const contractId = await findContractIdByTermsHash(termsHash);
    if (!contractId) {
      return { matches: false, contractId: null, reason: "no commitment's generated agreement has this terms hash" };
    }
    return { matches: true, contractId };
  });
}
