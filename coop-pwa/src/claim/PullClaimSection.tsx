import { useState } from "react";
import { claimT, type ClaimKey, type ClaimLocale } from "./claimI18n";
import {
  PullClaimError,
  confirmPhoneVerification,
  fetchPullClaimProof,
  isValidPhoneNumber,
  isValidStellarPublicKey,
  startPhoneVerification,
  submitSponsoredPullClaim,
  verifyMerkleProofStructure,
  type PullClaimDestination,
  type PullClaimProof,
  type PullClaimSubmissionResult,
} from "./pullClaim";

function trancheLabel(t: (key: ClaimKey) => string, tranche: PullClaimProof["tranche"]): string {
  return tranche === "advance1"
    ? t("tranche.advance1")
    : tranche === "advance2"
      ? t("tranche.advance2")
      : t("tranche.remainder");
}

/**
 * Low-bandwidth member self-service pull-based payout claim flow (#627):
 * phone verification -> Merkle proof fetch -> fee-sponsored claim to a
 * Stellar wallet or via SDP, with clear double-claim rejection.
 */
export function PullClaimSection({
  locale,
  apiBaseUrl,
  initialContractId = "",
}: {
  locale: ClaimLocale;
  apiBaseUrl: string;
  initialContractId?: string;
}) {
  const t = (key: ClaimKey) => claimT(locale, key);

  const [phone, setPhone] = useState("");
  const [contractId, setContractId] = useState(initialContractId);
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [verificationToken, setVerificationToken] = useState<string | null>(null);
  const [proof, setProof] = useState<PullClaimProof | null>(null);
  const [destination, setDestination] = useState<PullClaimDestination>("sdp");
  const [walletAddress, setWalletAddress] = useState("");
  const [receipt, setReceipt] = useState<PullClaimSubmissionResult | null>(null);
  const [busy, setBusy] = useState<"send" | "verify" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleStartVerification(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!isValidPhoneNumber(phone)) {
      setError(t("pull.invalidPhone"));
      return;
    }
    setBusy("send");
    try {
      const started = await startPhoneVerification(apiBaseUrl, phone, contractId);
      setChallengeId(started.challengeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errorLoad"));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmAndLoadProof(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!challengeId || otp.trim().length < 4) {
      setError(t("pull.invalidOtp"));
      return;
    }
    setBusy("verify");
    try {
      const confirmed = await confirmPhoneVerification(apiBaseUrl, challengeId, phone, otp);
      setVerificationToken(confirmed.verificationToken);
      const fetchedProof = await fetchPullClaimProof(
        apiBaseUrl,
        confirmed.verificationToken,
        confirmed.contractId ?? contractId,
      );
      const structure = verifyMerkleProofStructure(fetchedProof);
      if (!structure.valid) {
        setError(structure.reason ?? t("errorLoad"));
        return;
      }
      setProof(fetchedProof);
      if (fetchedProof.claimed) {
        setError(t("pull.alreadyClaimed"));
      }
    } catch (err) {
      if (err instanceof PullClaimError && err.code === "ALREADY_CLAIMED") {
        setError(t("pull.alreadyClaimed"));
      } else {
        setError(err instanceof Error ? err.message : t("errorLoad"));
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleSubmitClaim(e: React.FormEvent) {
    e.preventDefault();
    if (!proof || !verificationToken) return;
    setError(null);

    if (proof.claimed || receipt) {
      setError(t("pull.alreadyClaimed"));
      return;
    }
    if (destination === "wallet" && !isValidStellarPublicKey(walletAddress)) {
      setError(t("pull.invalidWallet"));
      return;
    }

    setBusy("submit");
    try {
      const submitted = await submitSponsoredPullClaim(apiBaseUrl, verificationToken, {
        proof,
        destinationType: destination,
        walletAddress: destination === "wallet" ? walletAddress : undefined,
      });
      setReceipt(submitted);
      setProof({ ...proof, claimed: true, txHash: submitted.txHash });
    } catch (err) {
      if (err instanceof PullClaimError && err.code === "ALREADY_CLAIMED") {
        setProof({ ...proof, claimed: true });
        setError(t("pull.alreadyClaimed"));
      } else {
        setError(err instanceof Error ? err.message : t("errorChoice"));
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="claim-card" aria-label={t("pull.heading")}>
      <h2 className="claim-section-title">{t("pull.heading")}</h2>

      {error && (
        <div className="claim-error" role="alert">
          <p>{error}</p>
        </div>
      )}

      {!proof && (
        <div className="claim-form-stack">
          <form onSubmit={(e) => void handleStartVerification(e)} className="claim-form">
            <label htmlFor="pull-claim-phone">{t("pull.phoneLabel")}</label>
            <input
              id="pull-claim-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder={t("pull.phonePlaceholder")}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              disabled={busy !== null}
            />

            <label htmlFor="pull-claim-contract">{t("pull.contractLabel")}</label>
            <input
              id="pull-claim-contract"
              type="text"
              value={contractId}
              onChange={(e) => setContractId(e.target.value)}
              disabled={busy !== null}
            />

            <button type="submit" className="claim-primary-btn" disabled={busy !== null}>
              {busy === "send" ? t("pull.sendingCode") : t("pull.sendCode")}
            </button>
          </form>

          {challengeId && (
            <form onSubmit={(e) => void handleConfirmAndLoadProof(e)} className="claim-form">
              <label htmlFor="pull-claim-otp">{t("pull.otpLabel")}</label>
              <input
                id="pull-claim-otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={otp}
                onChange={(e) => setOtp(e.target.value)}
                disabled={busy !== null}
              />
              <button type="submit" className="claim-primary-btn" disabled={busy !== null}>
                {busy === "verify" ? t("pull.verifyingCode") : t("pull.verifyCode")}
              </button>
            </form>
          )}
        </div>
      )}

      {proof && (
        <div>
          <p className="claim-amount-label">{t("amountLabel")}</p>
          <p className="claim-amount" data-testid="pull-claim-amount">
            {proof.amount}
          </p>

          {proof.feeSponsored && (
            <p className="claim-status" role="status">
              {t("pull.feeSponsored")}
            </p>
          )}

          <dl className="claim-details">
            <div>
              <dt>{t("trancheLabel")}</dt>
              <dd>{trancheLabel(t, proof.tranche)}</dd>
            </div>
            <div>
              <dt>{t("commitmentLabel")}</dt>
              <dd className="claim-mono">{proof.contractId}</dd>
            </div>
            <div>
              <dt>{t("pull.proofLabel")}</dt>
              <dd className="claim-mono">
                {`${t("pull.proofVerified")} (${proof.proof.length})`}
              </dd>
            </div>
          </dl>

          {receipt ? (
            <div className="claim-chosen" role="status">
              <p>
                <strong>{t("pull.claimedSuccess")}</strong>
              </p>
              <p className="claim-mono">
                {`${t("pull.txHashLabel")}: ${receipt.txHash}`}
              </p>
            </div>
          ) : proof.claimed ? (
            <p className="claim-status" role="status">
              {t("pull.alreadyClaimed")}
              {proof.txHash ? ` (${proof.txHash})` : ""}
            </p>
          ) : (
            <form onSubmit={(e) => void handleSubmitClaim(e)} className="claim-form">
              <fieldset className="claim-fieldset">
                <legend>{t("pull.destinationLabel")}</legend>

                <label className="claim-radio-option">
                  <input
                    type="radio"
                    name="pull-destination"
                    value="sdp"
                    checked={destination === "sdp"}
                    onChange={() => setDestination("sdp")}
                  />
                  <span>
                    <strong>{t("pull.destSdp")}</strong>
                    {` — ${t("pull.destSdpHint")}`}
                  </span>
                </label>

                <label className="claim-radio-option">
                  <input
                    type="radio"
                    name="pull-destination"
                    value="wallet"
                    checked={destination === "wallet"}
                    onChange={() => setDestination("wallet")}
                  />
                  <span>
                    <strong>{t("pull.destWallet")}</strong>
                    {` — ${t("pull.destWalletHint")}`}
                  </span>
                </label>
              </fieldset>

              {destination === "wallet" && (
                <>
                  <label htmlFor="pull-claim-wallet">{t("pull.walletLabel")}</label>
                  <input
                    id="pull-claim-wallet"
                    type="text"
                    className="claim-mono"
                    value={walletAddress}
                    onChange={(e) => setWalletAddress(e.target.value)}
                    disabled={busy !== null}
                  />
                </>
              )}

              <button
                type="submit"
                className="claim-primary-btn"
                disabled={busy !== null || proof.claimed}
              >
                {busy === "submit" ? t("pull.submittingClaim") : t("pull.submitClaim")}
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
