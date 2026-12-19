import { Keypair, Horizon, Operation, Networks, TransactionBuilder, BASE_FEE } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";

export function cutoff(now: Date, days: number) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 36500) throw new Error("Invalid retention days");
  return new Date(now.getTime()-days*86400000);
}
export async function erase(signer:Keypair, now = new Date()) {
  const deadline = cutoff(now, Number(process.env.MEMBER_CONTACT_DAYS ?? 90));
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows } = await db.query(
      `UPDATE allocation_members m SET phone_number=NULL,payout_phone=NULL,salt=NULL,erased_at=$1
       FROM commitments c WHERE c.contract_id=m.contract_id AND c.status='Settled'
       AND c.updated_at <= $2 AND m.created_at <= $2 AND m.erased_at IS NULL
       RETURNING m.member_hash, c.cooperative_address`, [now,deadline]);
    for (const row of rows) {
      const payload = JSON.stringify({memberHash:row.member_hash, erasedAt:now.toISOString(), classes:["phone_number","salt"]});
      await db.query("INSERT INTO erasure_receipts(member_hash,cooperative,payload,signature,signer) VALUES($1,$2,$3,$4,$5)",
        [row.member_hash,row.cooperative_address,payload,Buffer.from(signer.sign(Buffer.from(payload))).toString("base64"),signer.publicKey()]);
    }
    await db.query("DELETE FROM rate_windows WHERE expires <= now()");
    await db.query("COMMIT");
    return rows.length;
  } catch (e) { await db.query("ROLLBACK"); throw e; }
  finally { db.release(); }
}
export async function anchor(signer: Keypair) {
  const day = new Date().toISOString().slice(0,10);
  const {rows:[head]} = await pool.query("SELECT id,hash FROM audit_events WHERE NOT EXISTS (SELECT 1 FROM audit_anchors WHERE day=$1) ORDER BY id DESC LIMIT 1",[day]);
  if (!head) return;
  const server = new Horizon.Server("https://horizon-testnet.stellar.org");
  const source = await server.loadAccount(signer.publicKey());
  const tx = new TransactionBuilder(source,{fee:BASE_FEE,networkPassphrase:Networks.TESTNET})
    .addOperation(Operation.manageData({name:"harvestlock.audit",value:Buffer.from(head.hash,"hex")}))
    .setTimeout(60).build();
  tx.sign(signer);
  const result = await server.submitTransaction(tx);
  await pool.query("INSERT INTO audit_anchors(day,event_id,hash,tx_hash) VALUES($1,$2,$3,$4)",[day,head.id,head.hash,result.hash]);
}
