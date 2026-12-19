import { createHash } from "node:crypto";

/**
 * Typed SDP HTTP client (#517). It covers the exact calls the SDP spike
 * exercised (docs/sdp-spike.md): log in, create a disbursement, upload a CSV
 * of receivers, start it, read its receivers and read/cancel a disbursement.
 * There is no generic escape hatch on purpose: every funds-moving call stays
 * visible in this file.
 */

export interface SdpClientOptions {
  baseUrl: string;
  tenantName: string;
  /** An SDP API key, sent as a bearer token. Takes precedence over login. */
  apiKey?: string;
  /** Backend operator credentials, used only when no apiKey is set. */
  email?: string;
  password?: string;
  /** Optional IDs needed by SDP to create a disbursement. */
  assetId?: string;
  walletId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface SdpDisbursement {
  id: string;
  name: string;
  status: string;
}

export interface SdpPayment {
  id: string;
  amount: string;
  status: string;
  stellar_transaction_id?: string | null;
}

export interface SdpReceiver {
  id: string;
  phone_number?: string;
  email?: string;
  payment?: SdpPayment | null;
  payments?: SdpPayment[];
  status?: string;
}

export class SdpError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly retryable: boolean;
  readonly body: unknown;

  constructor(message: string, opts: { status?: number | null; code?: string; retryable?: boolean; body?: unknown } = {}) {
    super(message);
    this.name = "SdpError";
    this.status = opts.status ?? null;
    this.code = opts.code ?? "SDP_ERROR";
    this.retryable = opts.retryable ?? false;
    this.body = opts.body;
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Derives the stable idempotency key required by #517. */
export function payoutIdempotencyKey(
  contractId: string,
  memberHash: string,
  tranche: string,
  attempt = 0,
): string {
  const digest = createHash("sha256")
    .update(`${contractId}:${memberHash}:${tranche}:${attempt}`)
    .digest("hex")
    .slice(0, 40);
  return `hl-${digest}`;
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractError(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const b = body as { error?: unknown; message?: unknown; extras?: { message?: unknown } };
    if (typeof b.message === "string" && b.message) return b.message;
    if (typeof b.extras?.message === "string" && b.extras.message) return b.extras.message;
    if (typeof b.error === "string" && b.error) return b.error;
  }
  return fallback;
}

export class SdpClient {
  private readonly baseUrl: string;
  private readonly tenantName: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private token: string | null;
  private loginPromise: Promise<string> | null = null;

  constructor(private readonly opts: SdpClientOptions) {
    if (!opts.baseUrl) throw new SdpError("SDP_BASE_URL is required", { code: "CONFIG" });
    if (!opts.tenantName) throw new SdpError("SDP_TENANT_NAME is required", { code: "CONFIG" });
    if (!opts.apiKey && (!opts.email || !opts.password)) {
      throw new SdpError("SDP needs SDP_API_KEY or SDP_OPERATOR_EMAIL and SDP_OPERATOR_PASSWORD", { code: "CONFIG" });
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.tenantName = opts.tenantName;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.retryBaseDelayMs = opts.retryBaseDelayMs ?? 250;
    this.sleep = opts.sleep ?? sleepDefault;
    this.token = opts.apiKey ?? null;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "SDP-Tenant-Name": this.tenantName,
      ...extra,
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  /** Logs in with the operator credentials. Concurrent callers share one login. */
  async login(): Promise<string> {
    if (this.opts.apiKey) return this.opts.apiKey;
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      const body = await this.request<{ token?: string }>("POST", "/login", {
        json: { email: this.opts.email, password: this.opts.password },
        auth: false,
      });
      if (!body?.token) throw new SdpError("SDP login response has no token", { code: "BAD_RESPONSE" });
      this.token = body.token;
      return body.token;
    })();
    try {
      return await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { json?: unknown; form?: FormData; headers?: Record<string, string>; auth?: boolean; idempotencyKey?: string } = {},
  ): Promise<T> {
    if (opts.auth !== false && !this.token) await this.login();

    let attempt = 0;
    let relogged = false;
    while (true) {
      attempt += 1;
      const headers = this.headers({
        ...(opts.json !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
        ...(opts.headers ?? {}),
        ...(opts.auth === false ? {} : {}),
      });
      if (opts.auth === false) delete headers.Authorization;

      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.form,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (attempt < this.maxAttempts) {
          await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        throw new SdpError(`SDP request ${method} ${path} failed: ${message}`, {
          code: "NETWORK",
          retryable: true,
        });
      }

      if (res.status === 401 && opts.auth !== false && !this.opts.apiKey && !relogged) {
        relogged = true;
        this.token = null;
        await this.login();
        attempt -= 1;
        continue;
      }

      let body: unknown = null;
      const text = await res.text().catch(() => "");
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }

      if (res.ok) return body as T;

      const retryable = RETRYABLE_STATUS.has(res.status);
      if (retryable && attempt < this.maxAttempts) {
        await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));
        continue;
      }
      throw new SdpError(extractError(body, `SDP ${method} ${path} returned HTTP ${res.status}`), {
        status: res.status,
        code: `HTTP_${res.status}`,
        retryable,
        body,
      });
    }
  }

  async createDisbursement(input: {
    name: string;
    idempotencyKey?: string;
    assetId?: string;
    walletId?: string;
    registrationContactType?: "PHONE_NUMBER" | "EMAIL";
    verificationField?: string;
    receiverRegistrationMessageTemplate?: string;
  }): Promise<SdpDisbursement> {
    const payload: Record<string, string> = { name: input.name };
    const assetId = input.assetId ?? this.opts.assetId;
    const walletId = input.walletId ?? this.opts.walletId;
    if (assetId) payload.asset_id = assetId;
    if (walletId) payload.wallet_id = walletId;
    if (input.registrationContactType) payload.registration_contact_type = input.registrationContactType;
    if (input.verificationField) payload.verification_field = input.verificationField;
    if (input.receiverRegistrationMessageTemplate) {
      payload.receiver_registration_message_template = input.receiverRegistrationMessageTemplate;
    }
    return this.request<SdpDisbursement>("POST", "/disbursements", {
      json: payload,
      idempotencyKey: input.idempotencyKey,
    });
  }

  async listDisbursements(opts: { page?: number; pageLimit?: number; name?: string } = {}): Promise<SdpDisbursement[]> {
    const q = new URLSearchParams();
    q.set("page", String(opts.page ?? 1));
    q.set("page_limit", String(opts.pageLimit ?? 100));
    if (opts.name) q.set("name", opts.name);
    const body = await this.request<unknown>("GET", `/disbursements?${q.toString()}`);
    if (Array.isArray(body)) return body as SdpDisbursement[];
    const data = (body as { data?: unknown })?.data;
    return Array.isArray(data) ? (data as SdpDisbursement[]) : [];
  }

  /** Finds a disbursement by its unique name, if one already exists. */
  async findDisbursementByName(name: string): Promise<SdpDisbursement | null> {
    const rows = await this.listDisbursements({ name, pageLimit: 100 });
    return rows.find((d) => d.name === name) ?? null;
  }

  async uploadInstructions(disbursementId: string, csv: string): Promise<void> {
    const form = new FormData();
    form.append("file", new Blob([csv], { type: "text/csv" }), "instructions.csv");
    await this.request<unknown>("POST", `/disbursements/${encodeURIComponent(disbursementId)}/instructions`, {
      form,
    });
  }

  async startDisbursement(disbursementId: string): Promise<void> {
    await this.request<unknown>("PATCH", `/disbursements/${encodeURIComponent(disbursementId)}/status`, {
      json: { status: "STARTED" },
    });
  }

  async cancelDisbursement(disbursementId: string): Promise<void> {
    await this.request<unknown>("PATCH", `/disbursements/${encodeURIComponent(disbursementId)}/status`, {
      json: { status: "CANCELED" },
    });
  }

  async getDisbursement(disbursementId: string): Promise<SdpDisbursement> {
    return this.request<SdpDisbursement>("GET", `/disbursements/${encodeURIComponent(disbursementId)}`);
  }

  async listReceivers(disbursementId: string): Promise<SdpReceiver[]> {
    const q = new URLSearchParams({ page: "1", page_limit: "100" });
    const body = await this.request<unknown>(
      "GET",
      `/disbursements/${encodeURIComponent(disbursementId)}/receivers?${q.toString()}`,
    );
    if (Array.isArray(body)) return body as SdpReceiver[];
    const data = (body as { data?: unknown })?.data;
    return Array.isArray(data) ? (data as SdpReceiver[]) : [];
  }
}

export function sdpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SdpClientOptions {
  const baseUrl = env.SDP_BASE_URL?.trim();
  const tenantName = env.SDP_TENANT_NAME?.trim();
  if (!baseUrl || !tenantName) {
    throw new SdpError("SDP needs SDP_BASE_URL and SDP_TENANT_NAME", { code: "CONFIG" });
  }
  const apiKey = env.SDP_API_KEY?.trim() || undefined;
  const email = env.SDP_OPERATOR_EMAIL?.trim() || undefined;
  const password = env.SDP_OPERATOR_PASSWORD?.trim() || undefined;
  if (!apiKey && (!email || !password)) {
    throw new SdpError("SDP needs SDP_API_KEY or SDP_OPERATOR_EMAIL and SDP_OPERATOR_PASSWORD", {
      code: "CONFIG",
    });
  }
  return {
    baseUrl,
    tenantName,
    apiKey,
    email,
    password,
    assetId: env.SDP_ASSET_ID?.trim() || undefined,
    walletId: env.SDP_WALLET_ID?.trim() || undefined,
  };
}
