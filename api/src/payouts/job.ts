import "dotenv/config";
import { pool } from "../db/pool.js";
import { smsProviderFromEnv } from "../sms/provider.js";
import { runPayouts } from "./payouts.js";
import { reconcileCommitment } from "./reconcile.js";
import { adapterFor, sdpModeFromEnv } from "./sdp.js";

// `payouts run` every few minutes, `payouts reconcile` once a day.
const command = process.argv[2];
try {
  const adapter = adapterFor(sdpModeFromEnv());
  if (!adapter) console.log("SDP_MODE=off, nothing to do");
  else if (command === "run") await runPayouts({ adapter, sms: smsProviderFromEnv() });
  else if (command === "reconcile") {
    const { rows } = await pool.query<{ contract_id: string }>("SELECT DISTINCT contract_id FROM allocation_members");
    for (const { contract_id } of rows) {
      try {
        const report = await reconcileCommitment(contract_id, adapter);
        if (report.mismatches.length === 0) continue;
        console.error(`ALERT reconciliation ${contract_id}: ${JSON.stringify(report.mismatches)}`);
      } catch (err) {
        console.error(`ALERT reconciliation ${contract_id} did not run: ${(err as Error).message}`);
      }
      process.exitCode = 1;
    }
  } else throw new Error("usage: payouts <run|reconcile>");
} finally {
  await pool.end();
}
