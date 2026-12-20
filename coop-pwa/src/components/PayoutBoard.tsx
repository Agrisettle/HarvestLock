import { useEffect, useRef, useState } from "react";
import { ApiError, approvePayoutBatch, listPayouts, payoutAction, type PayoutRow, type PayoutSession } from "../api";
import { signMessage } from "../wallet";
import { formatTokenAmount } from "../amount";
import { useI18n } from "../i18n";

/** The API accepts a signature for 10 minutes; re-sign a little before that. */
const SESSION_MS = 9 * 60_000;
const FINAL = ["paid", "returned", "paid_cash"];

interface Snapshot {
  syncedAt: number;
  payouts: PayoutRow[];
}

const cacheKey = (contractId: string) => `harvestlock.payouts.${contractId}`;

function readCache(contractId: string): Snapshot | null {
  try {
    return JSON.parse(localStorage.getItem(cacheKey(contractId)) ?? "null") as Snapshot | null;
  } catch {
    return null;
  }
}

/** "Has everyone been paid?" for one commitment. Keeps the last sync for offline reading. */
export function PayoutBoard({ contractId, walletAddress }: { contractId: string; walletAddress: string }) {
  const { t, intlLocale } = useI18n();
  const [snapshot, setSnapshot] = useState(() => readCache(contractId));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const session = useRef<PayoutSession | null>(null);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  async function signIn(): Promise<PayoutSession> {
    if (!session.current || Date.now() - Number(session.current.timestamp) > SESSION_MS) {
      const timestamp = String(Date.now());
      const signature = await signMessage(`HarvestLock:payouts:${contractId}:${timestamp}`, walletAddress);
      session.current = { timestamp, signature };
    }
    return session.current;
  }

  async function run(action?: (s: PayoutSession) => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      const s = await signIn();
      if (action) await action(s);
      const next = { syncedAt: Date.now(), payouts: await listPayouts(contractId, s) };
      setSnapshot(next);
      try {
        localStorage.setItem(cacheKey(contractId), JSON.stringify(next));
      } catch {
        // Storage full or disabled: the board still works, just not offline.
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) session.current = null;
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function correctPhone(row: PayoutRow) {
    const phoneNumber = window.prompt(t("payouts.promptPhone"))?.trim();
    if (phoneNumber) void run((s) => payoutAction(row.id, "phone", s, { phoneNumber }));
  }

  function markCash(row: PayoutRow) {
    const reason = window.prompt(t("payouts.promptCash"))?.trim();
    if (reason) void run((s) => payoutAction(row.id, "cash", s, { reason }));
  }

  const payouts = snapshot?.payouts ?? [];
  const waiting = payouts.filter((p) => !FINAL.includes(p.status)).length;
  const pendingBatch = payouts.find((p) => p.batchId && p.batchStatus === "pending_approval");
  const dates = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
  const locked = busy || !online;

  return (
    <section aria-labelledby="payouts-heading">
      <h3 id="payouts-heading">{t("payouts.heading")}</h3>
      {!online && <p role="status">{t("payouts.offline")}</p>}
      <button type="button" onClick={() => void run()} disabled={locked}>
        {busy ? t("payouts.loading") : t("payouts.load")}
      </button>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {snapshot && (
        <>
          {pendingBatch?.batchId && (
            <div className="payouts-batch-approval">
              <p>{t("payouts.batchPending")}</p>
              <button
                type="button"
                disabled={locked}
                onClick={() => void run((s) => approvePayoutBatch(contractId, pendingBatch.batchId!, s))}
              >
                {t("payouts.approveBatch")}
              </button>
            </div>
          )}
          <p>
            {payouts.length === 0
              ? t("payouts.none")
              : waiting === 0
                ? t("payouts.allPaid")
                : t("payouts.waiting", { count: waiting, total: payouts.length })}
          </p>
          <p>{t("payouts.lastSync", { date: dates.format(snapshot.syncedAt) })}</p>
          {payouts.length > 0 && (
            <div className="tranches-scroll" role="region" aria-label={t("payouts.table")} tabIndex={0}>
              <table className="tranches">
                <thead>
                  <tr>
                    <th>{t("payouts.member")}</th>
                    <th>{t("payouts.amount")}</th>
                    <th>{t("detail.state")}</th>
                    <th>{t("payouts.updated")}</th>
                    <th>{t("detail.action")}</th>
                  </tr>
                </thead>
                <tbody>
                  {payouts.map((p) => {
                    const member = `${p.phone ?? t("payouts.erased")} · ${t(`payouts.tranche.${p.tranche}`)}`;
                    const describedBy = `payout-${p.id}`;
                    const open = !FINAL.includes(p.status);
                    return (
                      <tr key={p.id}>
                        <td id={describedBy}>{member}</td>
                        <td>{formatTokenAmount(p.amount, undefined, intlLocale)}</td>
                        <td>
                          {t(`payouts.status.${p.status}`)}
                          {p.escalated && open && ` · ${t("payouts.escalated")}`}
                          {p.needsPhoneCorrection && ` · ${t("payouts.checkPhone")}`}
                        </td>
                        <td>{dates.format(new Date(p.updatedAt))}</td>
                        <td>
                          {open && (
                            <>
                              <button type="button" disabled={locked} aria-describedby={describedBy} onClick={() => correctPhone(p)}>
                                {t("payouts.correctPhone")}
                              </button>
                              {p.status !== "pending" && (
                                <button
                                  type="button"
                                  disabled={locked}
                                  aria-describedby={describedBy}
                                  onClick={() => void run((s) => payoutAction(p.id, "resend", s))}
                                >
                                  {t("payouts.resend")}
                                </button>
                              )}
                              <button type="button" disabled={locked} aria-describedby={describedBy} onClick={() => markCash(p)}>
                                {t("payouts.markCash")}
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
