import "dotenv/config";
import { listAddressesWithEvents, listStandingEvents, recomputeStanding, getStanding } from "../src/db/reputation.js";
import { computeStanding, RULES_V1 } from "../src/reputation/engine.js";
import { pool } from "../src/db/pool.js";

/**
 * Reputation v2 (#568): recomputes every address's score from
 * `standing_events` and reports what changed. Always safe to run — the
 * engine is a pure function of recorded events (src/reputation/engine.ts),
 * so recomputing never loses information, only refreshes the cached
 * columns on `party_standing`.
 *
 * `--apply` actually writes; without it (the default) this is a dry-run
 * diff report — the acceptance criterion this exists for ("a diff report
 * when rules change") is exactly this script run before and after a rules
 * version bump, read side by side.
 */
async function main() {
  const apply = process.argv.includes("--apply");

  const addresses = await listAddressesWithEvents();
  let changed = 0;

  for (const address of addresses) {
    const before = await getStanding(address);
    const events = await listStandingEvents(address);
    const computedInputs = events.map((e) => ({
      id: e.id,
      contractId: e.contract_id,
      eventType: e.event_type,
      occurredAt: e.created_at,
      appealGranted: e.appeal_granted,
    }));
    const dryRun = computeStanding(address, computedInputs, RULES_V1);
    const after = apply ? await recomputeStanding(address) : dryRun;

    const beforeScore = before?.score ?? null;
    if (beforeScore !== after.score || (before?.barred ?? false) !== after.barred) {
      changed += 1;
      console.log(
        `${address}: score ${beforeScore ?? "none"} -> ${after.score} (rules ${after.rulesVersion}), barred ${before?.barred ?? false} -> ${after.barred}`,
      );
    }
  }

  console.log(`${addresses.length} address(es) with events, ${changed} changed${apply ? "" : " (dry run — pass --apply to write)"}`);
  await pool.end();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
