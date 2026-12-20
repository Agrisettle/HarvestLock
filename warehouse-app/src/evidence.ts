/**
 * Dispute evidence and the shared timeline (issue #579): the signed texts,
 * content hashing, and the API calls. coop-pwa and warehouse-app hold
 * byte-identical copies, checked by their tests, until shared packages
 * (#584) remove the copies. The API side is api/src/evidence.ts and
 * api/src/evidenceRoutes.ts; docs/dispute-evidence.md has the flow.
 */

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const READ_SESSION_MS = 10 * 60_000;

export type EvidenceKind = "file" | "note" | "reading";
export type PartyRole = "buyer" | "cooperative" | "warehouse_operator";

export type EvidenceContent =
  | { kind: "file"; fileName: string; mediaType: string; bytes: Uint8Array }
  | { kind: "note"; note: string }
  | { kind: "reading"; label: string; value: string; unit: string | null; note: string | null };

/** Mirrors serializeEvidence in api/src/evidenceRoutes.ts. */
export interface Evidence {
  id: string;
  disputeDeadline: string;
  submitter: string;
  role: PartyRole;
  kind: EvidenceKind;
  note: string | null;
  reading: { label: string; value: string; unit: string | null } | null;
  file: { name: string; mediaType: string; sizeBytes: number; sha256: string } | null;
  contentSha256: string;
  supersedes: string | null;
  supersededBy: string | null;
  signedMessage: string;
  signature: string;
  createdAt: string;
}

export interface TimelineItem {
  id: string;
  at: string;
  source: "chain" | "intake" | "mediation" | "evidence";
  type: string;
  actor: string | null;
  detail: Record<string, unknown>;
}

export interface Timeline {
  disputed: boolean;
  disputeDeadline: string | null;
  viewer: { address: string | null; role: PartyRole | "arbiter" | "operator" };
  items: TimelineItem[];
}

/** A ten-minute read signature: see readSessionMessage. */
export interface ReadSession {
  address: string;
  timestamp: string;
  signature: string;
}

export type SignMessage = (message: string, address: string) => Promise<string>;

export function evidenceMessage(
  contractId: string,
  issuedAt: number,
  e: { kind: EvidenceKind; contentSha256: string; supersedes: string | null },
): string {
  const lines = [
    "HarvestLock evidence v1",
    `contract: ${contractId}`,
    `issued: ${issuedAt}`,
    `kind: ${e.kind}`,
    `sha256: ${e.contentSha256}`,
  ];
  if (e.supersedes) lines.push(`supersedes: ${e.supersedes}`);
  return lines.join("\n");
}

export const readSessionMessage = (contractId: string, timestampMs: string) =>
  `HarvestLock:dispute-timeline:${contractId}:${timestampMs}`;

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Same rules as the API: a file's bytes, a note's text, or `label\nvalue\nunit\nnote`. */
export function contentSha256(c: EvidenceContent): Promise<string> {
  if (c.kind === "file") return sha256Hex(c.bytes);
  if (c.kind === "note") return sha256Hex(c.note);
  return sha256Hex([c.label, c.value, c.unit ?? "", c.note ?? ""].join("\n"));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function openReadSession(
  sign: SignMessage,
  contractId: string,
  address: string,
  nowMs: () => number = Date.now,
): Promise<ReadSession> {
  const timestamp = String(nowMs());
  return { address, timestamp, signature: await sign(readSessionMessage(contractId, timestamp), address) };
}

export const sessionFresh = (s: ReadSession | null, nowMs: number = Date.now()): s is ReadSession =>
  s !== null && nowMs - Number(s.timestamp) < READ_SESSION_MS - 30_000;

async function fail(path: string, res: Response): Promise<never> {
  const text = await res.text();
  let message = `${path} -> ${res.status}`;
  try {
    message = (JSON.parse(text) as { message?: string }).message ?? message;
  } catch {
    // Not JSON (a proxy's error page): the status is all there is.
  }
  throw new Error(message);
}

const sessionHeaders = (s: ReadSession) => ({ "x-address": s.address, "x-timestamp": s.timestamp, "x-signature": s.signature });

export async function getDisputeTimeline(contractId: string, session: ReadSession): Promise<Timeline> {
  const path = `/commitments/${encodeURIComponent(contractId)}/evidence/timeline`;
  const res = await fetch(`${API_URL}${path}`, { headers: sessionHeaders(session) });
  if (!res.ok) return fail(path, res);
  return res.json() as Promise<Timeline>;
}

export async function downloadEvidenceFile(contractId: string, evidenceId: string, session: ReadSession): Promise<Blob> {
  const path = `/commitments/${encodeURIComponent(contractId)}/evidence/${encodeURIComponent(evidenceId)}/file`;
  const res = await fetch(`${API_URL}${path}`, { headers: sessionHeaders(session) });
  if (!res.ok) return fail(path, res);
  return res.blob();
}

/** Signs and submits. Not retried: a submission is a write. */
export async function submitEvidence(
  sign: SignMessage,
  contractId: string,
  address: string,
  content: EvidenceContent,
  supersedes: string | null,
  nowMs: () => number = Date.now,
): Promise<Evidence> {
  const issuedAt = Math.floor(nowMs() / 1000);
  const hash = await contentSha256(content);
  const signature = await sign(evidenceMessage(contractId, issuedAt, { kind: content.kind, contentSha256: hash, supersedes }), address);
  const fields =
    content.kind === "file"
      ? { fileName: content.fileName, mediaType: content.mediaType, contentBase64: toBase64(content.bytes) }
      : content.kind === "note"
        ? { note: content.note }
        : { label: content.label, value: content.value, unit: content.unit, note: content.note };
  const path = `/commitments/${encodeURIComponent(contractId)}/evidence`;
  const res = await fetch(`${API_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      submitterPublicKey: address,
      kind: content.kind,
      ...fields,
      ...(supersedes ? { supersedes } : {}),
      issuedAt,
      signature,
    }),
  });
  if (!res.ok) return fail(path, res);
  return res.json() as Promise<Evidence>;
}
