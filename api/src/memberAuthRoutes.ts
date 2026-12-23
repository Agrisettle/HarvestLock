import type { FastifyInstance, FastifyRequest } from "fastify";
import { HttpError, ForbiddenError } from "./errors.js";
import type { SmsProvider } from "./sms/provider.js";
import {
  authenticateMemberSession,
  getMemberAllocations,
  getPayoutBlock,
  requestMemberOtp,
  revokeMemberSession,
  verifyMemberOtp,
  type VerifiedMemberSession,
} from "./db/memberAuth.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function bearerToken(req: FastifyRequest): string | null {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match?.[1]?.trim() || null;
}

export async function memberSessionFromRequest(req: FastifyRequest): Promise<VerifiedMemberSession | null> {
  const token = bearerToken(req);
  if (!token) return null;
  return authenticateMemberSession(token);
}

export async function requireMemberSession(req: FastifyRequest): Promise<VerifiedMemberSession> {
  const token = bearerToken(req);
  if (!token) throw new HttpError(401, "member session required");
  const session = await authenticateMemberSession(token);
  if (!session) throw new HttpError(401, "member session expired or invalid");
  return session;
}

/**
 * Enforces the SIM-swap / phone-change cool-down before a payout-affecting
 * action. Routes that support both public bearer links and member sessions
 * call this when a member session is present.
 */
export async function assertMemberPayoutAllowed(session: VerifiedMemberSession, now?: Date): Promise<void> {
  if (session.scope !== "member_read") {
    throw new ForbiddenError("member session scope does not allow payout actions");
  }
  const block = await getPayoutBlock(session.phoneHash, { simSwapFlag: session.simSwapFlag, now });
  if (block.blocked) {
    const until = block.blockedUntil ? ` until ${block.blockedUntil}` : "";
    const reason =
      block.reason === "sim_swap_signal"
        ? "a recent SIM-swap signal"
        : "a recent phone-number change";
    throw new ForbiddenError(`payout actions are blocked because of ${reason}${until}`);
  }
}

export function registerMemberAuthRoutes(app: FastifyInstance, opts: { smsProvider: SmsProvider }) {
  // Route config adds the global per-IP bucket where the rate-limit plugin
  // is active; the DB-backed per-phone window/attempt limits in
  // db/memberAuth.ts still apply in tests and across multiple API instances.
  app.post<{ Body: { phoneNumber?: unknown } }>(
    "/member-auth/otp",
    { config: { rateLimit: { max: 5, timeWindow: 60_000 } } },
    async (req) => {
      if (typeof req.body.phoneNumber !== "string" || !req.body.phoneNumber.trim()) {
        throw new HttpError(400, "phoneNumber is required");
      }
      return requestMemberOtp({ phoneNumber: req.body.phoneNumber, provider: opts.smsProvider });
    },
  );

  app.post<{ Body: { challengeId?: unknown; code?: unknown } }>(
    "/member-auth/verify",
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (req) => {
      const { challengeId, code } = req.body;
      if (typeof challengeId !== "string" || !UUID_RE.test(challengeId)) {
        throw new HttpError(400, "challengeId must be a UUID");
      }
      if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
        throw new HttpError(400, "code must be a 6-digit string");
      }
      return verifyMemberOtp({ challengeId, code });
    },
  );

  app.get("/member-auth/me", async (req) => {
    const session = await requireMemberSession(req);
    const block = await getPayoutBlock(session.phoneHash, { simSwapFlag: session.simSwapFlag });
    return {
      sessionId: session.id,
      scope: session.scope,
      memberIds: session.memberIds,
      expiresAt: session.expiresAt.toISOString(),
      payoutBlocked: block.blocked,
      payoutBlockedReason: block.reason ?? null,
      payoutBlockedUntil: block.blockedUntil ?? null,
    };
  });

  app.get("/member-auth/allocations", async (req) => {
    const session = await requireMemberSession(req);
    return { allocations: await getMemberAllocations(session) };
  });

  app.post("/member-auth/logout", async (req) => {
    const token = bearerToken(req);
    if (!token) throw new HttpError(401, "member session required");
    await revokeMemberSession(token);
    return { ok: true };
  });
}
