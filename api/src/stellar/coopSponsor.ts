import { createHash, randomBytes, randomUUID } from "node:crypto";
import { generateRegistrationOptions, verifyRegistrationResponse, type RegistrationResponseJSON } from "@simplewebauthn/server";
import { convertCOSEtoPKCS } from "@simplewebauthn/server/helpers";
import { Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { pool } from "../db/pool.js";
import { networkPassphrase, server } from "./rpc.js";

const val = xdr.ScVal;
const vec = (items: xdr.ScVal[]) => val.scvVec(items);
function fields(values: Record<string,xdr.ScVal>) {
  return val.scvMap(Object.keys(values).sort().map(k =>
    new xdr.ScMapEntry({key:val.scvSymbol(k),val:values[k]!})));
}
function signer(kind:string, bytes:Buffer) {
  return fields({expires_at_ledger:val.scvVoid(),key:vec([val.scvSymbol(kind),val.scvBytes(bytes)])});
}

// HarvestLock-Contracts/contracts/coop-account: Config and Policy in constructor order.
export function accountArgs(key:Buffer, rp:string, guardians:string[]) {
  if (key.length!==65 || key[0]!==4) throw new Error("Expected uncompressed P-256 key");
  if (guardians.length!==3 || new Set(guardians).size!==3 ||
      guardians.some(g=>!StrKey.isValidEd25519PublicKey(g))) throw new Error("Three distinct recovery accounts required");
  return [
    fields({
      lead:signer("Secp256r1",key),
      recovery:vec(guardians.map(g=>signer("Ed25519",Buffer.from(StrKey.decodeEd25519PublicKey(g))))),
      recovery_threshold:val.scvU32(2), co_signer:val.scvU32(0),
      recovery_delay_secs:val.scvU64(xdr.Uint64.fromString("172800")),
      rp_id_hash:val.scvBytes(createHash("sha256").update(rp).digest()),
    }),
    fields({lead_functions:vec([val.scvSymbol("confirm_delivery")]),
      daily_limits:val.scvMap([]), destinations:vec([])}),
  ];
}

async function send(source:Keypair, op:xdr.Operation) {
  const account = await server.getAccount(source.publicKey());
  const tx = new TransactionBuilder(account,{networkPassphrase,fee:BASE_FEE})
    .addOperation(op).setTimeout(45).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("Sponsor simulation failed");
  const ready = rpc.assembleTransaction(tx,sim).build();
  ready.sign(source);
  const submission = await server.sendTransaction(ready);
  if (!["PENDING","DUPLICATE"].includes(submission.status)) throw new Error("Sponsor submission rejected");
  for (let i=0;i<30;i++) {
    const result = await server.getTransaction(submission.hash);
    if (result.status===rpc.Api.GetTransactionStatus.SUCCESS) return {hash:submission.hash,value:result.returnValue};
    if (result.status===rpc.Api.GetTransactionStatus.FAILED) throw new Error("Sponsor transaction failed");
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  throw new Error("Sponsor confirmation timeout");
}

export function registerSponsor(app:FastifyInstance) {
  const origin = process.env.COOP_PASSKEY_ORIGIN;
  if (!origin) return;
  const rp = new URL(origin).hostname;
  const wasm = process.env.COOP_ACCOUNT_WASM_HASH ?? "";
  const guardians = (process.env.COOP_RECOVERY_KEYS ?? "").split(",").map(s=>s.trim());
  const cap = Number(process.env.COOP_DAILY_LIMIT ?? 5);
  if (networkPassphrase!==Networks.TESTNET || new URL(origin).origin!==origin ||
      (!origin.startsWith("https://") && rp!=="localhost") ||
      !/^[a-fA-F0-9]{64}$/.test(wasm) || !Number.isSafeInteger(cap) || cap<1 || cap>100)
    throw new Error("Invalid testnet sponsor configuration");
  const sponsor = Keypair.fromSecret(process.env.COOP_SPONSOR_SECRET ?? "");
  if (guardians.includes(sponsor.publicKey())) throw new Error("Sponsor cannot be a guardian");
  const config = {rateLimit:{max:5,timeWindow:600000}};
  app.post("/register/options",{config},async (req,reply)=>{
    if(req.headers.origin!==origin) return reply.code(403).send();
    const options = await generateRegistrationOptions({
      rpName:"HarvestLock Testnet",rpID:rp,userName:randomUUID(),supportedAlgorithmIDs:[-7],
      authenticatorSelection:{residentKey:"required",userVerification:"required",authenticatorAttachment:"platform"},
    });
    const challengeId = randomUUID();
    await pool.query("DELETE FROM coop_challenges WHERE expires < now()");
    await pool.query("INSERT INTO coop_challenges(id,challenge) VALUES($1,$2)",[challengeId,options.challenge]);
    return {challengeId,options};
  });
  app.post<{Body:{challengeId:string;credential:RegistrationResponseJSON;network:string}}>("/register/deploy",{config},async(req,reply)=>{
    if(req.headers.origin!==origin || req.body?.network!=="testnet") return reply.code(403).send();
    const {challengeId,credential} = req.body;
    if(typeof challengeId!=="string" || !credential) return reply.code(400).send();
    const {rows:[row]} = await pool.query("DELETE FROM coop_challenges WHERE id=$1 AND expires>now() RETURNING challenge",[challengeId]);
    if (!row) return reply.code(400).send();
    const checked = await verifyRegistrationResponse({response:credential,expectedChallenge:row.challenge,
      expectedOrigin:origin,expectedRPID:rp,requireUserVerification:true,supportedAlgorithmIDs:[-7]}).catch(()=>null);
    if (!checked?.verified) return reply.code(400).send();
    const args = accountArgs(Buffer.from(convertCOSEtoPKCS(checked.registrationInfo.credential.publicKey)),rp,guardians);
    const budget = await pool.query(
      "INSERT INTO coop_sponsorship(day,attempts) VALUES((now() AT TIME ZONE 'UTC')::date,1) ON CONFLICT(day) DO UPDATE SET attempts=coop_sponsorship.attempts+1 WHERE coop_sponsorship.attempts<$1 RETURNING attempts",[cap]);
    if (!budget.rowCount) return reply.code(429).send();
    const deployed = await send(sponsor,Operation.createCustomContract({
      address:new Address(sponsor.publicKey()),wasmHash:Buffer.from(wasm,"hex"),salt:randomBytes(32),constructorArgs:args,
    }));
    if (!deployed.value) throw new Error("No deployed address");
    const address = Address.fromScVal(deployed.value).toString();
    if (!StrKey.isValidContract(address)) throw new Error("Expected contract address");
    const native = new Contract(Asset.native().contractId(Networks.TESTNET));
    const funded = await send(sponsor,native.call("transfer",new Address(sponsor.publicKey()).toScVal(),
      new Address(address).toScVal(),nativeToScVal(1000000n,{type:"i128"})));
    return {address,network:"testnet",funded:true,transactionHash:funded.hash,deploymentHash:deployed.hash};
  });
}
