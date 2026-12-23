import "dotenv/config";
import { pool } from "./db/pool.js";
import { server } from "./stellar/rpc.js";
import { getCommitment } from "./stellar/client.js";
import {
  getEventIndexerHealth,
  rpcEventSource,
  runIndexerRound,
  startEventIndexer,
} from "./eventIndexer.js";
import { replayCommitments, verifyCommitmentsAgainstLive } from "./eventProjection.js";

// Contract event indexer / projection CLI (#539, #540).
//   sync   - ingest one round for every followed contract
//   follow - poll continuously (default)
//   replay - rebuild the commitments cache from contract_events
//   verify - compare the event-sourced projection with live chain reads
//   status - print the current lag behind the latest ledger
const command = process.argv[2] ?? "follow";
const log = (line: string) => console.log(`[indexer] ${line}`);
const source = rpcEventSource(server);

try {
  if (command === "sync") {
    const result = await runIndexerRound(source, { log });
    console.log(JSON.stringify(result, null, 2));
    if (result.failures.length > 0) process.exitCode = 1;
  } else if (command === "follow") {
    const intervalMs = Number(process.env.EVENT_INGEST_INTERVAL_MS ?? 15_000);
    log(`following contracts every ${intervalMs} ms`);
    const handle = startEventIndexer(source, { intervalMs, log });
    const stop = () => {
      handle.stop();
      void pool.end().finally(() => process.exit(0));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } else if (command === "replay") {
    const contractArgIndex = process.argv.indexOf("--contract");
    const contractId = contractArgIndex >= 0 ? process.argv[contractArgIndex + 1] : undefined;
    const result = await replayCommitments({ contractId });
    console.log(JSON.stringify(result, null, 2));
    if (result.skipped.length > 0) {
      console.error(`[indexer] skipped contracts without initialize terms: ${result.skipped.join(", ")}`);
    }
  } else if (command === "verify") {
    const mismatches = await verifyCommitmentsAgainstLive(getCommitment);
    console.log(JSON.stringify({ checked: "commitments", mismatches }, null, 2));
    if (mismatches.length > 0) process.exitCode = 1;
  } else if (command === "status") {
    console.log(JSON.stringify(await getEventIndexerHealth(), null, 2));
  } else {
    throw new Error("usage: indexer <sync|follow|replay|verify|status>");
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  if (command !== "follow") await pool.end();
}
