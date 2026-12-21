# Runbook: Backfill commitment event history (#543)

Use this after the event log migration is deployed, or whenever a commitment
was created before the event log existed and has no usable history. The
command combines whatever RPC events are still available with one synthesised
`snapshot` event that records the commitment's state at backfill time.

## Before you start

1. Apply database migrations (`npm run migrate` in `api/`). This includes
   `026_events_webhooks_deadlines.sql` and
   `027_webhook_delivery_dedupe.sql`.
2. Set `DATABASE_URL` for Postgres and the Stellar RPC settings used by the
   API (`STELLAR_RPC_URL`, `STELLAR_NETWORK`, etc.) in `api/.env` or the
   environment.
3. Optionally run a dry run first. A dry run reads RPC and chain state and
   prints what would be written, without writing anything.

## Command

Run from `api/`:

```bash
# One or more contracts
npm run backfill -- --contract C... [--contract C...] [--dry-run]

# Every commitment in the cache (commitments table)
npm run backfill -- --all [--dry-run]
```

`--contract` accepts a comma-separated list or can be repeated. `--all`
cannot be combined with `--contract`. `--resume` is accepted as an alias for
a normal rerun because resume is built in.

## What it does

- Fetches the contract's RPC events through `getEvents`, page by page, and
  inserts the decodable ones into `commitment_events`.
- Reads the live commitment view and inserts one `snapshot` event with
  `event_type = 'snapshot'` and `source = 'snapshot'`. The snapshot payload
  contains the state and a note explaining that earlier history may fall
  outside RPC retention.
- Prints one progress line per contract and a final summary:
  `rpc events +N (M already present), snapshots inserted K`.
- Continues after a per-contract failure and exits with status `1` when any
  contract failed.

## Resume and idempotency

The command is safe to run again after a crash, timeout, or partial run:

- RPC events are unique by `(contract_id, rpc_event_id)`. Re-indexing the
  same RPC event does nothing.
- A contract can have at most one `snapshot` event, enforced by a partial
  unique index. A rerun keeps the first snapshot and reports it as already
  present.
- Progress is derived from what is already in the event log, so there is no
  checkpoint file to lose. Start the same command again to continue where
  the previous run stopped.
- The snapshot marks the boundary between retained RPC history and the state
  captured at backfill time; after the snapshot, new live events continue
  from the current sequence.

## Scheduling and verification

- For newly created commitments, the worker's `events.index` job runs every
  5 minutes and the `deadlines.sweep` job runs every 5 minutes. The backfill
  is still needed for commitments created before the indexer shipped.
- Verify a contract:

```sql
SELECT id, event_type, source, ledger_sequence, status_to, occurred_at
  FROM commitment_events
 WHERE contract_id = 'C...'
 ORDER BY id;
```

- The dry-run summary and the real run summary should match the number of
  RPC events inserted and whether a snapshot is needed.
- If a contract fails because RPC is unavailable or the live view cannot be
  read, fix the RPC/network setting and run the same command again. The
  rerun only fills in missing rows.
