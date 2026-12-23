import { describe, expect, it } from "vitest";
import { exportErpCsv, exportErpJson, type ErpExportRow } from "../src/erpExport.js";

const SAMPLE_ROWS: ErpExportRow[] = [
  {
    commitment_id: "PO-2026-001",
    contract_id: "C123",
    buyer_address: "GBUYER1",
    cooperative_address: "GCOOP1",
    tranche: "advance1",
    amount: "5000.00",
    fee_amount: "25.00",
    currency: "USDC",
    status: "Advance1Released",
    payment_reference: "tx-abc-1",
    recorded_at: "2026-12-21T08:00:00Z",
  },
];

describe("erpExport (#552)", () => {
  it("exports stable CSV columns for standard and Odoo presets", () => {
    const standardCsv = exportErpCsv(SAMPLE_ROWS, "standard");
    expect(standardCsv.split("\n")[0]).toBe(
      "commitment_id,contract_id,buyer_address,cooperative_address,tranche,amount,fee_amount,currency,status,payment_reference,recorded_at",
    );

    const odooCsv = exportErpCsv(SAMPLE_ROWS, "odoo");
    const [header, row] = odooCsv.split("\n");
    expect(header).toContain("Purchase Order,External Reference,Company,Vendor");
    expect(row).toContain("PO-2026-001,C123,GBUYER1,GCOOP1,advance1,5000.00,25.00,USDC");
  });

  it("exports JSON with SAP preset field mappings", () => {
    const sapJson = JSON.parse(exportErpJson(SAMPLE_ROWS, "sap")) as Record<string, string>[];
    expect(sapJson).toHaveLength(1);
    expect(sapJson[0]).toMatchObject({
      EBELN: "PO-2026-001",
      XBLNR: "C123",
      NETWR: "5000.00",
      WAERS: "USDC",
    });
  });
});
