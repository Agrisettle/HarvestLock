import { useEffect, useState } from "react";
import { approveRecovery, getRecoveryStatus, startRecovery, vetoRecovery, type RecoveryRequest } from "../api";
import { useI18n } from "../i18n";

export function RecoverySection({ profileId }: { profileId?: string }) {
  const { t } = useI18n();
  const [requestId, setRequestId] = useState("");
  const [cooperativeAddress, setCooperativeAddress] = useState("");
  const [currentLeadAddress, setCurrentLeadAddress] = useState("");
  const [guardianAddress, setGuardianAddress] = useState("");
  const [phone, setPhone] = useState("");
  const [request, setRequest] = useState<RecoveryRequest | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!requestId) return;
    void getRecoveryStatus(requestId).then(setRequest).catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [requestId]);

  async function start() {
    setError("");
    try {
      const next = await startRecovery({
        cooperativeAddress,
        currentLeadAddress,
        requestedByProfile: profileId,
        guardians: [{ guardianAddress, phoneNumber: phone || null }],
        quorum: 2,
        timelockSeconds: 300,
      });
      setRequest(next);
      setRequestId(next.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function act(action: "approve" | "veto") {
    if (!requestId) return;
    setError("");
    try {
      const next = action === "approve"
        ? await approveRecovery(requestId, guardianAddress, profileId)
        : await vetoRecovery(requestId, guardianAddress, profileId);
      setRequest(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section aria-label={t("recovery.region")}>
      <h2>{t("recovery.heading")}</h2>
      <label htmlFor="recovery-id">{t("recovery.requestId")}</label>
      <input id="recovery-id" value={requestId} onChange={(e) => setRequestId(e.target.value)} />
      <label htmlFor="recovery-cooperative">{t("recovery.cooperativeAddress")}</label>
      <input id="recovery-cooperative" value={cooperativeAddress} onChange={(e) => setCooperativeAddress(e.target.value)} />
      <label htmlFor="recovery-lead">{t("recovery.currentLead")}</label>
      <input id="recovery-lead" value={currentLeadAddress} onChange={(e) => setCurrentLeadAddress(e.target.value)} />
      <label htmlFor="recovery-guardian">{t("recovery.guardianAddress")}</label>
      <input id="recovery-guardian" value={guardianAddress} onChange={(e) => setGuardianAddress(e.target.value)} />
      <label htmlFor="recovery-phone">{t("recovery.guardianPhone")}</label>
      <input id="recovery-phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
      <button type="button" onClick={() => void start()}>{t("recovery.start")}</button>
      <button type="button" onClick={() => void act("approve")}>{t("recovery.approve")}</button>
      <button type="button" onClick={() => void act("veto")}>{t("recovery.veto")}</button>
      {request && (
        <div aria-live="polite">
          <p>{t("recovery.status", { status: request.status })}</p>
          <p>{t("recovery.approvals", { count: request.approvalCount, quorum: request.quorum })}</p>
          <p>{t("recovery.vetoes", { count: request.vetoCount })}</p>
          <p>{t("recovery.timelock", { time: request.timelockUntil })}</p>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
