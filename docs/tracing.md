# Tracing (issue #587)

When a submit is slow, nobody could tell whether it was simulation, RPC,
the database or retries. The API now emits OpenTelemetry traces covering
all four.

## What a trace contains

A request is one trace. Under Fastify's `request` span (with its hook and
handler spans, from `@fastify/otel`):

| Span | From | Notes |
|---|---|---|
| `stellar.simulate` | `buildInvokeTransaction`, chain reads (`client.ts`), multi-party builds | `stellar.contract`, `stellar.method`; `stellar.read` / `stellar.multi_party` |
| `stellar.submit` | `submitSignedTransaction` | `stellar.tx.hash`, `stellar.tx.status` (SUCCESS, PENDING) |
| ↳ `stellar.poll` | the confirmation wait | `stellar.poll.attempts` |
| `stellar.rpc <method>` | every Soroban RPC call through the provider pool | `rpc.method`, `server.address` (the provider that answered) |
| ↳ `POST` | the HTTP call itself (undici, or http for the SDK's axios client) | |
| `pg.query:…`, `pg-pool.connect` | every database call | statement text with placeholders, never parameter values |

Events on these spans:

- `retry`: each `withRetry` attempt, with `retry.attempt`, `retry.delay_ms`
  and `error.message`.
- `rpc.provider_failed`: a failover, naming the provider that failed and
  why.
- `exception`: anything thrown inside a span. The span is then marked as
  an error.

Only an RPC provider's host is recorded, never its path or query, since
those can hold an API key.

## Trace ids in logs and errors

While tracing is on:

- every log line carries `trace_id` and `span_id`;
- every response has an `x-trace-id` header;
- error bodies gain `traceId` next to `statusCode`, `error` and `message`.

So a user's screenshot of an error leads straight to its trace. With
tracing off, nothing changes.

## Turning it on

Tracing starts in `src/instrument.ts`, loaded before the app with
`node --import` (`npm start` does this; `npm run dev` uses
`tsx --import`). It does nothing unless an exporter is configured:

- `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`):
  OTLP over HTTP/protobuf to a collector, Jaeger, Tempo, Honeycomb and so
  on;
- `OTEL_TRACES_EXPORTER=console`: spans printed to stdout;
- `OTEL_SDK_DISABLED=true` turns it off regardless.

Every standard `OTEL_*` variable applies, for example:

- `OTEL_SERVICE_NAME` (default `harvestlock-api`);
- `OTEL_TRACES_SAMPLER=parentbased_traceidratio` with
  `OTEL_TRACES_SAMPLER_ARG=0.1`;
- `OTEL_EXPORTER_OTLP_HEADERS` for a hosted backend's API key.

`/health` isn't traced, so uptime probes don't flood the backend.

## Seeing a submit in a local Jaeger

1. Start Jaeger with its OTLP receiver:

   ```sh
   docker run --rm -p 16686:16686 -p 4318:4318 jaegertracing/jaeger:latest
   ```

2. Start the API pointed at it:

   ```sh
   cd api
   npm run build
   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm start
   ```

3. Do a submit: any app action that signs and submits, or
   `POST /transactions/submit` with a signed XDR from the Postman
   collection.
4. Open http://localhost:16686, pick the service `harvestlock-api` and the
   operation `POST /transactions/submit`. The trace shows `stellar.submit`,
   with the `sendTransaction` RPC and the `stellar.poll` span under it,
   one `getTransaction` per poll. Next to them are the database writes
   for the cache refresh and the pending-submission record. `x-trace-id`
   on the response is the id to search for.

Without Docker, `OTEL_TRACES_EXPORTER=console npm start` prints the same
spans to the terminal.

## Notes

- The API process has no SIGTERM handler, and adding one only for
  tracing would cancel Node's default exit. So when it's killed it drops
  up to one batch (about five seconds) of spans. Processes that exit on
  their own flush first.
- Tests set up the same SDK with an in-memory exporter
  (`test/telemetry.test.ts`), so span structure is checked without a
  backend.
