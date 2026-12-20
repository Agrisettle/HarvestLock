import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";
import { normalizeNigerianPhone } from "../sms/provider.js";
import { verifyUssdPin } from "../db/allocationMembers.js";
import { getNotificationSummary } from "../notifications.js";

/**
 * Issue #547. USSD session handling for members on feature phones, who
 * have no app and often no mobile data -- PRD's SMS-first framing (see
 * docs/sms-templates.md) extended to a pull channel: a member dials in
 * instead of waiting for a push.
 *
 * Request/response shape follows the common aggregator convention (used
 * by Africa's Talking and most Nigerian USSD aggregators reselling MTN/
 * Airtel/Glo/9mobile shortcodes): each key press is a *new* HTTP request
 * carrying the *entire* dial string so far, `*`-separated
 * (`sessionId`/`phoneNumber`/`text`). A response beginning `CON` keeps the
 * session open and is shown as the next screen; `END` closes it. There is
 * no server-held TCP connection to keep alive between key presses, so all
 * state lives in `ussd_sessions`, keyed by the aggregator's `sessionId`.
 *
 * "Nothing sensitive shown without a PIN" (#547's acceptance criteria):
 * every session starts unauthenticated and the first screen is always the
 * PIN prompt, regardless of what `text` already contains, until a PIN
 * entered against *some* allocation_members row for the dialling number
 * verifies (see recordAllocationMembers / verifyUssdPin). Three wrong
 * PINs in one session end it rather than allow unlimited guessing.
 */

const MAX_PIN_ATTEMPTS = 3;
/** Aggregators cap a single USSD screen at 182 characters including the CON/END prefix (issue #547's own stated limit). */
export const USSD_MAX_RESPONSE_CHARS = 182;

export interface UssdRequest {
  sessionId: string;
  phoneNumber: string;
  /** Full dial string so far, e.g. "1234*1" -- never just the latest key press. */
  text: string;
}

interface SessionRow {
  session_id: string;
  member_id: string | null;
  pin_attempts: number;
  language: string | null;
}

async function loadSession(sessionId: string): Promise<SessionRow> {
  await pool.query(
    `INSERT INTO ussd_sessions (session_id) VALUES ($1) ON CONFLICT (session_id) DO NOTHING`,
    [sessionId],
  );
  const { rows } = await pool.query<SessionRow>(
    `SELECT session_id, member_id, pin_attempts, language FROM ussd_sessions WHERE session_id = $1`,
    [sessionId],
  );
  return rows[0]!;
}

async function findMemberByPhoneAndPin(
  phoneNumber: string,
  pin: string,
): Promise<{ id: string; contractId: string; shareBps: number } | null> {
  const { rows } = await pool.query<{ id: string; contract_id: string; share_bps: number; ussd_pin_hash: string | null; ussd_pin_salt: string | null }>(
    `SELECT id, contract_id, share_bps, ussd_pin_hash, ussd_pin_salt
     FROM allocation_members WHERE phone_number = $1 AND erased_at IS NULL`,
    [phoneNumber],
  );
  for (const row of rows) {
    if (verifyUssdPin(row.ussd_pin_hash, row.ussd_pin_salt, pin)) {
      return { id: row.id, contractId: row.contract_id, shareBps: row.share_bps };
    }
  }
  return null;
}

function truncateContractId(contractId: string): string {
  return contractId.length > 8 ? `…${contractId.slice(-8)}` : contractId;
}

/**
 * Pure-ish request handler (the only side effects are the DB reads/writes
 * described above) so test/ussd.test.ts can drive it with recorded dial
 * strings without going through Fastify at all.
 */
export async function handleUssdRequest(input: UssdRequest): Promise<string> {
  const session = await loadSession(input.sessionId);
  const phone = normalizeNigerianPhone(input.phoneNumber);
  const parts = input.text.split("*").filter((p) => p.length > 0);

  if (!session.member_id) {
    if (parts.length === 0) {
      return "CON Welcome to HarvestLock. Enter your 4-digit PIN:";
    }
    const pinAttempt = parts[parts.length - 1]!;
    const matched = phone ? await findMemberByPhoneAndPin(phone, pinAttempt) : null;
    if (!matched) {
      const attempts = session.pin_attempts + 1;
      await pool.query(`UPDATE ussd_sessions SET pin_attempts = $2, updated_at = now() WHERE session_id = $1`, [
        input.sessionId,
        attempts,
      ]);
      if (attempts >= MAX_PIN_ATTEMPTS) {
        return "END Too many incorrect PINs. Contact your cooperative to continue.";
      }
      return "CON Incorrect PIN. Enter your 4-digit PIN:";
    }
    await pool.query(`UPDATE ussd_sessions SET member_id = $2, updated_at = now() WHERE session_id = $1`, [
      input.sessionId,
      matched.id,
    ]);
    return mainMenu();
  }

  // Authenticated: everything after the PIN (the first part) is menu navigation.
  const nav = parts.slice(1);
  if (nav.length === 0) {
    return mainMenu();
  }

  const choice = nav[0]!;
  if (nav.length === 1) {
    switch (choice) {
      case "1":
        return endWithinBudget(await commitmentsScreen(session.member_id));
      case "2":
        return endWithinBudget(await shareScreen(session.member_id));
      case "3":
        return endWithinBudget(await payoutStatusScreen(session.member_id));
      case "4":
        return "CON Choose a language:\n1. English\n2. Yoruba\n3. Hausa\n4. Igbo";
      default:
        return "END Invalid selection.";
    }
  }

  if (choice === "4" && nav.length === 2) {
    const languageChoice = nav[1]!;
    const language = { "1": "en", "2": "yo", "3": "ha", "4": "ig" }[languageChoice];
    if (!language) return "END Invalid selection.";
    await pool.query(`UPDATE ussd_sessions SET language = $2, updated_at = now() WHERE session_id = $1`, [
      input.sessionId,
      language,
    ]);
    return "END Language saved.";
  }

  return "END Invalid selection.";
}

function mainMenu(): string {
  return "CON HarvestLock\n1. My commitments\n2. My share\n3. Payout status\n4. Language";
}

async function commitmentsScreen(memberId: string): Promise<string> {
  const { rows } = await pool.query<{ phone_number: string | null }>(
    `SELECT phone_number FROM allocation_members WHERE id = $1`,
    [memberId],
  );
  const phone = rows[0]?.phone_number;
  if (!phone) return "No active commitments found.";
  const { rows: members } = await pool.query<{ contract_id: string; share_bps: number }>(
    `SELECT contract_id, share_bps FROM allocation_members
     WHERE phone_number = $1 AND erased_at IS NULL
     ORDER BY created_at DESC LIMIT 3`,
    [phone],
  );
  if (members.length === 0) return "No active commitments found.";
  return members.map((m) => `${truncateContractId(m.contract_id)}: ${(m.share_bps / 100).toFixed(2)}%`).join("; ");
}

async function shareScreen(memberId: string): Promise<string> {
  const { rows } = await pool.query<{ contract_id: string; share_bps: number }>(
    `SELECT contract_id, share_bps FROM allocation_members WHERE id = $1`,
    [memberId],
  );
  const row = rows[0];
  if (!row) return "Share not found.";
  return `Your share of ${truncateContractId(row.contract_id)} is ${(row.share_bps / 100).toFixed(2)}%.`;
}

async function payoutStatusScreen(memberId: string): Promise<string> {
  const { rows } = await pool.query<{ contract_id: string }>(
    `SELECT contract_id FROM allocation_members WHERE id = $1`,
    [memberId],
  );
  const contractId = rows[0]?.contract_id;
  if (!contractId) return "Payout status not found.";
  const summary = await getNotificationSummary(contractId);
  const latest = summary[summary.length - 1];
  if (!latest) return "No payout events recorded yet.";
  const delivered = latest.messages.sent + latest.messages.delivered;
  return `Latest event: ${latest.event_key}. ${delivered} of your cooperative's messages delivered.`;
}

/** Keeps a terminal screen inside the aggregator's character budget rather than letting the gateway truncate it mid-word. */
function endWithinBudget(body: string): string {
  const prefix = "END ";
  const budget = USSD_MAX_RESPONSE_CHARS - prefix.length;
  return prefix + (body.length > budget ? `${body.slice(0, budget - 1)}…` : body);
}

export function registerUssdRoutes(app: FastifyInstance) {
  app.post<{ Body: Partial<UssdRequest> }>(
    "/ussd",
    async (req: FastifyRequest<{ Body: Partial<UssdRequest> }>, reply) => {
      const { sessionId, phoneNumber, text } = req.body ?? {};
      if (!sessionId || !phoneNumber) {
        return reply.send("END Invalid request.");
      }
      const response = await handleUssdRequest({ sessionId, phoneNumber, text: text ?? "" });
      reply.header("Content-Type", "text/plain");
      return reply.send(response);
    },
  );
}
