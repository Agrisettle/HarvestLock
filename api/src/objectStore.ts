import { createHash, createHmac } from "node:crypto";
import { pool } from "./db/pool.js";

/**
 * Content-addressed object storage for evidence and lot photos (#535).
 *
 * Keys are SHA-256 hex digests. When S3-compatible credentials are configured
 * the bytes live in that bucket; otherwise the existing append-only
 * `evidence_files` Postgres table is used as a local fallback so tests and
 * development work without an external service.
 */
export interface ObjectStore {
  put(key: string, bytes: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  /** True when bytes are written here rather than into Postgres. */
  readonly external: boolean;
}

export class MemoryObjectStore implements ObjectStore {
  readonly external = false;
  readonly objects = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer): Promise<void> {
    this.objects.set(key, Buffer.from(bytes));
  }
  async get(key: string): Promise<Buffer | null> {
    const bytes = this.objects.get(key);
    return bytes ? Buffer.from(bytes) : null;
  }
}

export class PostgresObjectStore implements ObjectStore {
  readonly external = false;
  async put(key: string, bytes: Buffer): Promise<void> {
    await pool.query(
      `INSERT INTO evidence_files (sha256, content, size_bytes) VALUES ($1, $2, $3)
       ON CONFLICT (sha256) DO NOTHING`,
      [key, bytes, bytes.length],
    );
  }
  async get(key: string): Promise<Buffer | null> {
    const { rows } = await pool.query<{ content: Buffer }>(
      `SELECT content FROM evidence_files WHERE sha256 = $1`,
      [key],
    );
    return rows[0]?.content ?? null;
  }
}

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string, data: string) => createHmac("sha256", key).update(data, "utf8").digest("hex");

/** Minimal SigV4 S3 client using fetch; works with MinIO, R2 and S3. */
export class S3ObjectStore implements ObjectStore {
  readonly external = true;
  constructor(
    private readonly config: {
      endpoint: string;
      bucket: string;
      region: string;
      accessKeyId: string;
      secretAccessKey: string;
      prefix?: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  private objectUrl(key: string): URL {
    const endpoint = this.config.endpoint.replace(/\/+$/, "");
    const prefix = (this.config.prefix ?? "evidence").replace(/^\/+|\/+$/g, "");
    const path = [this.config.bucket, prefix, key].filter(Boolean).map(encodeURIComponent).join("/");
    return new URL(`${endpoint}/${path}`);
  }

  private signedHeaders(method: "GET" | "PUT", url: URL, body: Buffer): Record<string, string> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const date = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);
    const host = url.host;
    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const canonicalRequest = [method, url.pathname, url.search.slice(1), canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${date}/${this.config.region}/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
    const signingKey = createHmac("sha256", `AWS4${this.config.secretAccessKey}`)
      .update(date)
      .digest();
    const kRegion = createHmac("sha256", signingKey).update(this.config.region).digest();
    const kService = createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = createHmac("sha256", kService).update("aws4_request").digest();
    const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
    return {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  async put(key: string, bytes: Buffer, contentType = "application/octet-stream"): Promise<void> {
    const url = this.objectUrl(key);
    const headers = this.signedHeaders("PUT", url, bytes);
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const res = await fetchImpl(url, {
      method: "PUT",
      headers: { ...headers, "content-type": contentType, "content-length": String(bytes.length) },
      body: bytes,
    });
    if (!res.ok) throw new Error(`object storage PUT failed (${res.status})`);
  }

  async get(key: string): Promise<Buffer | null> {
    const url = this.objectUrl(key);
    const headers = this.signedHeaders("GET", url, Buffer.alloc(0));
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const res = await fetchImpl(url, { method: "GET", headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`object storage GET failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
}

export function createObjectStore(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): ObjectStore {
  const endpoint = env.EVIDENCE_S3_ENDPOINT;
  const bucket = env.EVIDENCE_S3_BUCKET;
  const accessKeyId = env.EVIDENCE_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.EVIDENCE_S3_SECRET_ACCESS_KEY;
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    return new S3ObjectStore({
      endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      region: env.EVIDENCE_S3_REGION ?? "us-east-1",
      prefix: env.EVIDENCE_S3_PREFIX ?? "evidence",
      fetchImpl,
    });
  }
  return new PostgresObjectStore();
}

/** HMAC token for an expiring download URL. */
export function signDownloadToken(secret: string, contractId: string, evidenceId: string, expiresAtSecs: number): string {
  return hmac(secret, `${contractId}:${evidenceId}:${expiresAtSecs}`);
}

export function verifyDownloadToken(
  secret: string,
  contractId: string,
  evidenceId: string,
  expiresAtSecs: number,
  signature: string,
): boolean {
  const expected = signDownloadToken(secret, contractId, evidenceId, expiresAtSecs);
  return expected.length === signature.length && expected === signature;
}
