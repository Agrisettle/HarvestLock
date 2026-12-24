import { API_OPERATIONS, type OperationId } from "./generated.js";
import { withRetry } from "../../core/src/retry.js";

export * from "./generated.js";

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export type FeatureFlagName = "rungs" | "vouchers" | "sdp_payouts" | "yield";
export type FeatureFlagValues = Readonly<Record<string, boolean>>;

export function isFeatureEnabled(flags: FeatureFlagValues, key: string): boolean {
  return flags[key] === true;
}

export function buildOperationPath(pathTemplate: string, params: Record<string, string> = {}): string {
  return pathTemplate.replace(/\{([^}]+)\}/g, (_, key: string) => {
    const value = params[key];
    if (value === undefined) throw new Error(`Missing path parameter: ${key}`);
    return encodeURIComponent(value);
  });
}

export function createApiClient(opts: ApiClientOptions = {}) {
  const baseUrl = (opts.baseUrl ?? "http://localhost:3000").replace(/\/$/, "");
  const fetchFn = opts.fetchImpl ?? fetch;

  async function call<TResponse = unknown>(
    operationId: OperationId,
    init: {
      params?: Record<string, string>;
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      headers?: Record<string, string>;
      retry?: boolean;
    } = {},
  ): Promise<TResponse> {
    const op = API_OPERATIONS.find((o) => o.operationId === operationId);
    if (!op) throw new Error(`Unknown OpenAPI operationId: ${String(operationId)}`);

    let url = `${baseUrl}${buildOperationPath(op.path, init.params)}`;
    if (init.query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(init.query)) {
        if (v !== undefined) qs.set(k, String(v));
      }
      const str = qs.toString();
      if (str) url += `?${str}`;
    }

    const doFetch = () =>
      fetchFn(url, {
        method: op.method,
        headers: {
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });

    const res = op.method === "GET" || init.retry ? await withRetry(doFetch) : await doFetch();
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (json as { message?: string; error?: string }).message || (json as { error?: string }).error;
      throw new Error(msg || `Request failed (${res.status})`);
    }
    return json as TResponse;
  }

  return {
    call,
    async getFeatureFlags(organisationId?: string): Promise<FeatureFlagValues> {
      const { flags } = await call<{ flags: FeatureFlagValues }>("getFeatureFlags", {
        query: { organisationId },
      });
      return flags;
    },
  };
}
