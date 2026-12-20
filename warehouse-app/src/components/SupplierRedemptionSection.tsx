import { useEffect, useState, type FormEvent } from "react";
import {
  buildSupplierPayment,
  listSupplierRedemptions,
  redeemVoucher,
  submitTx,
  type Redemption,
} from "../api";
import { signTransactionXdr } from "../wallet";
import {
  enqueueRedemption,
  isOfflineRedemptionError,
  listQueuedRedemptions,
  removeQueuedRedemption,
  type QueuedRedemption,
} from "../offlineRedemptionQueue";

export function SupplierRedemptionSection({ supplierId, walletAddress }: { supplierId: string; walletAddress: string | null }) {
  const [code, setCode] = useState("");
  const [goods, setGoods] = useState("");
  const [statement, setStatement] = useState<Redemption[]>([]);
  const [queued, setQueued] = useState<QueuedRedemption[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supplierId) return;
    listSupplierRedemptions(supplierId).then(setStatement).catch((err: unknown) => setError(String(err)));
    listQueuedRedemptions().then(setQueued).catch(() => {});
  }, [supplierId]);

  const refreshQueue = () => listQueuedRedemptions().then(setQueued).catch(() => {});

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setMessage(null);
    redeemVoucher(supplierId, code, goods)
      .then((row) => {
        setMessage("Voucher redeemed");
        setStatement((current) => [row, ...current]);
        setCode("");
        setGoods("");
      })
      .catch((err: unknown) => {
        if (isOfflineRedemptionError(err)) {
          enqueueRedemption(supplierId, code, goods, crypto.randomUUID())
            .then(() => refreshQueue())
            .then(() => setMessage("Redemption queued for offline sync"))
            .catch((queueErr: unknown) => setError(queueErr instanceof Error ? queueErr.message : String(queueErr)));
          setCode("");
          setGoods("");
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  const syncQueued = async (item: QueuedRedemption) => {
    setError(null);
    try {
      const row = await redeemVoucher(item.supplierId, item.code, item.goodsDescription, item.deviceId);
      await removeQueuedRedemption(item.id);
      setStatement((current) => [row, ...current]);
      await refreshQueue();
      setMessage("Queued redemption synced");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const payRedeemed = async () => {
    if (!walletAddress) {
      setError("Connect the cooperative wallet to pay supplier redemptions");
      return;
    }
    const ids = statement.filter((row) => row.status === "redeemed").map((row) => row.id);
    if (ids.length === 0) return;
    setError(null);
    setMessage(null);
    try {
      const payment = await buildSupplierPayment(supplierId, ids, walletAddress);
      const signed = await signTransactionXdr(payment.xdr, walletAddress);
      await submitTx(signed, undefined, undefined, payment.paymentId, ids);
      listSupplierRedemptions(supplierId).then(setStatement).catch(() => {});
      setMessage("Supplier payment submitted");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section aria-labelledby="supplier-redemption-heading">
      <h2 id="supplier-redemption-heading">Supplier redemption</h2>
      <form onSubmit={submit}>
        <label htmlFor="voucher-code">Voucher code</label>
        <input id="voucher-code" value={code} onChange={(event) => setCode(event.target.value)} />
        <label htmlFor="goods-description">Goods issued</label>
        <input id="goods-description" value={goods} onChange={(event) => setGoods(event.target.value)} />
        <button type="submit" disabled={!code.trim() || !goods.trim()}>Redeem</button>
      </form>
      {message && <div role="status">{message}</div>}
      {error && <div className="error-banner">{error}</div>}
      {statement.some((row) => row.status === "redeemed") && (
        <button type="button" onClick={() => void payRedeemed()} disabled={!walletAddress}>
          Pay redeemed vouchers
        </button>
      )}
      {queued.length > 0 && (
        <div>
          <h3>Offline queue</h3>
          <ul>
            {queued.map((item) => (
              <li key={item.id}>
                {item.code}
                <button type="button" onClick={() => void syncQueued(item)}>Sync</button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <h3>Supplier statement</h3>
      <ul>
        {statement.map((row) => (
          <li key={row.id}>
            {row.status === "paid" ? "Paid" : "Redeemed"} - {row.value ?? "0"}
            {row.status === "paid" && row.tx_hash && (
              <> - <a href={`https://stellar.expert/explorer/testnet/tx/${row.tx_hash}`} target="_blank" rel="noreferrer">View transaction</a></>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
