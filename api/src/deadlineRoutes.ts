import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.js";
import { deletePartyContact, getPartyContact, setPartyContact } from "./deadlines.js";
import { isOperator, sep53Hash } from "./payouts/routes.js";
import { normalizeNigerianPhone } from "./sms/provider.js";

/**
 * Party contact registration for deadline reminders (#544): how a
 * party can be reached by SMS/email. The API has no session layer
 * yet, so — like the payouts board — a party proves key possession
 * with a SEP-53 signature over
 * `HarvestLock:contact:<address>:<timestamp-ms>:<sha256(email|phone)>`,
 * binding the signature to the exact contact values being set, with
 * x-party-address / x-timestamp / x-signature headers. Reads and
 * erasure are allowed for the address itself or the operator.
 * Erasure (DELETE) removes the row; queued reminders re-read the
 * contact at send time and are then skipped, never sent stale.
 */

export const contactMessage = (address: string, timestampMs: string, email: string | null, phone: string | null): string => {
  const digest = createHash("sha256").update(`${email ?? ""}|${phone ?? ""}`).digest("hex");
  return `HarvestLock:contact:${address}:${timestampMs}:${digest}`;
};

const CONTACT_SESSION_MS = 10 * 60_000;

function verifyContactSignature(
  req: FastifyRequest,
  address: string,
  contact: { email: string | null; phone: string | null },
): void {
  const signer = req.headers["x-party-address"];
  const timestamp = req.headers["x-timestamp"];
  const signature = Buffer.from(String(req.headers["x-signature"] ?? ""), "base64");
  const normalizedPhone = contact.phone ? normalizeNigerianPhone(contact.phone) : null;
  const signedPhone = contact.phone && normalizedPhone ? normalizedPhone : contact.phone;
  const ok =
    signer === address &&
    typeof timestamp === "string" &&
    /^\d{13}$/.test(timestamp) &&
    Math.abs(Date.now() - Number(timestamp)) <= CONTACT_SESSION_MS &&
    signature.length === 64 &&
    Keypair.fromPublicKey(address).verify(sep53Hash(contactMessage(address, timestamp, contact.email, signedPhone)), signature);
  if (!ok) {
    throw new ForbiddenError("sign as this address over the contact values (x-party-address, x-timestamp, x-signature)");
  }
}

function requireSelfOrOperator(req: FastifyRequest, address: string): boolean {
  if (isOperator(req)) return true;
  const signer = req.headers["x-party-address"];
  if (typeof signer === "string" && signer === address) {
    const timestamp = req.headers["x-timestamp"];
    const signature = Buffer.from(String(req.headers["x-signature"] ?? ""), "base64");
    return (
      typeof timestamp === "string" &&
      /^\d{13}$/.test(timestamp) &&
      Math.abs(Date.now() - Number(timestamp)) <= CONTACT_SESSION_MS &&
      signature.length === 64 &&
      Keypair.fromPublicKey(address).verify(sep53Hash(contactMessage(address, timestamp, null, null)), signature)
    );
  }
  return false;
}

export function registerDeadlineContactRoutes(app: FastifyInstance): void {
  app.put<{ Params: { address: string }; Body: { email?: string | null; phone?: string | null } }>(
    "/parties/:address/contact",
    async (req) => {
      const { address } = req.params;
      if (!StrKey.isValidEd25519PublicKey(address)) {
        throw new BadRequestError(`not a valid public key: ${address}`);
      }
      const email = typeof req.body?.email === "string" && req.body.email.trim() ? req.body.email.trim() : null;
      const phone = typeof req.body?.phone === "string" && req.body.phone.trim() ? req.body.phone.trim() : null;
      if (!email && !phone) throw new BadRequestError("provide an email or a phone number");
      verifyContactSignature(req, address, { email, phone });
      try {
        return { contact: await setPartyContact(address, { email, phone }) };
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : String(err));
      }
    },
  );

  app.get<{ Params: { address: string } }>("/parties/:address/contact", async (req) => {
    const { address } = req.params;
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new BadRequestError(`not a valid public key: ${address}`);
    }
    if (!requireSelfOrOperator(req, address)) {
      throw new ForbiddenError("only the address itself (signed) or the operator can read a party contact");
    }
    const contact = await getPartyContact(address);
    if (!contact) throw new NotFoundError(`no contact on file for ${address}`);
    return { contact };
  });

  app.delete<{ Params: { address: string } }>("/parties/:address/contact", async (req) => {
    const { address } = req.params;
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new BadRequestError(`not a valid public key: ${address}`);
    }
    if (!requireSelfOrOperator(req, address)) {
      throw new ForbiddenError("only the address itself (signed) or the operator can erase a party contact");
    }
    if (!(await deletePartyContact(address))) {
      throw new NotFoundError(`no contact on file for ${address}`);
    }
    return { deleted: true };
  });
}
