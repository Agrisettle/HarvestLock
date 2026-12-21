import type { ServerResponse } from "node:http";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.js";
import { pool } from "../db/pool.js";
import { isOperator, sep53Hash } from "../payouts/routes.js";
import {
  latestEventId,
  listEventsAfter,
  subscribeCommitmentEvents,
  type CommitmentEvent,
  type EventScope,
} from "./store.js";

/**
 * Server-sent events for live commitment updates (issue #541).
 *
 *   GET /commitments/:contractId/stream   (one commitment)
 *   GET /parties/:address/stream          (everything that party is on)
 *
 * Authorisation: there is no session layer yet (see
 * docs/identity-session-model.md), so a stream is authorised the way
 * the payouts board already is — the operator key, or a SEP-53
 * signature by an address the scope belongs to (a party of the
 * commitment, or the party themselves), over
 * `HarvestLock:stream:<scope>:<timestamp-ms>` with the usual
 * x-party-address / x-timestamp / x-signature headers. When the
 * identity model lands, this check is the one place to swap.
 *
 * Resume: every frame carries the event's global sequence id. A
 * reconnecting client sends `Last-Event-ID: <id>` (the header
 * EventSource sends automatically, or a query param for fetch
 * clients) and the server replays every event after it before
 * streaming live ones — no missed events, no duplicates (the writer
 * dedupes by id). A fresh connect with no cursor starts at the head
 * and is told the head via the initial `ready` frame.
 *
 * Back-pressure: outbound frames queue in a bounded buffer. A slow
 * consumer whose buffer fills is disconnected; its next reconnect
 * resumes by Last-Event-ID, so closing is lossless. Heartbeats
 * (SSE comments) keep proxies from idling the connection out.
 */

export const STREAM_SESSION_MS = 10 * 60_000;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const DEFAULT_MAX_QUEUE = 100;

export const streamScopeKey = (scope: EventScope): string =>
  scope.kind === "contract" ? `commitment:${scope.contractId}` : `party:${scope.address}`;

export const streamMessage = (scope: EventScope, timestampMs: string): string =>
  `HarvestLock:stream:${streamScopeKey(scope)}:${timestampMs}`;

function verifyPartySignature(req: FastifyRequest, scope: EventScope, signer: string): boolean {
  const timestamp = req.headers["x-timestamp"];
  const signature = Buffer.from(String(req.headers["x-signature"] ?? ""), "base64");
  return (
    typeof timestamp === "string" &&
    /^\d{13}$/.test(timestamp) &&
    Math.abs(Date.now() - Number(timestamp)) <= STREAM_SESSION_MS &&
    signature.length === 64 &&
    StrKey.isValidEd25519PublicKey(signer) &&
    Keypair.fromPublicKey(signer).verify(sep53Hash(streamMessage(scope, timestamp)), signature)
  );
}

/**
 * Operator, or a proven party of the scope. Throws ForbiddenError /
 * NotFoundError (before the reply is hijacked, so normal error
 * handling applies). Returns the authorised identity.
 */
export async function authorizeStream(req: FastifyRequest, scope: EventScope): Promise<string> {
  if (isOperator(req)) return "operator";
  const signer = req.headers["x-party-address"];
  if (typeof signer !== "string" || !signer) {
    throw new ForbiddenError("stream requires the operator key or a party signature (x-party-address, x-timestamp, x-signature)");
  }
  if (scope.kind === "party") {
    if (signer !== scope.address) throw new ForbiddenError("a party stream can only be opened by that party");
    if (!verifyPartySignature(req, scope, signer)) throw new ForbiddenError("party signature is missing, stale, or invalid");
    return signer;
  }
  const { rows } = await pool.query<{ buyer_address: string; cooperative_address: string; warehouse_address: string }>(
    `SELECT buyer_address, cooperative_address, warehouse_address FROM commitments WHERE contract_id = $1`,
    [scope.contractId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError(`commitment not found: ${scope.contractId}`);
  if (signer !== row.buyer_address && signer !== row.cooperative_address && signer !== row.warehouse_address) {
    throw new ForbiddenError("only a party of this commitment can stream it");
  }
  if (!verifyPartySignature(req, scope, signer)) throw new ForbiddenError("party signature is missing, stale, or invalid");
  return signer;
}

export function frameEvent(event: CommitmentEvent): string {
  const data = JSON.stringify({
    eventId: event.id,
    contractId: event.contractId,
    type: event.eventType,
    source: event.source,
    statusFrom: event.statusFrom,
    statusTo: event.statusTo,
    ledgerSequence: event.ledgerSequence,
    txHash: event.txHash,
    occurredAt: event.occurredAt,
    buyer: event.buyerAddress,
    cooperative: event.cooperativeAddress,
    warehouseOperator: event.warehouseAddress,
    payload: event.payload,
  });
  return `id: ${event.id}\nevent: ${event.eventType}\ndata: ${data}\n\n`;
}

/**
 * One SSE connection's outbound writer: ordered, deduped by event id,
 * bounded. `write` returning false (kernel buffer full) parks the
 * rest in the queue until `drain`; a queue over the cap closes the
 * connection instead of growing memory for a consumer who is not
 * reading — resume-by-cursor makes that lossless.
 */
export class SseWriter {
  private queue: string[] = [];
  private waitingDrain = false;
  private lastSentId = 0;
  closed = false;

  constructor(
    private readonly raw: ServerResponse,
    private readonly opts: { maxQueue?: number; onClose?: (reason: "client" | "slow-consumer" | "server") => void } = {},
  ) {
    this.maxQueue = opts.maxQueue ?? DEFAULT_MAX_QUEUE;
    raw.on("drain", () => {
      this.waitingDrain = false;
      this.pump();
    });
    raw.on("close", () => this.handleClose("client"));
  }

  private readonly maxQueue: number;

  private handleClose(reason: "client" | "slow-consumer" | "server"): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.opts.onClose?.(reason);
  }

  /** Queues one event frame; returns false when it (or the connection) was dropped. */
  send(event: CommitmentEvent): boolean {
    if (this.closed) return false;
    const id = Number(event.id);
    if (id <= this.lastSentId) return false; // dedupe: replay/live overlap, NOTIFY echo
    this.lastSentId = id;
    return this.enqueue(frameEvent(event));
  }

  heartbeat(): void {
    if (!this.closed) this.enqueue(": heartbeat\n\n");
  }

  rawFrame(frame: string): void {
    if (!this.closed) this.enqueue(frame);
  }

  private enqueue(frame: string): boolean {
    if (this.closed) return false;
    this.queue.push(frame);
    if (this.queue.length > this.maxQueue) {
      this.handleClose("slow-consumer");
      try {
        this.raw.end();
      } catch {
        // already gone
      }
      return false;
    }
    this.pump();
    return true;
  }

  private pump(): void {
    if (this.closed || this.waitingDrain) return;
    while (this.queue.length > 0) {
      const frame = this.queue.shift()!;
      let accepted: boolean;
      try {
        accepted = this.raw.write(frame);
      } catch {
        this.handleClose("client");
        return;
      }
      if (!accepted) {
        this.waitingDrain = true;
        return;
      }
    }
  }

  /** Server-initiated close (shutdown, route teardown). */
  close(): void {
    this.handleClose("server");
    try {
      this.raw.end();
    } catch {
      // already gone
    }
  }

  get lastSent(): number {
    return this.lastSentId;
  }

  /**
   * Seeds the dedupe cursor before the first send (connect time):
   * anything at or below the seed — e.g. a late cross-instance
   * NOTIFY echo of an event that predates this connection — is
   * dropped instead of delivered as if it were live.
   */
  seedAfter(id: number): void {
    if (id > this.lastSentId) this.lastSentId = id;
  }
}

/**
 * The resume cursor, when the client supplied one. Absent cursor =
 * fresh connect: start at the head (the `ready` frame reports it),
 * do not replay history. Present cursor (Last-Event-ID header, which
 * EventSource sends automatically, or `?lastEventId=` for fetch
 * clients) = resume: replay everything after it.
 */
function parseLastEventId(req: FastifyRequest): { hasCursor: boolean; cursor: number } {
  const header = req.headers["last-event-id"];
  const query = (req.query as { lastEventId?: string } | undefined)?.lastEventId;
  const raw = (typeof header === "string" ? header : undefined) ?? query;
  if (raw === undefined || raw === "") return { hasCursor: false, cursor: 0 };
  if (!/^\d{1,18}$/.test(raw)) throw new BadRequestError(`Last-Event-ID must be a non-negative integer, got ${raw}`);
  return { hasCursor: true, cursor: Number(raw) };
}

function inScope(event: CommitmentEvent, scope: EventScope): boolean {
  return scope.kind === "contract"
    ? event.contractId === scope.contractId
    : event.buyerAddress === scope.address ||
        event.cooperativeAddress === scope.address ||
        event.warehouseAddress === scope.address;
}

export interface StreamRouteOptions {
  heartbeatMs?: number;
  maxQueue?: number;
  replayBatch?: number;
}

export function registerStreamRoutes(app: FastifyInstance, opts: StreamRouteOptions = {}): void {
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const replayBatch = opts.replayBatch ?? 500;
  // Live writers, so server shutdown ends streams promptly (clients
  // reconnect and resume by Last-Event-ID) instead of hanging close.
  const writers = new Set<SseWriter>();
  app.addHook("onClose", async () => {
    for (const writer of writers) writer.close();
    writers.clear();
  });

  async function handleStream(req: FastifyRequest, reply: import("fastify").FastifyReply, scope: EventScope): Promise<void> {
    await authorizeStream(req, scope);
    const { hasCursor, cursor: requestedCursor } = parseLastEventId(req);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const writer = new SseWriter(raw, {
      maxQueue: opts.maxQueue,
      onClose: () => writers.delete(writer),
    });
    writers.add(writer);
    let replaying = true;
    const buffered: CommitmentEvent[] = [];
    const unsubscribe = subscribeCommitmentEvents((event) => {
      if (writer.closed || !inScope(event, scope)) return;
      if (replaying) {
        buffered.push(event);
      } else {
        writer.send(event);
      }
    });
    const heartbeat = setInterval(() => writer.heartbeat(), heartbeatMs);
    heartbeat.unref?.();
    raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    writer.rawFrame("retry: 3000\n\n");
    // Replay everything after the cursor, then release live events
    // buffered during the replay (deduped/sorted by the writer). A
    // fresh connect has no cursor: start at the current head — the
    // subscription above is already buffering anything newer, so
    // nothing between the head read and live mode is lost.
    try {
      let cursor = hasCursor ? requestedCursor : await latestEventId(scope).catch(() => 0);
      writer.seedAfter(cursor);
      for (;;) {
        const batch = await listEventsAfter(scope, cursor, replayBatch);
        if (batch.length === 0) break;
        for (const event of batch) {
          cursor = Number(event.id);
          if (!writer.send(event)) break;
        }
        if (writer.closed) break;
      }
      const head = await latestEventId(scope).catch(() => cursor);
      writer.rawFrame(`event: ready\ndata: ${JSON.stringify({ head, scope: streamScopeKey(scope) })}\n\n`);
    } catch (err) {
      req.log.warn({ err }, "SSE replay failed");
    } finally {
      replaying = false;
      buffered.sort((a, b) => Number(a.id) - Number(b.id));
      for (const event of buffered) writer.send(event);
    }
  }

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/stream", async (req, reply) => {
    if (!StrKey.isValidContract(req.params.contractId)) {
      throw new BadRequestError(`not a valid contract ID: ${req.params.contractId}`);
    }
    await handleStream(req, reply, { kind: "contract", contractId: req.params.contractId });
  });

  app.get<{ Params: { address: string } }>("/parties/:address/stream", async (req, reply) => {
    if (!StrKey.isValidEd25519PublicKey(req.params.address)) {
      throw new BadRequestError(`not a valid public key: ${req.params.address}`);
    }
    await handleStream(req, reply, { kind: "party", address: req.params.address });
  });
}
