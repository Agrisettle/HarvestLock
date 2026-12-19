/// <reference types="node" />
import { describe, it, expect, vi, afterEach } from "vitest";
import { contentSha256, evidenceMessage, openReadSession, readSessionMessage, sessionFresh, sha256Hex, submitEvidence } from "./evidence";

afterEach(() => vi.unstubAllGlobals());

describe("evidence.ts (issue #579)", () => {
  // Same strings api/test/evidence.test.ts pins: the API refuses a signature over anything else.
  it("builds the API's canonical texts", () => {
    expect(
      evidenceMessage("CABC", 1_800_000_000, { kind: "reading", contentSha256: "a".repeat(64), supersedes: "11111111-1111-1111-1111-111111111111" }),
    ).toBe(
      [
        "HarvestLock evidence v1",
        "contract: CABC",
        "issued: 1800000000",
        "kind: reading",
        `sha256: ${"a".repeat(64)}`,
        "supersedes: 11111111-1111-1111-1111-111111111111",
      ].join("\n"),
    );
    expect(evidenceMessage("C", 1, { kind: "note", contentSha256: "b".repeat(64), supersedes: null })).not.toContain("supersedes");
    expect(readSessionMessage("CABC", "1800000000000")).toBe("HarvestLock:dispute-timeline:CABC:1800000000000");
  });

  it("hashes content the way the API does", async () => {
    // sha256("abc"), the FIPS 180-2 test vector.
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(await contentSha256({ kind: "note", note: "abc" })).toBe(await sha256Hex("abc"));
    expect(await contentSha256({ kind: "reading", label: "moisture", value: "14.2", unit: "%", note: null })).toBe(
      await sha256Hex("moisture\n14.2\n%\n"),
    );
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await contentSha256({ kind: "file", fileName: "a", mediaType: "x/y", bytes })).toBe(await sha256Hex(bytes));
  });

  it("opens a read session and knows when it's about to expire", async () => {
    const sign = vi.fn().mockResolvedValue("SIG");
    const s = await openReadSession(sign, "C", "GADDR", () => 1_800_000_000_000);
    expect(s).toEqual({ address: "GADDR", timestamp: "1800000000000", signature: "SIG" });
    expect(sign).toHaveBeenCalledWith("HarvestLock:dispute-timeline:C:1800000000000", "GADDR");
    expect(sessionFresh(s, 1_800_000_000_000 + 5 * 60_000)).toBe(true);
    expect(sessionFresh(s, 1_800_000_000_000 + 9 * 60_000 + 45_000)).toBe(false);
    expect(sessionFresh(null)).toBe(false);
  });

  it("signs the content's hash and posts a file as base64", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: () => Promise.resolve({ id: "e1" }) });
    vi.stubGlobal("fetch", fetchMock);
    const sign = vi.fn().mockResolvedValue("SIG");
    const bytes = new TextEncoder().encode("hi");
    await submitEvidence(sign, "CXXX", "GADDR", { kind: "file", fileName: "a.txt", mediaType: "text/plain", bytes }, "old-id", () => 1_800_000_000_500);
    expect(sign).toHaveBeenCalledWith(
      `HarvestLock evidence v1\ncontract: CXXX\nissued: 1800000000\nkind: file\nsha256: ${await sha256Hex(bytes)}\nsupersedes: old-id`,
      "GADDR",
    );
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:3000/commitments/CXXX/evidence");
    expect(JSON.parse(init.body)).toEqual({
      submitterPublicKey: "GADDR",
      kind: "file",
      fileName: "a.txt",
      mediaType: "text/plain",
      contentBase64: "aGk=",
      supersedes: "old-id",
      issuedAt: 1_800_000_000,
      signature: "SIG",
    });
  });

  it("surfaces the API's error message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 409, text: () => Promise.resolve(JSON.stringify({ message: "commitment is Locked, not Disputed" })) }),
    );
    await expect(submitEvidence(vi.fn().mockResolvedValue("S"), "C", "G", { kind: "note", note: "x" }, null)).rejects.toThrow(
      "commitment is Locked, not Disputed",
    );
  });
});

describe("evidence.ts (warehouse-app copy)", () => {
  // Until shared packages exist (#584), this is a copy of buyer-app's module and must not drift from it.
  it("is byte-for-byte the same as buyer-app/src/evidence.ts", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const normalise = (s: string) => s.replace(/\r\n/g, "\n");
    expect(normalise(readFileSync(join(here, "evidence.ts"), "utf8"))).toBe(
      normalise(readFileSync(join(here, "..", "..", "buyer-app", "src", "evidence.ts"), "utf8")),
    );
  });
});
