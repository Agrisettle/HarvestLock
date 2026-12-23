"""HarvestLock outbound webhook signature verification (Python 3, stdlib only).

HarvestLock signs every delivery with:
  HarvestLock-Signature: t=<unix-ms>,v1=<hex>
where v1 = HMAC-SHA256(secret, f"{t}.{rawBody}") over the exact
request bytes. Verify with a constant-time comparison and reject
timestamps outside your tolerance (5 minutes is HarvestLock's
guidance) — the timestamp is inside the signed bytes, so an old
captured request cannot be re-dated.

Usage:  python3 webhook-verify.py <secret> <signature-header> <body-file>
Library: from webhook_verify import verify_webhook_signature
"""

import hashlib
import hmac
import sys
import time


def verify_webhook_signature(secret, signature_header, body, tolerance_ms=300_000, now_ms=None):
    try:
        parts = {}
        for kv in str(signature_header or "").split(","):
            if "=" in kv:
                key, value = kv.split("=", 1)
                parts[key.strip()] = value.strip()
        timestamp = int(parts["t"])
        signature = parts["v1"]
        if len(signature) != 64 or any(c not in "0123456789abcdefABCDEF" for c in signature):
            return False
        now = int(time.time() * 1000) if now_ms is None else now_ms
        if abs(now - timestamp) > tolerance_ms:
            return False
        expected = hmac.new(
            secret.encode(), f"{timestamp}.{body}".encode(), hashlib.sha256
        ).hexdigest()
        return hmac.compare_digest(expected, signature.lower())
    except (KeyError, ValueError, TypeError):
        return False


if __name__ == "__main__":
    if len(sys.argv) != 4:
        print("usage: python3 webhook-verify.py <secret> <signature-header> <body-file>", file=sys.stderr)
        sys.exit(2)
    secret, signature_header, body_file = sys.argv[1:4]
    with open(body_file, "r", encoding="utf-8") as fh:
        body = fh.read()
    ok = verify_webhook_signature(secret, signature_header, body)
    print("signature valid" if ok else "signature INVALID")
    sys.exit(0 if ok else 1)
