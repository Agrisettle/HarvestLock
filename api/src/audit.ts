import { createHash, createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { StrKey, Keypair } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { identity } from "./limits.js";

type Event = {
  id: string; actor: string; route: string; contract: string | null;
  request_hash: string; result: number; occurred: string; previous_hash: string;
};
export function digest(e: Event) {
  return createHash("sha256").update(JSON.stringify([e.id, e.actor, e.route,
    e.contract, e.request_hash, e.result, e.occurred, e.previous_hash])).digest("hex");
}
export function verify(rows: (Event & {hash: string})[], anchors: {event_id:string; hash:string}[]) {
  let previous = "";
  const heads = new Map(anchors.map(a => [a.event_id, a.hash]));
  for (const e of rows) {
    if (e.previous_hash !== previous || digest(e) !== e.hash ||
        (heads.has(e.id) && heads.get(e.id) !== e.hash)) return { valid:false, firstBreak:e.id };
    heads.delete(e.id);
    previous = e.hash;
  }
  return heads.size ? {valid:false, firstBreak:heads.keys().next().value} : {valid:true, head:previous};
}
export async function appendAuditEvent(event: Omit<Event,"id"|"previous_hash">) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(510014)");
    const {rows:[row]} = await db.query("SELECT nextval('audit_events_id_seq')::text AS id, coalesce((SELECT hash FROM audit_events ORDER BY id DESC LIMIT 1),'') AS previous_hash");
    const e = {...event, ...row};
    await db.query("INSERT INTO audit_events(id,actor,route,contract,request_hash,result,occurred,previous_hash,hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [e.id,e.actor,e.route,e.contract,e.request_hash,e.result,e.occurred,e.previous_hash,digest(e)]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally { db.release(); }
}
export function installAudit(app: FastifyInstance) {
  const key = process.env.AUDIT_HMAC_KEY;
  if (!key || key.length < 32) throw new Error("Set AUDIT_HMAC_KEY (32+ characters)");
  const token = (data:string) => createHmac("sha256",key).update(data).digest("hex");
  app.addHook("onResponse", async (req, reply) => {
    if (!["POST","PUT","PATCH","DELETE"].includes(req.method)) return;
    const id = (req.params as {contractId?:string} | undefined)?.contractId;
    try {
      await appendAuditEvent({
        actor:token(identity(req)), route:req.method+" "+(req.routeOptions.url ?? "unmatched"),
        contract:id && StrKey.isValidContract(id) ? id : null,
        request_hash:token(JSON.stringify([req.method,req.url,req.body])),
        occurred:new Date().toISOString(), result:reply.statusCode,
      });
    } catch { req.log.error({ requestId:req.id }, "audit append failed"); }
  });
  app.get("/audit/verify", async () => {
    const {rows} = await pool.query("SELECT * FROM audit_events ORDER BY id");
    const anchors = await pool.query("SELECT event_id,hash FROM audit_anchors ORDER BY day");
    return verify(rows, anchors.rows);
  });
  app.get<{Params:{hash:string}}>("/erasures/:hash", async (req,reply) => {
    const hash = req.params.hash;
    const { signer, timestamp, signature } = req.headers;
    if (!/^[a-f0-9]{64}$/.test(hash) || typeof signer !== "string" ||
        !StrKey.isValidEd25519PublicKey(signer) || typeof timestamp !== "string" ||
        !/^\d{13}$/.test(timestamp) || Math.abs(Date.now()-Number(timestamp))>60_000 ||
        typeof signature !== "string" || Buffer.from(signature,"base64").length!==64 ||
        !Keypair.fromPublicKey(signer).verify(Buffer.from("HarvestLock:receipt:"+hash+":"+timestamp),Buffer.from(signature,"base64")))
      return reply.code(403).send({error:"Invalid cooperative signature"});
    const result = await pool.query("SELECT payload,signature,signer FROM erasure_receipts WHERE member_hash=$1 AND cooperative=$2",[hash,signer]);
    return result.rows[0] ?? reply.code(404).send({error:"Receipt unavailable"});
  });
}
