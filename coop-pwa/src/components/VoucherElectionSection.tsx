import { useEffect, useState, type FormEvent } from "react";
import { getVoucherElection, setVoucherElection } from "../api";
import { useI18n } from "../i18n";

export function VoucherElectionSection({ contractId, tranche, releasedAmount }: {
  contractId: string;
  tranche: 1 | 2;
  releasedAmount: string;
}) {
  const { t } = useI18n();
  const [voucherBps, setVoucherBps] = useState(5000);
  const [seedBps, setSeedBps] = useState(5000);
  const [fertiliserBps, setFertiliserBps] = useState(5000);
  const [locked, setLocked] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getVoucherElection(contractId, tranche)
      .then(({ election }) => {
        if (!election) return;
        setVoucherBps(election.voucher_bps);
        setLocked(Boolean(election.locked_at));
        const splits = election.category_splits as { category?: string; bps?: number }[];
        setSeedBps(splits.find((item) => item.category === "seed")?.bps ?? 5000);
        setFertiliserBps(splits.find((item) => item.category === "fertiliser")?.bps ?? 5000);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [contractId, tranche]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (seedBps + fertiliserBps !== 10000) {
      setError(t("voucherElection.categoryTotalError"));
      return;
    }
    setError(null);
    setVoucherElection(contractId, tranche, voucherBps, [
      { category: "seed", bps: seedBps },
      { category: "fertiliser", bps: fertiliserBps },
    ])
      .then(() => setMessage(t("voucherElection.saved")))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  };

  const voucherPreview = (BigInt(releasedAmount || "0") * BigInt(voucherBps) / 10000n).toString();
  const cashPreview = (BigInt(releasedAmount || "0") - BigInt(voucherPreview)).toString();
  const headingId = `voucher-election-heading-${contractId}-${tranche}`;

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId}>{t("voucherElection.heading")} {t("voucherElection.trancheSuffix", { tranche })}</h3>
      {locked && <div role="status">{t("voucherElection.locked")}</div>}
      <form onSubmit={submit}>
        <label htmlFor="voucher-bps">{t("voucherElection.voucherBps")}</label>
        <input id="voucher-bps" type="number" min="0" max="10000" value={voucherBps}
          disabled={locked} onChange={(event) => setVoucherBps(Number(event.target.value))} />
        <label htmlFor="seed-bps">{t("voucherElection.seedBps")}</label>
        <input id="seed-bps" type="number" min="0" max="10000" value={seedBps}
          disabled={locked} onChange={(event) => setSeedBps(Number(event.target.value))} />
        <label htmlFor="fertiliser-bps">{t("voucherElection.fertiliserBps")}</label>
        <input id="fertiliser-bps" type="number" min="0" max="10000" value={fertiliserBps}
          disabled={locked} onChange={(event) => setFertiliserBps(Number(event.target.value))} />
        <button type="submit" disabled={locked}>{t("voucherElection.save")}</button>
      </form>
      <p>{t("voucherElection.preview", { vouchers: voucherPreview, cash: cashPreview })}</p>
      {message && <div role="status">{message}</div>}
      {error && <div className="error-banner">{error}</div>}
    </section>
  );
}
