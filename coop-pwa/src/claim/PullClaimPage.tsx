import { useCallback, useEffect, useState } from "react";
import { claimT, detectClaimLocale, CLAIM_LOCALES, type ClaimKey, type ClaimLocale } from "./claimI18n";
import {
  isOneTimeCode,
  isStellarAccount,
  isWellFormedProof,
  normalizePhone,
  pullClaimErrorCode,
  type PullClaimProof,
} from "../../../packages/core/src/pullClaim";
import { formatTokenAmount } from "../amount";

const API_URL: string =
  (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:3000";

type Step = "phone" | "code" | "review" | "done";
type Destination = "wallet" | "sdp";

async function call<T>(base: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${base}${path}`, init);
  if (!res.ok) {
    let code: string | undefined;
    try {
      code = ((await res.json()) as { code?: string }).code;
    } catch {
      /* body is optional */
    }
    throw new Error(pullClaimErrorCode(res.status, code));
  }
  return (await res.json()) as T;
}

const json = (body: unknown, session?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) },
  body: JSON.stringify(body),
});

/**
 * Member self-service claim for pull-based payouts (#627): verify by phone,
 * see the amount, fetch the Merkle proof, and claim to a wallet or via SDP.
 * The network fee is sponsored server-side, so the member needs no XLM.
 * Text-only and dependency-free to stay light on slow connections.
 */
export function PullClaimPage({ token, apiBaseUrl = API_URL }: { token: string; apiBaseUrl?: string }) {
  const [locale, setLocale] = useState<ClaimLocale>(() => detectClaimLocale(navigator.language));
  const [step, setStep] = useState<Step>("phone");
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [session, setSession] = useState("");
  const [proof, setProof] = useState<PullClaimProof | null>(null);
  const [destination, setDestination] = useState<Destination>("wallet");
  const [address, setAddress] = useState("");
  const [txHash, setTxHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = useCallback((key: ClaimKey) => claimT(locale, key), [locale]);
  const base = `${apiBaseUrl}/claims/pull/${encodeURIComponent(token)}`;

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      const code = err instanceof Error ? err.message : "unknown";
      const key = (
        {
          already_claimed: "pull.alreadyClaimed",
          invalid_proof: "pull.invalidProof",
          verification_failed: "pull.verifyFailed",
          expired: "pull.expired",
        } as Record<string, ClaimKey>
      )[code];
      setError(t(key ?? "pull.error"));
    } finally {
      setBusy(false);
    }
  }

  const sendCode = () => {
    const normalized = normalizePhone(phone);
    if (!normalized) return setError(t("pull.badPhone"));
    void run(async () => {
      await call(base, "/verify/start", json({ phone: normalized }));
      setStep("code");
    });
  };

  const confirmCode = () => {
    const normalized = normalizePhone(phone);
    if (!normalized || !isOneTimeCode(code)) return setError(t("pull.badCode"));
    void run(async () => {
      const { session: s } = await call<{ session: string }>(
        base,
        "/verify/confirm",
        json({ phone: normalized, code: code.trim() }),
      );
      const { proof: p } = await call<{ proof: PullClaimProof }>(base, "/proof", {
        headers: { authorization: `Bearer ${s}` },
      });
      if (!isWellFormedProof(p)) throw new Error("invalid_proof");
      setSession(s);
      setProof(p);
      setStep("review");
    });
  };

  const submit = () => {
    if (destination === "wallet" && !isStellarAccount(address)) return setError(t("pull.badAddress"));
    void run(async () => {
      const res = await call<{ txHash: string }>(
        base,
        "/submit",
        json({ destination, ...(destination === "wallet" ? { address: address.trim() } : {}) }, session),
      );
      setTxHash(res.txHash);
      setStep("done");
    });
  };

  return (
    <main className="claim-page">
      <header className="claim-header">
        <div>
          <h1>{t("pull.title")}</h1>
          <p className="claim-subtitle">{t("pull.subtitle")}</p>
        </div>
        <label className="claim-language">
          <span className="sr-only">{t("languageLabel")}</span>
          <select aria-label={t("languageLabel")} value={locale} onChange={(e) => setLocale(e.target.value as ClaimLocale)}>
            {CLAIM_LOCALES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </header>

      {error && (
        <div className="claim-error" role="alert">
          <p>{error}</p>
        </div>
      )}

      {step === "phone" && (
        <section className="claim-card">
          <label>
            {t("pull.phoneLabel")}
            <input type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </label>
          <button type="button" disabled={busy} onClick={sendCode}>
            {t("pull.sendCode")}
          </button>
        </section>
      )}

      {step === "code" && (
        <section className="claim-card">
          <label>
            {t("pull.codeLabel")}
            <input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <button type="button" disabled={busy} onClick={confirmCode}>
            {t("pull.verify")}
          </button>
        </section>
      )}

      {step === "review" && proof && (
        <section className="claim-card">
          <p className="claim-amount-label">{t("amountLabel")}</p>
          <p className="claim-amount" data-testid="claim-amount">
            {formatTokenAmount(proof.amount)}
          </p>
          <fieldset>
            <legend>{t("pull.destination")}</legend>
            <label>
              <input type="radio" name="dest" checked={destination === "wallet"} onChange={() => setDestination("wallet")} />
              {t("pull.toWallet")}
            </label>
            <label>
              <input type="radio" name="dest" checked={destination === "sdp"} onChange={() => setDestination("sdp")} />
              {t("pull.toSdp")}
            </label>
          </fieldset>
          {destination === "wallet" && (
            <label>
              {t("pull.addressLabel")}
              <input className="claim-mono" value={address} onChange={(e) => setAddress(e.target.value)} />
            </label>
          )}
          <p className="claim-prompt">{t("pull.feeNote")}</p>
          <button type="button" disabled={busy} onClick={submit}>
            {t("pull.claim")}
          </button>
        </section>
      )}

      {step === "done" && (
        <section className="claim-card">
          <p className="claim-chosen" role="status">
            {t("pull.done")}
          </p>
          <p className="claim-mono">{txHash}</p>
        </section>
      )}
    </main>
  );
}
