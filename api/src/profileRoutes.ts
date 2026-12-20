import type { FastifyInstance } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import { BadRequestError, ForbiddenError } from "./errors.js";
import { isOperator } from "./payouts/routes.js";
import { getPublicProfile, ProfileNotPublicError, setProfileVisibility, type PartyRole } from "./profile.js";
import { issueStandingCredential, revokeCredential, verifyStandingCredential } from "./credentials.js";

function requireAddress(address: string): void {
  if (!StrKey.isValidEd25519PublicKey(address)) {
    throw new BadRequestError(`address is not a valid public key: ${address}`);
  }
}

function requireRole(role: unknown): PartyRole {
  if (role !== "cooperative" && role !== "buyer") {
    throw new BadRequestError(`role must be "cooperative" or "buyer", got ${String(role)}`);
  }
  return role;
}

/** Public reputation profiles (#569) and their verifiable-credential export (#571). */
export async function profileRoutes(app: FastifyInstance) {
  app.get<{ Params: { address: string }; Querystring: { role?: string } }>(
    "/parties/:address/profile",
    async (req) => {
      requireAddress(req.params.address);
      const role = requireRole(req.query.role);
      try {
        return await getPublicProfile(req.params.address, role);
      } catch (err) {
        if (err instanceof ProfileNotPublicError) throw new ForbiddenError(err.message);
        throw err;
      }
    },
  );

  // The address itself sets its own visibility -- there's no session layer
  // yet to prove the caller controls that key (same gap mediation.ts's own
  // doc comment names for its own signed-message approach), so this is
  // deliberately only reachable with the operator key for now, same
  // convention as appealsRoutes.ts's decide step. Revisit once
  // docs/identity-session-model.md lands and a party can sign this request
  // itself.
  app.put<{
    Params: { address: string };
    Body: { role?: string; public?: boolean };
  }>("/parties/:address/profile-visibility", async (req, reply) => {
    if (!isOperator(req)) throw new ForbiddenError("operator key required to change profile visibility");
    requireAddress(req.params.address);
    const role = requireRole(req.body?.role);
    if (typeof req.body?.public !== "boolean") throw new BadRequestError("public must be a boolean");
    const row = await setProfileVisibility(req.params.address, role, req.body.public);
    return reply.send({ address: row.address, role: row.role, public: row.public });
  });

  app.post<{ Params: { address: string }; Body: { role?: string; validityDays?: number } }>(
    "/parties/:address/credential",
    async (req, reply) => {
      requireAddress(req.params.address);
      const role = requireRole(req.body?.role);
      const validityDays = req.body?.validityDays;
      if (validityDays !== undefined && (!Number.isInteger(validityDays) || validityDays <= 0)) {
        throw new BadRequestError(`validityDays must be a positive integer, got ${String(validityDays)}`);
      }
      try {
        const credential = await issueStandingCredential(req.params.address, role, validityDays);
        return reply.code(201).send(credential);
      } catch (err) {
        if (err instanceof ProfileNotPublicError) throw new ForbiddenError(err.message);
        throw err;
      }
    },
  );

  app.post<{ Body: { jwt?: string } }>("/credentials/verify", async (req) => {
    if (typeof req.body?.jwt !== "string" || req.body.jwt.trim().length === 0) {
      throw new BadRequestError("jwt is required");
    }
    return verifyStandingCredential(req.body.jwt);
  });

  app.post<{ Params: { id: string }; Body: { address?: string; reason?: string } }>(
    "/credentials/:id/revoke",
    async (req, reply) => {
      if (!isOperator(req)) throw new ForbiddenError("operator key required to revoke a credential");
      if (typeof req.body?.address !== "string") throw new BadRequestError("address is required");
      requireAddress(req.body.address);
      await revokeCredential(req.params.id, req.body.address, req.body.reason);
      return reply.code(204).send();
    },
  );
}
