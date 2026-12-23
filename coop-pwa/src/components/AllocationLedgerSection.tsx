import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AllocationMember, CommitmentDetail as CommitmentDetailType } from "../api";
import { buildSetAllocationTx, getAllocationLedger, submitTx } from "../api";
import { useI18n } from "../i18n";
import { signTransactionXdr } from "../wallet";
import type { AvailableActions } from "../availableActions";
import { AllocationPreviewSection } from "./AllocationPreviewSection";

interface MemberRow {
  phoneNumber: string;
  // Kept as a string while editing, same convention as
  // CreateCommitmentForm's numeric text inputs.
  shareBps: string;
  payoutAddress: string;
}

function emptyRow(): MemberRow {
  return { phoneNumber: "", shareBps: "", payoutAddress: "" };
}

/**
 * PRD §4.8/§16.1's allocation ledger — the one gap `api/HANDOFF.md`'s
 * "next steps" flagged as API-complete but frontend-missing (item 9): the
 * contract/API side has been live and tested since Deployment 7, but no
 * coop-pwa UI ever collected member phone numbers/shares or displayed the
 * recorded ledger. Single-signer (cooperative only) — unlike
 * CancelSection/ReassignBuyerSection, this needs no multi-party
 * propose/sign/finalize staging, just a plain build -> sign -> submit,
 * same shape as CommitmentDetail's claim flow.
 *
 * A recorded ledger (hashes + shares, never a phone number — this contract
 * never stores one) is shown to anyone viewing the commitment once it
 * exists; only the *form* to create one is cooperative-and-pre-lock gated.
 */
export function AllocationLedgerSection({
  commitment,
  contractId,
  walletAddress,
  actions,
}: {
  /** Also used by AllocationPreviewSection (#565) for total_amount/settlement_bps; optional since not every caller has it loaded yet. */
  commitment?: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  actions: AvailableActions | null;
}) {
  const { t, intlLocale } = useI18n();
  const [members, setMembers] = useState<AllocationMember[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [rows, setRows] = useState<MemberRow[]>([emptyRow()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const phoneInputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const removeButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusAfterRowsChange = useRef<{ kind: "phone" | "remove"; index: number } | null>(null);

  const canSetAllocation = actions?.set_allocation.allowed ?? false;
  const percentFormatter = useMemo(
    () =>
      new Intl.NumberFormat(intlLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
    [intlLocale],
  );

  const refresh = useCallback(() => {
    setLoading(true);
    setReadError(null);
    getAllocationLedger(contractId)
      .then((m) => setMembers(m))
      .catch((err: unknown) => {
        setMembers(null);
        setReadError(
          t("allocation.readError", {
            contractId,
            message: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => setLoading(false));
  }, [contractId, t]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    const target = focusAfterRowsChange.current;
    if (!target) return;
    focusAfterRowsChange.current = null;
    if (target.kind === "phone") {
      phoneInputRefs.current[target.index]?.focus();
    } else {
      removeButtonRefs.current[target.index]?.focus();
    }
  }, [rows]);

  if (loading) {
    return (
      <div className="allocation-section">
        <div className="loading-state" role="status" aria-live="polite">{t("allocation.loading")}</div>
      </div>
    );
  }
  if (readError) {
    return (
      <div className="allocation-section">
        <div className="error-banner" role="alert">{readError}</div>
        <button className="action-button secondary" type="button" onClick={refresh}>{t("allocation.retry")}</button>
      </div>
    );
  }
  const hasLedger = members !== null;

  function updateRow(i: number, patch: Partial<MemberRow>) {
    setRows((prev) => prev.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  }

  function addRow() {
    focusAfterRowsChange.current = { kind: "phone", index: rows.length };
    setRows((prev) => [...prev, emptyRow()]);
  }

  function removeRow(i: number) {
    if (rows.length === 1) return;
    const remainingRows = rows.length - 1;
    const nextIndex = Math.min(i, remainingRows - 1);
    focusAfterRowsChange.current =
      remainingRows === 1 ? { kind: "phone", index: 0 } : { kind: "remove", index: nextIndex };
    setRows((prev) => prev.filter((_, idx) => idx !== i));
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!walletAddress) return;

    const parsed = rows.map((r) => ({
      phoneNumber: r.phoneNumber.trim(),
      shareBps: Number(r.shareBps),
      ...(r.payoutAddress.trim() ? { payoutAddress: r.payoutAddress.trim() } : {}),
    }));
    // Mirrors server.ts's set-allocation validation exactly -- same
    // "fail fast client-side, the API is what actually enforces it"
    // convention as every other form in this project.
    if (parsed.some((m) => m.phoneNumber.length === 0)) {
      setError(t("allocation.errorPhone"));
      return;
    }
    if (parsed.some((m) => !Number.isInteger(m.shareBps) || m.shareBps < 0 || m.shareBps > 10_000)) {
      setError(t("allocation.errorShareRange"));
      return;
    }
    const totalBps = parsed.reduce((sum, m) => sum + m.shareBps, 0);
    if (totalBps > 10_000) {
      setError(t("allocation.errorShareTotal", { total: totalBps }));
      return;
    }

    setError(null);
    setBusy(true);
    buildSetAllocationTx(contractId, parsed, walletAddress)
      .then(({ xdr, members: staged }) =>
        signTransactionXdr(xdr, walletAddress).then((signedXdr) =>
          submitTx(signedXdr, undefined, undefined, contractId, staged),
        ),
      )
      .then(() => refresh())
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return (
    <div className="allocation-section">
      {error && <div className="error-banner" role="alert">{error}</div>}

      {!hasLedger && <p className="empty-state">{t("allocation.empty")}</p>}

      {hasLedger && (
        <table className="allocation-table">
          <caption>{t("allocation.caption")}</caption>
          <thead>
            <tr>
              <th>{t("allocation.memberHash")}</th>
              <th>{t("allocation.share")}</th>
              <th>{t("allocation.payoutRoute")}</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.memberHash}>
                <td className="allocation-hash">{`${m.memberHash.slice(0, 12)}…`}</td>
                <td>{t("common.percent", { value: percentFormatter.format(m.shareBps / 100) })}</td>
                <td>
                  {m.payoutAddress ? (
                    <span className="route-verified">
                      {t("allocation.routeVerified", {
                        address: `${m.payoutAddress.slice(0, 4)}…${m.payoutAddress.slice(-4)}`,
                      })}
                    </span>
                  ) : (
                    <span className="route-missing">{t("allocation.routeMissing")}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {!hasLedger && canSetAllocation && (
        <form className="allocation-form" onSubmit={handleSubmit}>
          <h2>{t("allocation.formHeading")}</h2>
          {rows.map((row, i) => (
            <div className="allocation-row" key={i}>
              <input
                ref={(element) => {
                  phoneInputRefs.current[i] = element;
                }}
                aria-label={t("allocation.memberPhoneLabel", { number: i + 1 })}
                value={row.phoneNumber}
                onChange={(e) => updateRow(i, { phoneNumber: e.target.value })}
                placeholder={t("allocation.phonePlaceholder")}
              />
              <input
                aria-label={t("allocation.memberShareLabel", { number: i + 1 })}
                value={row.shareBps}
                onChange={(e) => updateRow(i, { shareBps: e.target.value.replace(/[^0-9]/g, "") })}
                placeholder={t("allocation.sharePlaceholder")}
                inputMode="numeric"
              />
              <input
                aria-label={t("allocation.memberPayoutRouteLabel", { number: i + 1 })}
                value={row.payoutAddress}
                onChange={(e) => updateRow(i, { payoutAddress: e.target.value })}
                placeholder={t("allocation.payoutPlaceholder")}
                spellCheck={false}
              />
              <button
                ref={(element) => {
                  removeButtonRefs.current[i] = element;
                }}
                type="button"
                className="action-button secondary"
                onClick={() => removeRow(i)}
                disabled={rows.length === 1}
              >
                {t("allocation.remove")}
              </button>
            </div>
          ))}
          <button type="button" className="action-button secondary" onClick={addRow}>
            {t("allocation.addMember")}
          </button>
          {commitment && (
            <AllocationPreviewSection
              totalAmount={commitment.total_amount}
              currentSettlementBps={commitment.settlement_bps}
              draftMembers={rows.map((r) => ({
                // The preview has no access to a real member hash until
                // set_allocation is actually signed and submitted (the
                // hash is derived on-chain from phone + salt) -- the row
                // index is a stable-enough key for a form that hasn't
                // been submitted yet.
                memberHash: r.phoneNumber.trim().length > 0 ? `draft-${rows.indexOf(r)}` : "",
                shareBps: Number(r.shareBps),
              }))}
            />
          )}
          <button className="action-button" type="submit" disabled={busy}>
            {busy ? t("allocation.recording") : t("allocation.record")}
          </button>
        </form>
      )}
    </div>
  );
}
