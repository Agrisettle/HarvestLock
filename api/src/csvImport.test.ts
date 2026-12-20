import { describe, it, expect } from "vitest";
import { parseCsvImport, normalizePhone } from "./csvImport.js";

describe("normalizePhone", () => {
  it("passes through valid E.164", () => {
    expect(normalizePhone("+2348012345678")).toBe("+2348012345678");
  });

  it("strips spaces and dashes", () => {
    expect(normalizePhone("+234 801-234-5678")).toBe("+2348012345678");
  });

  it("adds + to bare digits", () => {
    expect(normalizePhone("2348012345678")).toBe("+2348012345678");
  });

  it("converts 00 prefix", () => {
    expect(normalizePhone("002348012345678")).toBe("+2348012345678");
  });

  it("rejects too-short numbers", () => {
    expect(normalizePhone("+123")).toBeNull();
  });

  it("rejects too-long numbers", () => {
    expect(normalizePhone("+1234567890123456")).toBeNull();
  });

  it("rejects empty", () => {
    expect(normalizePhone("")).toBeNull();
  });

  it("strips parentheses", () => {
    expect(normalizePhone("+1 (234) 567-8901")).toBe("+12345678901");
  });
});

describe("parseCsvImport", () => {
  it("parses a valid 3-row CSV", () => {
    const csv = `phone,share_bps
+2348012345678,5000
+2348012345679,3000
+2348012345680,2000`;
    const result = parseCsvImport(csv);
    expect(result.errors).toEqual([]);
    expect(result.valid).toHaveLength(3);
    expect(result.valid[0]).toEqual({ phoneNumber: "+2348012345678", shareBps: 5000 });
    expect(result.totalRows).toBe(3);
  });

  it("accepts alternate header names", () => {
    const csv = `phone_number,share
+2348012345678,5000`;
    const result = parseCsvImport(csv);
    expect(result.errors).toEqual([]);
    expect(result.valid).toHaveLength(1);
  });

  it("reports error for missing phone column", () => {
    const csv = `name,share_bps\nAlice,5000`;
    const result = parseCsvImport(csv);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toMatch(/Missing required column.*phone/);
  });

  it("reports error for missing share column", () => {
    const csv = `phone\n+2348012345678`;
    const result = parseCsvImport(csv);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toMatch(/Missing required column.*share/);
  });

  it("reports per-row errors for bad phone", () => {
    const csv = `phone,share_bps\nbadphone,5000\n+2348012345678,5000`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.row).toBe(2);
    expect(result.errors[0]!.message).toMatch(/Invalid phone number/);
  });

  it("reports per-row errors for bad share_bps", () => {
    const csv = `phone,share_bps\n+2348012345678,abc\n+2348012345679,5000`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.row).toBe(2);
  });

  it("detects duplicate phone numbers", () => {
    const csv = `phone,share_bps\n+2348012345678,5000\n+2348012345678,3000`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toMatch(/Duplicate phone number/);
  });

  it("skips blank rows", () => {
    const csv = `phone,share_bps\n+2348012345678,5000\n\n+2348012345679,3000`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(2);
    expect(result.errors).toEqual([]);
  });

  it("handles empty CSV", () => {
    const result = parseCsvImport("");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toMatch(/empty/);
  });

  it("normalises phone numbers in the output", () => {
    const csv = `phone,share_bps\n234 801-234-5678,5000`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(1);
    expect(result.valid[0]!.phoneNumber).toBe("+2348012345678");
  });

  it("handles share_bps out of range", () => {
    const csv = `phone,share_bps\n+2348012345678,15000`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toMatch(/0–10000/);
  });

  it("handles quoted values", () => {
    const csv = `"phone","share_bps"\n"+2348012345678","5000"`;
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(1);
  });

  it("imports 200 rows successfully", () => {
    const header = "phone,share_bps";
    const rows = Array.from({ length: 200 }, (_, i) => {
      const num = `+234801${String(i).padStart(7, "0")}`;
      return `${num},50`;
    });
    const csv = [header, ...rows].join("\n");
    const result = parseCsvImport(csv);
    expect(result.valid).toHaveLength(200);
    expect(result.errors).toEqual([]);
    expect(result.totalRows).toBe(200);
  });
});
