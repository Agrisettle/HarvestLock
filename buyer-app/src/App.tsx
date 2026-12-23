import { useCallback, useEffect, useState } from "react";
import {
  getCommitment,
  listCommitments,
  buildTx,
  submitTx,
  deployCommitment,
  buildInitializeTx,
  recordExposure,
  updateRungSettings,
  configureApiSession,
  startSession,
  signOutSession,
  getSessionState,
  subscribeSession,
  type SessionState,
  type CommitmentDetail as CommitmentDetailType,
  type CommitmentSummary,
} from "./api";
import { connectWallet, signMessage, signTransactionXdr } from "./wallet";
import {
  available as passkeyAvailable,
  checkLockPolicy,
  provision as provisionPasskey,
  savedAccount as savedPasskeyAccount,
  signTransactionWithPasskey,
  type StoredPasskeyAccount,
} from "./passkey";
import { CommitmentDetail } from "./components/CommitmentDetail";
import { CommitmentList } from "./components/CommitmentList";
import { CreateCommitmentForm, type CreateCommitmentFields, parseGradePriceBps } from "./components/CreateCommitmentForm";
import { KybSection } from "./components/KybSection";
import { ArbiterConsole } from "./components/ArbiterConsole";
import { PushNotificationsToggle } from "./components/PushNotificationsToggle";

/** One page of the commitments list. Mirrors the API's default page size
 * (api/src/db/commitments.ts's DEFAULT_PAGE_SIZE) — the API clamps above
 * its own maximum regardless, so this only picks the size the UI walks
 * the list in. */
const PAGE_SIZE = 20;

// Issue #508: challenge signing uses the connected wallet's SEP-53 message signer.
configureApiSession({
  signChallenge: (challenge, address) => signMessage(challenge, address),
});

export default function App() {
  const [commitments, setCommitments] = useState<CommitmentSummary[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [lookupInput, setLookupInput] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CommitmentDetailType | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [walletAddress, setWalletAddress] = useState<string | null>(() => savedPasskeyAccount()?.address ?? null);
  const [passkeyAccount, setPasskeyAccount] = useState<StoredPasskeyAccount | null>(() => savedPasskeyAccount());
  const [passkeySupported, setPasskeySupported] = useState(false);
  const [passkeyRegistering, setPasskeyRegistering] = useState(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [actionInFlight, setActionInFlight] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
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
    setPasskeyAccount(null);
  }, []);

  useEffect(() => {
    void passkeyAvailable()
      .then(setPasskeySupported)
      .catch(() => setPasskeySupported(false));
  }, []);

  const [showCreateForm, setShowCreateForm] = useState(false);
  // Buyer KYB (issue #11): `required` mirrors the API's KYB_ENFORCEMENT.
  // Starts permissive so an API without the KYB routes, or one that is
  // slow to answer, never hides the existing create flow.
  const [kyb, setKyb] = useState<{ required: boolean; verified: boolean }>({ required: false, verified: false });
  const kybBlocksCreate = kyb.required && !kyb.verified;
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [view, setView] = useState<"commitments" | "arbiter">("commitments");

  const refreshList = useCallback(() => {
    setListLoading(true);
    setListError(null);
    setLoadMoreError(null);
    listCommitments({ limit: PAGE_SIZE, offset: 0 })
      .then((firstPage) => {
        setCommitments(firstPage);
        setHasMore(firstPage.length === PAGE_SIZE);
      })
      .catch((err: unknown) =>
        setListError(`Unable to load your commitments: ${err instanceof Error ? err.message : String(err)}`),
      )
      .finally(() => setListLoading(false));
  }, []);

  // Fetch the next page and append it. The list response carries no
  // total, so the heuristic is "a full page means maybe more, a short
  // page means done" — the same one warehouse-app's paginated list
  // already uses. A failed load-more keeps every page already shown and
  // reports under the list (an initial-load failure, by contrast,
  // replaces the whole section, handled above).
  const loadMore = useCallback(() => {
    setLoadingMore(true);
    setLoadMoreError(null);
    listCommitments({ limit: PAGE_SIZE, offset: commitments.length })
      .then((nextPage) => {
        setCommitments((prev) => [...prev, ...nextPage]);
        setHasMore(nextPage.length === PAGE_SIZE);
      })
      .catch((err: unknown) =>
        setLoadMoreError(
          `Unable to load more commitments: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      .finally(() => setLoadingMore(false));
  }, [commitments.length]);

  useEffect(() => {
    refreshList();
  }, [refreshList]);

  const loadDetail = useCallback((contractId: string) => {
    setSelectedId(contractId);
    setDetailLoading(true);
    setDetailError(null);
    setActionError(null);
    getCommitment(contractId)
      .then(setDetail)
      .catch((err: unknown) => {
        setDetail(null);
        setDetailError(`Unable to load commitment ${contractId}: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => setDetailLoading(false));
  }, []);

  const handleConnectWallet = useCallback(() => {
    setWalletError(null);
    connectWallet()
      .then((addr) => {
        setPasskeyAccount(null);
        setWalletAddress(addr);
      })
      .catch((err: unknown) => setWalletError(err instanceof Error ? err.message : String(err)));
  }, []);

  const handleCreatePasskey = useCallback(async () => {
    setWalletError(null);
    setPasskeyRegistering(true);
    try {
      const account = await provisionPasskey();
      setPasskeyAccount(account);
      setWalletAddress(account.address);
    } catch (err) {
      setWalletError(err instanceof Error ? err.message : "Passkey registration failed");
    } finally {
      setPasskeyRegistering(false);
    }
  }, []);

  // Build -> sign (Freighter) -> submit -> refresh, same shape as every
  // write in this project (api/README.md's architecture section) and
  // identical to coop-pwa's claim-advance flow, just for lock/settle
  // instead. `lock` needs sourcePublicKey === buyer (require_auth in
  // lib.rs); `settle` has no auth requirement at all, so any connected
  // wallet's key works as the transaction source.
  const signXdrForActiveWallet = useCallback(
    (xdr: string, address: string) =>
      passkeyAccount && passkeyAccount.address === address
        ? signTransactionWithPasskey(xdr, address)
        : signTransactionXdr(xdr, address),
    [passkeyAccount],
  );

  const handleAction = useCallback(
    (action: "lock" | "settle") => {
      if (!selectedId || !walletAddress) return;
      if (action === "lock" && passkeyAccount && detail) {
        const check = checkLockPolicy(detail.total_amount, "0", passkeyAccount.policy);
        if (!check.allowed) {
          setActionError(check.reason);
          return;
        }
      }
      setActionError(null);
      setActionInFlight(true);
      buildTx(selectedId, action, walletAddress)
        .then(({ xdr }) => signXdrForActiveWallet(xdr, walletAddress))
        .then((signedXdr) => submitTx(signedXdr, selectedId))
        .then(() => getCommitment(selectedId))
        .then(setDetail)
        .catch((err: unknown) => setActionError(err instanceof Error ? err.message : String(err)))
        .finally(() => setActionInFlight(false));
    },
    [selectedId, walletAddress, passkeyAccount, detail, signXdrForActiveWallet],
  );

  // Deploy -> build initialize -> sign -> submit -> look it up. The
  // "create commitment" flow TASKS.md flagged as unexercised by any
  // frontend: three API calls with a client-side signature in the
  // middle, not one endpoint, because the buyer has to sign initialize
  // themselves (api/README.md's architecture section explains why this
  // isn't collapsed into a single call).
  const handleCreateCommitment = useCallback(
    (fields: CreateCommitmentFields) => {
      if (!walletAddress) return;
      setCreateError(null);
      setCreating(true);
      let newContractId = "";
      deployCommitment()
        .then(({ contractId }) => {
          newContractId = contractId;
          return buildInitializeTx(contractId, {
            buyer: walletAddress,
            cooperative: fields.cooperative,
            warehouseOperator: fields.warehouseOperator,
            token: fields.token,
            totalAmount: fields.totalAmount,
            advance1Bps: fields.advance1Bps,
            advance2Bps: fields.advance2Bps,
            claimWindowSecs: fields.claimWindowSecs,
            remainderWindowSecs: fields.remainderWindowSecs,
            deliveryWindowSecs: fields.deliveryWindowSecs,
            contractedQuantity: Number(fields.contractedQuantity),
            gradePriceBps: parseGradePriceBps(fields.gradePriceBps),
            oracleConfig: fields.fxConversionEnabled
              ? {
                  oracleContract: fields.oracleContract,
                  priceAsset: fields.priceAsset,
                  maxAgeSecs: fields.oracleMaxAgeSecs,
                  denominatedAmount: fields.denominatedAmount,
                }
              : null,
            sourcePublicKey: walletAddress,
          });
        })
        .then(({ xdr }) => signTransactionXdr(xdr, walletAddress))
        .then((signedXdr) => submitTx(signedXdr, newContractId))
        .then(async (result) => {
          if (fields.transparencyRung !== 1 || fields.coopMarginBps > 0) {
            await updateRungSettings(newContractId, {
              transparencyRung: fields.transparencyRung,
              coopMarginBps: fields.coopMarginBps,
            }).catch(() => {
              // Best-effort when API doesn't expose rung-settings in older mocks.
            });
          }
          // Recorded only once the transaction has actually been submitted
          // (#555) -- a commitment that never reached the network should
          // never count toward anyone's exposure. Best-effort: a failure
          // here doesn't undo a commitment that did go through.
          void recordExposure({
            cooperativeAddress: fields.cooperative,
            region: fields.region,
            crop: fields.crop,
            amount: fields.totalAmount,
          }).catch(() => {});
          return result;
        })
        .then(() => {
          setShowCreateForm(false);
          refreshList();
          loadDetail(newContractId);
        })
        .catch((err: unknown) => setCreateError(err instanceof Error ? err.message : String(err)))
        .finally(() => setCreating(false));
    },
    [walletAddress, refreshList, loadDetail],
  );

  return (
    <>
      {/* Skip link, matching site/'s (issue #9). tabIndex=-1 on <main> so the
          jump moves keyboard focus, not just the scroll position. */}
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>
      <header className="app-header">
        <h1>HarvestLock — Buyer Dashboard</h1>
        <div className="header-actions">
          <button
            type="button"
            className="refresh-button"
            onClick={() => setView((v) => (v === "commitments" ? "arbiter" : "commitments"))}
          >
            {view === "commitments" ? "Arbiter console" : "Commitments"}
          </button>
          <span className="tag">read-only reads · testnet</span>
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
            <>
              <button className="wallet-button" onClick={handleConnectWallet}>
                Connect wallet
              </button>
              {passkeySupported && (
                <button className="wallet-button" onClick={handleCreatePasskey} disabled={passkeyRegistering}>
                  {passkeyRegistering ? "Creating passkey…" : "Create passkey smart wallet"}
                </button>
              )}
            </>
          )}
        </div>
      </header>

      <main id="main-content" tabIndex={-1}>
        {sessionState.status === "expired" && (
          <div className="error-banner" role="alert">
            Your session expired. Your unsent form values are kept.{" "}
            <button type="button" onClick={() => void handleSignIn()}>Sign in again</button>
          </div>
        )}
        {sessionError && <div className="error-banner" role="alert">{sessionError}</div>}
        {walletError && <div className="error-banner" role="alert">{walletError}</div>}

        {view === "arbiter" ? (
          <ArbiterConsole walletAddress={walletAddress} />
        ) : (
          <>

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

        {walletAddress && <KybSection walletAddress={walletAddress} onStatusChange={setKyb} />}

        {walletAddress && (
          <section>
            {kybBlocksCreate ? (
              <>
                <button className="wallet-button" disabled aria-describedby="kyb-create-note">
                  Create commitment
                </button>
                <p id="kyb-create-note" className="kyb-status">
                  Complete business verification above to create a commitment.
                </p>
              </>
            ) : !showCreateForm ? (
              <button className="wallet-button" onClick={() => setShowCreateForm(true)}>
                Create commitment
              </button>
            ) : (
              <CreateCommitmentForm onSubmit={handleCreateCommitment} submitting={creating} submitError={createError} />
            )}
          </section>
        )}

        <section aria-label="Commitment details">
          {!selectedId && (
            <div className="empty-state">Look up a contract ID or select one of your commitments to view its details.</div>
          )}
          {detailLoading && (
            <div className="loading-state" role="status" aria-live="polite">
              Reading commitment {selectedId} from chain…
            </div>
          )}
          {detailError && <div className="error-banner" role="alert">{detailError}</div>}
          {selectedId && detail && !detailLoading && (
            <CommitmentDetail
              commitment={detail}
              contractId={selectedId}
              walletAddress={walletAddress}
              onAction={handleAction}
              actionInFlight={actionInFlight}
              actionError={actionError}
              onCancelled={() => loadDetail(selectedId)}
              onReassigned={() => loadDetail(selectedId)}
              onDisputeChanged={() => loadDetail(selectedId)}
              onOverDeliveryUpdated={() => loadDetail(selectedId)}
            />
          )}
        </section>

        <section>
          <div className="detail-header">
            <h2 className="section-title">
              What you've locked
            </h2>
            <button className="refresh-button" onClick={refreshList} disabled={listLoading}>
              {listLoading ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {listLoading ? (
            <div className="loading-state" role="status" aria-live="polite">Loading your commitments…</div>
          ) : listError ? (
            <div className="error-banner" role="alert">{listError}</div>
          ) : (
            <>
              <CommitmentList
                commitments={commitments}
                onSelect={loadDetail}
                hasMore={hasMore}
                loadingMore={loadingMore}
                onLoadMore={loadMore}
              />
              {loadMoreError && <div className="error-banner" role="alert">{loadMoreError}</div>}
            </>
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
