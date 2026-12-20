import { describe, it, expect } from "vitest";
import {
  decodeCommitmentView,
  getSupportedSchemaVersions,
  UnsupportedSchemaVersionError,
} from "../src/stellar/commitmentDecoder.js";

function baseView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    buyer: "GBUYER",
    cooperative: "GCOOP",
    warehouse_operator: "GWAREHOUSE",
    token: "GTOKEN",
    total_amount: 1_000_000n,
    advance1_bps: 1500,
    advance2_bps: 2000,
    claim_window_secs: 3600n,
    remainder_window_secs: 3600n,
    status: ["Funded"],
    created_at: 100n,
    delivery_deadline: 200n,
    advance1_deadline: 150n,
    advance1_claimed: false,
    advance1_expired: false,
    advance2_deadline: 180n,
    advance2_claimed: false,
    advance2_expired: false,
    remainder_deadline: 300n,
    remainder_funded: false,
    contracted_quantity: 1000,
    grade_price_bps: [10_000],
    delivered_quantity: 0,
    grade_index: 0,
    settlement_bps: 0,
    fx_resolved: false,
    fx_adjusted_total: 0n,
    fx_shortfall_amount: 0n,
    fx_shortfall_funded: false,
    fx_shortfall_deadline: 0n,
    dispute_pre_status: ["Draft"],
    dispute_deadline: 0n,
    ...overrides,
  };
}

describe("CommitmentView decoder registry", () => {
  it("lists all supported schema versions", () => {
    expect(getSupportedSchemaVersions()).toEqual([1, 2]);
  });

  it("decodes v1 views with explicit schema_version: 1", () => {
    const decoded = decodeCommitmentView(baseView({ schema_version: 1 }));
    expect(decoded.schema_version).toBe(1);
    expect(decoded.status).toBe("Funded");
    expect(decoded.dispute_pre_status).toBe("Draft");
    expect(decoded.total_amount).toBe(1_000_000n);
  });

  it("decodes legacy unversioned views as v1", () => {
    const decoded = decodeCommitmentView(baseView({ status: { tag: "Disputed" } }));
    expect(decoded.schema_version).toBe(1);
    expect(decoded.status).toBe("Disputed");
  });

  it("decodes v2 views into the normalised internal model", () => {
    const decoded = decodeCommitmentView(baseView({ schema_version: 2, status: "Settled" }));
    expect(decoded.schema_version).toBe(2);
    expect(decoded.status).toBe("Settled");
  });

  it("fails loudly on unknown or invalid schema_version", () => {
    for (const badVersion of [0, -1, 99, "2", null, 1.5]) {
      expect(() => decodeCommitmentView(baseView({ schema_version: badVersion }))).toThrowError(
        UnsupportedSchemaVersionError,
      );
    }
    expect(() => decodeCommitmentView(null)).toThrowError(UnsupportedSchemaVersionError);
    expect(() => decodeCommitmentView([])).toThrowError(UnsupportedSchemaVersionError);
  });
});
