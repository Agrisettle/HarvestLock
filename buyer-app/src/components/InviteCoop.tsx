import { useState } from "react";

export interface InviteCoopProps {
  draftId: string;
  buyerAddress: string;
  apiBaseUrl?: string;
}

export function InviteCoop({ draftId, buyerAddress, apiBaseUrl = "" }: InviteCoopProps) {
  const [phoneNumber, setPhoneNumber] = useState("");
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [smsSent, setSmsSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`${apiBaseUrl}/invites`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          draftId,
          buyerAddress,
          phoneNumber: phoneNumber.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `Request failed (${res.status})`);
      }
      const data = (await res.json()) as { inviteUrl: string; smsSent: boolean };
      setInviteUrl(data.inviteUrl);
      setSmsSent(data.smsSent);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create invite");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section aria-label="Invite Cooperative">
      <h3>Invite Cooperative</h3>
      <form onSubmit={(e) => void handleCreateInvite(e)}>
        <label>
          Cooperative Phone (optional for SMS)
          <input
            type="tel"
            value={phoneNumber}
            onChange={(e) => setPhoneNumber(e.target.value)}
            placeholder="+254700000001"
          />
        </label>
        <button type="submit" disabled={submitting}>
          {submitting ? "Creating..." : "Create Invite Link"}
        </button>
      </form>
      {error && <p role="alert">{error}</p>}
      {inviteUrl && (
        <div role="status">
          <p>
            Invite link: <a href={inviteUrl}>{inviteUrl}</a>
          </p>
          {smsSent && <p>SMS invite sent.</p>}
        </div>
      )}
    </section>
  );
}
