import { useCallback, useEffect, useState } from "react";
import {
  getCommitment,
  getLot,
  listCommitments,
  listLots,
  buildTx,
  buildConfirmDeliveryTx,
  submitTx,
  configureApiSession,
  startSession,
  signOutSession,
  getSessionState,
  subscribeSession,
  type SessionState,
  type CommitmentDetail as CommitmentDetailType,
  type CommitmentSummary,
  type Lot,
} from "./api";
import { connectWallet, signMessage, signTransactionXdr } from "./wallet";
import {
  setOfflineIdentity as setIntakeOfflineIdentity,
  clearPendingIntakesForIdentity,
} from "./offlineIntake";
import { CommitmentDetail } from "./components/CommitmentDetail";
import { CommitmentList } from "./components/CommitmentList";
import { IntakePanel } from "./components/IntakePanel";
import { LotTicketPanel } from "./components/LotTicketPanel";
import { ScannerPage } from "./components/ScannerPage";
import { SupplierRedemptionSection } from "./components/SupplierRedemptionSection";
import { VoucherMetricsChart } from "./components/VoucherMetricsChart";
import { PushNotificationsToggle } from "./components/PushNotificationsToggle";
import { CertificateVerifyPage } from "./components/CertificateVerifyPage";
import { parseLotIdFromScan } from "./scanner";

// Issue #508: challenge signing uses the connected wallet's SEP-53 message signer;
// sign-out also clears queued offline intakes tied to that wallet identity.
configureApiSession({
  signChallenge: (challenge, address) => signMessage(challenge, address),
  setOfflineIdentity: setIntakeOfflineIdentity,
  clearOfflineActions: clearPendingIntakesForIdentity,
});

type View = "commitments" | "intake" | "scan" | "lot" | "verify" | "metrics";

interface RouteState {
  view: View;
  lotId: string | null;
  certificateId?: string | null;
}

function viewFromHash(hash: string): RouteState {
  // Certificate verification links (#538): #/verify or #/verify/<certificateId>.
  const path = hash.replace(/^#\/?/, "");
  if (path === "verify" || path.startsWith("verify/") || path.startsWith("verify?")) {
    const certificateId = path.startsWith("verify/")
      ? decodeURIComponent(path.slice(7).split("?")[0] ?? "")
      : null;
    return { view: "verify", lotId: null, certificateId };
  }
  const lotId = parseLotIdFromScan(hash);
  if (lotId) return { view: "lot", lotId };
  if (/^#\/?scan\b/i.test(hash)) return { view: "scan", lotId: null };
  if (/^#\/?intake\b/i.test(hash)) return { view: "intake", lotId: null };
  if (/^#\/?metrics\b/i.test(hash)) return { view: "metrics", lotId: null };
  return { view: "commitments", lotId: null };
}

export default function App() {
  const [route, setRoute] = useState(() => viewFromHash(typeof window !== "undefined" ? window.location.hash : ""));
  const [commitments, setCommitments] = useState<CommitmentSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [page] = useState(1);
  const [hasMore, setHasMore] = useState(true);

  const [lookupInput, setLookupInput] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitmentDetailType | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [lots, setLots] = useState<Lot[] | undefined>(undefined);

  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [actionInFlight, setActionInFlight] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [supplierId, setSupplierId] = useState("");
  const [sessionState, setSessionState] = useState<SessionState>(() => getSessionState());
  const [sessionError, setSessionError] = useState<string | null>(null);

  useEffect(() => subscribeSession(setSessionState), []);

  const handleSignIn = useCallback(async () => {
    if (!walletAddress) return;
    setSessionError(null);
    try {
      await startSession(walletAddress);
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : String(err));
    }
  }, [walletAddress]);

  const handleSignOut = useCallback(async () => {
    setSessionError(null);
    await signOutSession();
    setWalletAddress(null);
  }, []);

  const [scannedLot, setScannedLot] = useState<Lot | null>(null);
  const [scannedLotError, setScannedLotError] = useState<string | null>(null);
  const [scannedLotLoading, setScannedLotLoading] = useState(false);

  useEffect(() => {
    const onHashChange = () => setRoute(viewFromHash(window.location.hash));
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    if (route.view !== "lot" || !route.lotId) return;
    setScannedLotLoading(true);
    setScannedLotError(null);
    setScannedLot(null);
    getLot(route.lotId)
      .then(setScannedLot)
      .catch((err: unknown) => setScannedLotError(err instanceof Error ? err.message : String(err)))
      .finally(() => setScannedLotLoading(false));
  }, [route.view, route.lotId]);

  const refreshList = useCallback(() => {
    setCommitments([]);
    setHasMore(true);
    setListLoading(true);
    setListError(null);
    listCommitments({ limit: 20, offset: (page - 1) * 20 })
      .then(newCommitments => {
        setCommitments(newCommitments);
        setHasMore(newCommitments.length === 20);
      })
      .catch((err: unknown) => setListError(err instanceof Error ? err.message : String(err)))
      .finally(() => setListLoading(false));
  }, [page]);

  useEffect(() => {
    refreshList();
  }, [refreshList]);

  const loadDetail = useCallback((contractId: string) => {
    setSelectedId(contractId);
    setDetailLoading(true);
    setDetailError(null);
    setActionError(null);
    setLots(undefined);
    getCommitment(contractId)
      .then(setDetail)
      .catch((err: unknown) => {
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setDetailLoading(false));
  }, []);

  // #534: ready-for-delivery commitments load recorded intake lots so the
  // operator picks one instead of typing a free quantity and grade.
  useEffect(() => {
    if (!selectedId || !detail || detail.status !== "ReadyForDelivery" || !detail.remainder_funded) {
      return;
    }
    let cancelled = false;
    listLots({ contractId: selectedId, unbound: true })
      .then((result) => {
        if (!cancelled) setLots(Array.isArray(result) ? result : []);
      })
      .catch(() => {
        if (!cancelled) setLots([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, detail]);

  const handleConnectWallet = useCallback(() => {
    setWalletError(null);
    connectWallet()
      .then(setWalletAddress)
      .catch((err: unknown) => setWalletError(err instanceof Error ? err.message : String(err)));
  }, []);

  // Build -> sign (Freighter) -> submit -> refresh, same shape as every
  // write in this project (api/README.md's architecture section). Both
  // warehouse-operator actions land here even though one uses the generic
  // no-arg builder and the other its own confirm-delivery route -- the
  // signing/submission dance is identical either way.
  const handleMarkCheckpoint = useCallback(() => {
    if (!selectedId || !walletAddress) return;
    setActionError(null);
    setActionInFlight(true);
    buildTx(selectedId, "mark_checkpoint", walletAddress)
      .then(({ xdr }) => signTransactionXdr(xdr, walletAddress))
      .then((signedXdr) => submitTx(signedXdr, selectedId))
      .then(() => getCommitment(selectedId))
      .then(setDetail)
      .catch((err: unknown) => setActionError(err instanceof Error ? err.message : String(err)))
      .finally(() => setActionInFlight(false));
  }, [selectedId, walletAddress]);

  const handleConfirmDelivery = useCallback(
    (deliveredQuantity: number, gradeIndex: number, lotId?: string) => {
      if (!selectedId || !walletAddress) return;
      setActionError(null);
      setActionInFlight(true);
      buildConfirmDeliveryTx(selectedId, deliveredQuantity, gradeIndex, walletAddress, lotId)
        .then(({ xdr }) => signTransactionXdr(xdr, walletAddress))
        .then((signedXdr) => submitTx(signedXdr, selectedId))
        .then(() => getCommitment(selectedId))
        .then(setDetail)
        .catch((err: unknown) => setActionError(err instanceof Error ? err.message : String(err)))
        .finally(() => setActionInFlight(false));
    },
    [selectedId, walletAddress],
  );

  const openLot = useCallback((lotId: string) => {
    window.location.hash = `#/lot/${encodeURIComponent(lotId)}`;
    setRoute({ view: "lot", lotId });
  }, []);

  const navigate = useCallback((view: View) => {
    window.location.hash = view === "commitments" ? "" : `#/${view}`;
    setRoute({ view, lotId: null });
  }, []);

  return (
    <>
      {/* Skip link, matching site/'s (issue #9). tabIndex=-1 on <main> so the
          jump moves keyboard focus, not just the scroll position. */}
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <header className="app-header">
        <h1>HarvestLock — Warehouse Operator</h1>
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          <span className="tag">attestations · testnet</span>
          {walletAddress ? (
            <>
              <span className="wallet-address">{walletAddress.slice(0, 4)}…{walletAddress.slice(-4)}</span>
              <PushNotificationsToggle party={walletAddress} />
              {sessionState.status === "authenticated" ? (
                <button type="button" className="wallet-button" onClick={() => void handleSignOut()}>
                  Sign out
                </button>
              ) : (
                <button type="button" className="wallet-button" onClick={() => void handleSignIn()}>
                  Sign in
                </button>
              )}
            </>
          ) : (
            <button className="wallet-button" onClick={handleConnectWallet}>
              Connect wallet
            </button>
          )}
        </div>
      </header>
      <nav className="app-nav" aria-label="Warehouse sections" style={{ display: "flex", gap: "8px", padding: "0 16px 12px" }}>
        <button type="button" onClick={() => navigate("commitments")} aria-current={route.view === "commitments" ? "page" : undefined}>
          Commitments
        </button>
        <button type="button" onClick={() => navigate("intake")} aria-current={route.view === "intake" ? "page" : undefined}>
          Offline intake
        </button>
        <button type="button" onClick={() => navigate("scan")} aria-current={route.view === "scan" ? "page" : undefined}>
          Scan ticket
        </button>
        <button type="button" onClick={() => navigate("verify")} aria-current={route.view === "verify" ? "page" : undefined}>
          Verify certificate
        </button>
        <button type="button" onClick={() => navigate("metrics")} aria-current={route.view === "metrics" ? "page" : undefined}>
          Voucher metrics
        </button>
      </nav>

      <main id="main-content" tabIndex={-1}>
        {sessionState.status === "expired" && (
          <div className="error-banner" role="alert">
            Your session expired. Your unsent form values are kept.{" "}
            <button type="button" onClick={() => void handleSignIn()}>Sign in again</button>
          </div>
        )}
        {sessionError && <div className="error-banner" role="alert">{sessionError}</div>}
        {route.view === "intake" && <IntakePanel />}

        {route.view === "scan" && <ScannerPage onOpenLot={openLot} />}
        {route.view === "metrics" && <VoucherMetricsChart />}

        {route.view === "lot" && (
          <section>
            {scannedLotLoading && <div className="loading-state" role="status" aria-live="polite">Reading lot…</div>}
            {scannedLotError && <div className="error-banner" role="alert">{scannedLotError}</div>}
            {scannedLot && !scannedLotLoading && (
              <LotTicketPanel lot={scannedLot} onBack={() => navigate("commitments")} />
            )}
          </section>
        )}
        {route.view === "verify" && (
          <CertificateVerifyPage initialCertificateId={route.certificateId ?? ""} />
        )}

        {route.view === "commitments" && (
          <>
            {walletError && <div className="error-banner" role="alert">{walletError}</div>}

            <form className="lookup" onSubmit={(event) => event.preventDefault()}>
              <label htmlFor="supplier-id">Supplier ID</label>
              <input
                id="supplier-id"
                value={supplierId}
                onChange={(event) => setSupplierId(event.target.value)}
                placeholder="Supplier UUID"
              />
            </form>
            {supplierId && (
              <SupplierRedemptionSection supplierId={supplierId} walletAddress={walletAddress} />
            )}

            <form
              className="lookup"
              onSubmit={(e) => {
                e.preventDefault();
                if (lookupInput.trim()) loadDetail(lookupInput.trim());
              }}
            >
              <label htmlFor="contract-lookup" className="sr-only">
                Contract ID
              </label>
              <input
                id="contract-lookup"
                value={lookupInput}
                onChange={(e) => setLookupInput(e.target.value)}
                placeholder="Contract ID (C...)"
                spellCheck={false}
              />
              <button type="submit" disabled={!lookupInput.trim()}>
                Look up
              </button>
            </form>
            <form className="lookup" onSubmit={(event) => event.preventDefault()}>
              <label htmlFor="supplier-id">Supplier ID</label>
              <input
                id="supplier-id"
                value={supplierId}
                onChange={(event) => setSupplierId(event.target.value)}
                placeholder="Supplier UUID"
              />
            </form>
            {supplierId && (
              <SupplierRedemptionSection supplierId={supplierId} walletAddress={walletAddress} />
            )}

            {selectedId && (
              <section>
                {detailLoading && <div className="loading-state" role="status" aria-live="polite">Reading {selectedId} from chain…</div>}
                {detailError && <div className="error-banner" role="alert">{detailError}</div>}
                {detail && !detailLoading && (
                  <CommitmentDetail
                    commitment={detail}
                    contractId={selectedId}
                    walletAddress={walletAddress}
                    onMarkCheckpoint={handleMarkCheckpoint}
                    onConfirmDelivery={handleConfirmDelivery}
                    actionInFlight={actionInFlight}
                    actionError={actionError}
                    onDisputeChanged={() => loadDetail(selectedId)}
                    lots={lots}
                  />
                )}
              </section>
            )}

            <section>
              <div className="detail-header">
                <h2 style={{ margin: 0, fontFamily: "var(--display)", fontWeight: 600, fontSize: "1.1rem" }}>
                  Commitments to attest
                </h2>
                <button className="refresh-button" onClick={refreshList} disabled={listLoading}>
                  {listLoading ? "Refreshing…" : "Refresh"}
                </button>
              </div>
              {listLoading && <div className="loading-state" role="status" aria-live="polite">Loading commitments…</div>}
              {listError && <div className="error-banner" role="alert">{listError}</div>}
              {!listLoading && !listError && (
                <CommitmentList commitments={commitments} onSelect={loadDetail} />
              )}
              {hasMore && (
                <div className="load-more-container" style={{ marginTop: 16, textAlign: "center" }}>
                  <button className="load-more-button" onClick={refreshList} disabled={listLoading}>
                    {listLoading ? "Loading…" : "Load More"}
                  </button>
                </div>
              )}
            </section>
          </>
        )}
      </main>
      {import.meta.env.VITE_BUILD_SHA && (
        <footer className="build-info">build {import.meta.env.VITE_BUILD_SHA}</footer>
      )}
    </>
  );
}
