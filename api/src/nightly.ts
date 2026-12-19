import "dotenv/config";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { erase, anchor } from "./maintenance.js";
try {
  const count = await erase(Keypair.fromSecret(process.env.RECEIPT_SECRET ?? ""));
  console.log("Erased member records", count);
  await anchor(Keypair.fromSecret(process.env.ANCHOR_TESTNET_SECRET ?? ""));
} finally { await pool.end(); }
