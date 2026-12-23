export type ErpPreset = "standard" | "odoo" | "sap";

export interface ErpExportRow {
  commitment_id: string;
  contract_id: string;
  buyer_address: string;
  cooperative_address: string;
  tranche: "advance1" | "advance2" | "settlement" | "fee";
  amount: string;
  fee_amount: string;
  currency: string;
  status: string;
  payment_reference: string;
  recorded_at: string;
}

const PRESET_HEADERS: Record<ErpPreset, Record<keyof ErpExportRow, string>> = {
  standard: {
    commitment_id: "commitment_id",
    contract_id: "contract_id",
    buyer_address: "buyer_address",
    cooperative_address: "cooperative_address",
    tranche: "tranche",
    amount: "amount",
    fee_amount: "fee_amount",
    currency: "currency",
    status: "status",
    payment_reference: "payment_reference",
    recorded_at: "recorded_at",
  },
  odoo: {
    commitment_id: "Purchase Order",
    contract_id: "External Reference",
    buyer_address: "Company",
    cooperative_address: "Vendor",
    tranche: "Order Line/Description",
    amount: "Order Line/Unit Price",
    fee_amount: "Order Line/Fee",
    currency: "Currency",
    status: "State",
    payment_reference: "Payment Reference",
    recorded_at: "Order Date",
  },
  sap: {
    commitment_id: "EBELN",
    contract_id: "XBLNR",
    buyer_address: "BUKRS",
    cooperative_address: "LIFNR",
    tranche: "TXZ01",
    amount: "NETWR",
    fee_amount: "NAVNW",
    currency: "WAERS",
    status: "STATU",
    payment_reference: "BELNR",
    recorded_at: "AEDAT",
  },
};

const COLUMN_ORDER: (keyof ErpExportRow)[] = [
  "commitment_id",
  "contract_id",
  "buyer_address",
  "cooperative_address",
  "tranche",
  "amount",
  "fee_amount",
  "currency",
  "status",
  "payment_reference",
  "recorded_at",
];

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function mapErpRows(rows: ErpExportRow[], preset: ErpPreset = "standard"): Record<string, string>[] {
  const headerMap = PRESET_HEADERS[preset];
  return rows.map((row) => {
    const mapped: Record<string, string> = {};
    for (const key of COLUMN_ORDER) {
      mapped[headerMap[key]] = row[key];
    }
    return mapped;
  });
}

export function exportErpJson(rows: ErpExportRow[], preset: ErpPreset = "standard"): string {
  return JSON.stringify(mapErpRows(rows, preset), null, 2);
}

export function exportErpCsv(rows: ErpExportRow[], preset: ErpPreset = "standard"): string {
  const headerMap = PRESET_HEADERS[preset];
  const headers = COLUMN_ORDER.map((key) => escapeCsvCell(headerMap[key]));
  const lines = [headers.join(",")];

  for (const row of rows) {
    const cells = COLUMN_ORDER.map((key) => escapeCsvCell(row[key]));
    lines.push(cells.join(","));
  }

  return lines.join("\n");
}
