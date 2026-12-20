import { SpanStatusCode, isSpanContextValid, trace, type Attributes, type Span } from "@opentelemetry/api";

/**
 * Tracing helpers (issue #587). Everything here is a no-op until the SDK is
 * started by src/instrument.ts: without it, @opentelemetry/api hands out
 * non-recording spans, so these calls cost next to nothing and the API
 * behaves exactly as before. docs/tracing.md has the setup.
 */

export const tracer = trace.getTracer("harvestlock-api");

/**
 * Runs `fn` inside a child span of whatever is active (the request, a
 * job…). A throw is recorded on the span and marks it as an error before
 * being rethrown unchanged.
 */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Adds an event to the active span, if there is a recording one. */
export function spanEvent(name: string, attributes?: Attributes): void {
  trace.getActiveSpan()?.addEvent(name, attributes);
}

/** The active trace and span ids, for logs and error responses. Null when tracing is off. */
export function currentTraceIds(): { traceId: string; spanId: string } | null {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !isSpanContextValid(ctx)) return null;
  return { traceId: ctx.traceId, spanId: ctx.spanId };
}

/** Only the host of an RPC URL goes on spans: a provider URL can embed an API key in its path or query. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

/**
 * Tracing is on when an exporter is configured: an OTLP endpoint, or
 * OTEL_TRACES_EXPORTER=console. OTEL_SDK_DISABLED=true turns it off
 * regardless, as the spec says.
 */
export function tracingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OTEL_SDK_DISABLED === "true" || env.OTEL_TRACES_EXPORTER === "none") return false;
  return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_TRACES_EXPORTER === "console");
}
