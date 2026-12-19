import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CommitmentDetail, MediationEntry } from "../api";
import {
  acceptMediationOffer,
  getMediationThread,
  postMediationMessage,
  postMediationOffer,
  withdrawMediationOffer,
} from "../api";
import { bpsPercent, signAction, type MediationAction } from "../mediation";
import { signMessage } from "../wallet";
import { hasTranslationKey, useI18n, type Translate } from "../i18n";

const POLL_MS = 15_000;

function roleKey(commitment: CommitmentDetail, address: string | null) {
  if (address === commitment.buyer) return "mediation.role.buyer" as const;
  if (address === commitment.cooperative) return "mediation.role.cooperative" as const;
  if (address === commitment.warehouse_operator) return "mediation.role.warehouse" as const;
  return "mediation.role.unknown" as const;
}

export function describeOffer(t: Translate, e: Pick<MediationEntry, "offerType" | "cooperativeBps">): string {
  if (e.offerType === "resume") return t("mediation.offer.resume");
  const coop = e.cooperativeBps ?? 0;
  return t("mediation.offer.split", { coop: bpsPercent(coop), buyer: bpsPercent(10_000 - coop) });
}

/**
 * Structured mediation before formal arbitration (issue #582), coop-pwa's
 * copy of buyer-app's MediationThread with every string, system events
 * included, going through the i18n catalog. See buyer-app's component for
 * the flow.
 */
export function MediationThread({
  commitment,
  contractId,
  walletAddress,
  onProposalStaged,
}: {
  commitment: CommitmentDetail;
  contractId: string;
  walletAddress: string;
  onProposalStaged: () => void;
}) {
  const { t, intlLocale } = useI18n();
  const id = useId();
  const [entries, setEntries] = useState<MediationEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [offerType, setOfferType] = useState<"resume" | "split">("split");
  const [coopPercent, setCoopPercent] = useState("90");
  const [offerNote, setOfferNote] = useState("");
  const seq = useRef(0);
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeStyle: "short" }), [intlLocale]);

  const refresh = useCallback(() => {
    const mine = ++seq.current;
    getMediationThread(contractId)
      .then((thread) => {
        if (mine !== seq.current) return;
        setEntries(thread.entries);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (mine === seq.current) setLoadError(err instanceof Error ? err.message : String(err));
      });
  }, [contractId]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  function run(action: MediationAction, send: (signed: { issuedAt: number; signature: string }) => Promise<unknown>, after?: () => void) {
    setBusy(true);
    setError(null);
    signAction(signMessage, contractId, walletAddress, action)
      .then(send)
      .then(() => {
        after?.();
        refresh();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function sendMessage(e: React.FormEvent) {
    e.preventDefault();
    const body = message.trim();
    if (!body) return;
    run({ action: "message", body }, (s) => postMediationMessage(contractId, walletAddress, body, s), () => setMessage(""));
  }

  const percent = Number(coopPercent);
  const percentValid =
    coopPercent.trim() !== "" && Number.isFinite(percent) && percent >= 0 && percent <= 100 && Math.round(percent * 100) === percent * 100;

  function makeOffer(e: React.FormEvent) {
    e.preventDefault();
    const body = offerNote.trim();
    if (!body || (offerType === "split" && !percentValid)) return;
    const cooperativeBps = offerType === "split" ? Math.round(percent * 100) : null;
    run(
      { action: "offer", offerType, cooperativeBps, body },
      (s) => postMediationOffer(contractId, walletAddress, { offerType, cooperativeBps, body }, s),
      () => setOfferNote(""),
    );
  }

  const canAccept = (o: MediationEntry) =>
    o.status === "open" &&
    o.author !== walletAddress &&
    (o.offerType === "resume" || walletAddress === commitment.buyer || walletAddress === commitment.cooperative);

  const systemText = (key: string) => {
    const k = `mediation.system.${key}`;
    return hasTranslationKey(k) ? t(k) : key;
  };

  return (
    <section className="mediation" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>{t("mediation.heading")}</h3>
      <p className="mediation-note">{t("mediation.intro")}</p>
      {loadError && (
        <p className="mediation-note" role="status">
          {t("mediation.loadError", { message: loadError })}
        </p>
      )}
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {entries.length === 0 && !loadError ? (
        <p className="mediation-note">{t("mediation.empty")}</p>
      ) : (
        <ol className="mediation-thread" aria-label={t("mediation.threadLabel")}>
          {entries.map((e) => (
            <li key={e.id} className={`mediation-entry mediation-${e.kind}`}>
              {e.kind === "system" ? (
                <p>{systemText(e.body)}</p>
              ) : (
                <>
                  <p className="mediation-meta">
                    {t(e.author === walletAddress ? "mediation.metaYou" : "mediation.meta", {
                      role: t(roleKey(commitment, e.author)),
                      time: timeFormat.format(new Date(e.createdAt)),
                    })}
                  </p>
                  {e.kind === "offer" && (
                    <p className="mediation-offer">
                      <strong>{t("mediation.offerLabel")}</strong> {describeOffer(t, e)}
                      {e.status && e.status !== "open" && (
                        <span className="mediation-status"> {t(`mediation.status.${e.status}`)}</span>
                      )}
                    </p>
                  )}
                  <p className="mediation-body">{e.body}</p>
                  {e.kind === "offer" && canAccept(e) && (
                    <button
                      type="button"
                      className="action-button secondary"
                      disabled={busy}
                      onClick={() =>
                        run(
                          { action: "accept", offerId: e.id },
                          (s) => acceptMediationOffer(contractId, e.id, walletAddress, s),
                          onProposalStaged,
                        )
                      }
                    >
                      {t("mediation.accept")}
                    </button>
                  )}
                  {e.kind === "offer" && e.status === "open" && e.author === walletAddress && (
                    <button
                      type="button"
                      className="action-button secondary"
                      disabled={busy}
                      onClick={() =>
                        run({ action: "withdraw", offerId: e.id }, (s) => withdrawMediationOffer(contractId, e.id, walletAddress, s))
                      }
                    >
                      {t("mediation.withdraw")}
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ol>
      )}

      <form className="mediation-form" onSubmit={sendMessage}>
        <label htmlFor={`${id}-message`}>{t("mediation.messageLabel")}</label>
        <textarea id={`${id}-message`} value={message} maxLength={2000} onChange={(e) => setMessage(e.target.value)} />
        <button type="submit" className="action-button secondary" disabled={busy || !message.trim()}>
          {t("mediation.send")}
        </button>
      </form>

      <form className="mediation-form" onSubmit={makeOffer}>
        <fieldset>
          <legend>{t("mediation.offerLegend")}</legend>
          <label>
            <input type="radio" name={`${id}-type`} checked={offerType === "split"} onChange={() => setOfferType("split")} />{" "}
            {t("mediation.typeSplit")}
          </label>
          <label>
            <input type="radio" name={`${id}-type`} checked={offerType === "resume"} onChange={() => setOfferType("resume")} />{" "}
            {t("mediation.typeResume")}
          </label>
          {offerType === "split" && (
            <>
              <label htmlFor={`${id}-pct`}>{t("mediation.shareLabel")}</label>
              <input
                id={`${id}-pct`}
                inputMode="decimal"
                value={coopPercent}
                aria-invalid={!percentValid}
                aria-describedby={`${id}-pct-hint`}
                onChange={(e) => setCoopPercent(e.target.value)}
              />
              <p id={`${id}-pct-hint`} className="mediation-note">
                {percentValid
                  ? describeOffer(t, { offerType: "split", cooperativeBps: Math.round(percent * 100) })
                  : t("mediation.shareInvalid")}
              </p>
            </>
          )}
          <label htmlFor={`${id}-note`}>{t("mediation.noteLabel")}</label>
          <textarea
            id={`${id}-note`}
            value={offerNote}
            maxLength={2000}
            placeholder={t("mediation.notePlaceholder")}
            onChange={(e) => setOfferNote(e.target.value)}
          />
          <button
            type="submit"
            className="action-button secondary"
            disabled={busy || !offerNote.trim() || (offerType === "split" && !percentValid)}
          >
            {t("mediation.makeOffer")}
          </button>
        </fieldset>
      </form>
    </section>
  );
}
