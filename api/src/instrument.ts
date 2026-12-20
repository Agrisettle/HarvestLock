/**
 * Starts OpenTelemetry tracing (issue #587). Load it before the app, so
 * http, undici (fetch), pg and Fastify are instrumented from their first
 * import: `node --import ./dist/instrument.js dist/index.js` (what
 * `npm start` and `npm run worker:prod` do), or `tsx --import ./src/instrument.ts`
 * in development. Does nothing unless an exporter is configured (see
 * tracingEnabled in src/telemetry.ts), so it is safe to always load.
 *
 * Exporter settings are the standard OTEL_* variables, e.g.
 * OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 for a local Jaeger.
 * docs/tracing.md has the details.
 */
import "dotenv/config";
import { register } from "node:module";
import { tracingEnabled } from "./telemetry.js";

if (tracingEnabled()) {
  // ESM modules are only patchable through this loader hook.
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

  const [{ NodeSDK }, { OTLPTraceExporter }, { ConsoleSpanExporter }, { HttpInstrumentation }, { UndiciInstrumentation }, { PgInstrumentation }, { FastifyOtelInstrumentation }] =
    await Promise.all([
      import("@opentelemetry/sdk-node"),
      import("@opentelemetry/exporter-trace-otlp-proto"),
      import("@opentelemetry/sdk-trace"),
      import("@opentelemetry/instrumentation-http"),
      import("@opentelemetry/instrumentation-undici"),
      import("@opentelemetry/instrumentation-pg"),
      import("@fastify/otel"),
    ]);

  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? "harvestlock-api",
    traceExporter: process.env.OTEL_TRACES_EXPORTER === "console" ? new ConsoleSpanExporter() : new OTLPTraceExporter(),
    instrumentations: [
      // Fastify's own spans cover inbound requests; the http instrumentation
      // is for outbound calls (the Stellar SDK's axios client).
      new HttpInstrumentation({ disableIncomingRequestInstrumentation: true }),
      new UndiciInstrumentation(),
      // Statement text, not parameters: parameters can be phone numbers.
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new FastifyOtelInstrumentation({ registerOnInitialization: true, ignorePaths: (r) => r.url === "/health" }),
    ],
  });
  sdk.start();

  // Flush buffered spans when the process winds down on its own (the worker
  // after a graceful stop). No SIGTERM listener here: adding one would
  // cancel Node's default exit and keep the API running after a deploy
  // asks it to stop. The cost is that the API drops up to one batch
  // (about five seconds) of spans when it is killed.
  process.once("beforeExit", () => {
    sdk.shutdown().catch((err: unknown) => console.error("tracing shutdown failed", err));
  });
}
