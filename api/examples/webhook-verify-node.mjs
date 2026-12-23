// HarvestLock outbound webhook signature verification (Node.js).
//
// HarvestLock signs every delivery with:
//   HarvestLock-Signature: t=<unix-ms>,v1=<hex>
// where v1 = HMAC-SHA256(secret, `${t}.${rawBody}`) over the exact
// request bytes. Verify with a constant-time comparison and reject
// timestamps outside your tolerance (5 minutes is HarvestLock's
// guidance) — the timestamp is inside the signed bytes, so an old
// captured request cannot be re-dated.
//
// Usage:  node webhook-verify-node.mjs <secret> <signature-header> <body-file>
// Library: import { verifyWebhookSignature } from "./webhook-verify-node.mjs"

import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function verifyWebhookSignature({ secret, signatureHeader, body, toleranceMs = 300_000, nowMs = Date.now() }) {
  try {
    const parts = Object.fromEntries(
      String(signatureHeader ?? "")
        .split(",")
        .map((kv) => {
          const i = kv.indexOf("=");
          return i < 0 ? [kv.trim(), ""] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
        }),
    );
    const timestamp = Number(parts.t);
    const signature = parts.v1;
    if (!Number.isInteger(timestamp) || !/^[0-9a-f]{64}$/i.test(signature ?? "")) return false;
    if (Math.abs(nowMs - timestamp) > toleranceMs) return false;
    const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
  } catch {
    return false;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const [secret, signatureHeader, bodyFile] = process.argv.slice(2);
  if (!secret || !signatureHeader || !bodyFile) {
    console.error("usage: node webhook-verify-node.mjs <secret> <signature-header> <body-file>");
    process.exit(2);
  }
  const body = readFileSync(bodyFile, "utf8");
  const ok = verifyWebhookSignature({ secret, signatureHeader, body });
  console.log(ok ? "signature valid" : "signature INVALID");
  process.exit(ok ? 0 : 1);
}
