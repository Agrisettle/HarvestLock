import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { pool } from "./db/pool.js";

export function bucket(method: string, route: string) {
  if (/otp/i.test(route)) return "otp";
  if (/\/submit\/?$/.test(route)) return "submit";
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return "reads";
  return "simulate";
}
const defaults = { otp: 5, submit: 20, simulate: 30, reads: 100 };
export function budget(req: FastifyRequest) {
  const group = bucket(req.method, req.routeOptions.url ?? "");
  const n = Number(process.env["LIMIT_" + group.toUpperCase()] ?? defaults[group]);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid rate budget for " + group);
  return n;
}
export function identity(req: FastifyRequest) {
  const session = (req as FastifyRequest & { session?: { userId?: string } }).session;
  return session?.userId ? "session:" + session.userId : "ip:" + req.ip;
}
export const blocked = { otp: 0, submit: 0, simulate: 0, reads: 0 };
export function onExceeded(req: FastifyRequest) {
  const group = bucket(req.method, req.routeOptions.url ?? "");
  blocked[group]++;
  req.log.warn({ metric: "rate_limit_hits_total", group, count: blocked[group] }, "request throttled");
}

export class WindowStore {
  private prefix = "global";
  child(route: { path: string }) {
    const store = new WindowStore();
    store.prefix = (route as { routeInfo?: { url?: string } }).routeInfo?.url ?? route.path ?? "custom";
    return store;
  }
  incr(key: string, done: (error: Error | null, value?: { current: number; ttl: number }) => void, ms: number) {
    const digest = createHash("sha256").update(this.prefix + ":" + key).digest("hex");
    void pool.query(
      `INSERT INTO rate_windows AS w VALUES ($1,1,clock_timestamp()+$2::int*interval '1 ms')
       ON CONFLICT(bucket_key) DO UPDATE SET
         hits=CASE WHEN w.expires<=statement_timestamp() THEN 1 ELSE w.hits+1 END,
         expires=CASE WHEN w.expires<=statement_timestamp() THEN excluded.expires ELSE w.expires END
       RETURNING hits AS current, greatest(1,ceil(extract(epoch FROM expires-clock_timestamp())*1000))::int AS ttl`, [digest, ms],
    ).then(r => done(null, r.rows[0]), done);
  }
}
