import { useEffect, useState } from "react";
import { useI18n } from "../i18n";

export interface InviteDetails {
  token: string;
  draftId: string;
  buyerAddress: string;
  expiresAt: number;
}

export interface InviteOnboardingProps {
  token: string;
  cooperativeAddress: string;
  apiBaseUrl?: string;
  onAccepted?: (draftId: string) => void;
}

export function InviteOnboarding({
  token,
  cooperativeAddress,
  apiBaseUrl = "",
  onAccepted,
}: InviteOnboardingProps) {
  const { t } = useI18n();
  const [invite, setInvite] = useState<InviteDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    fetch(`${apiBaseUrl}/invites/${encodeURIComponent(token)}`)
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error ?? t("invite.unavailable", { status: res.status }));
        }
        return res.json() as Promise<InviteDetails>;
      })
      .then(setInvite)
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : t("invite.loadFailed")),
      );
  }, [apiBaseUrl, token, t]);

  const handleAccept = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`${apiBaseUrl}/invites/${encodeURIComponent(token)}/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cooperativeAddress }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? t("invite.acceptFailedStatus", { status: res.status }));
      }
      const data = (await res.json()) as { draftId: string };
      setAccepted(true);
      onAccepted?.(data.draftId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("invite.acceptFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  if (error) {
    return <p role="alert">{error}</p>;
  }
  if (!invite) {
    return <p>{t("invite.loading")}</p>;
  }
  if (accepted) {
    return <p role="status">{t("invite.accepted", { draftId: invite.draftId })}</p>;
  }

  return (
    <section aria-label={t("invite.region")}>
      <h3>{t("invite.title")}</h3>
      <p>{t("invite.draftId", { draftId: invite.draftId })}</p>
      <p>{t("invite.buyer", { buyer: invite.buyerAddress })}</p>
      <button type="button" disabled={submitting} onClick={() => void handleAccept()}>
        {submitting ? t("invite.accepting") : t("invite.accept")}
      </button>
    </section>
  );
}
