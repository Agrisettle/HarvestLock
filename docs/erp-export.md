# Buyer ERP Export (CSV & JSON)

HarvestLock supports exporting commitments, tranches, payments, and fees in **CSV** and **JSON** formats with stable column names and mapping presets for **Odoo**, **SAP**, and **Standard** schemas.

## Supported Presets

- `standard`: Stable internal column names (`commitment_id`, `contract_id`, `buyer_address`, `cooperative_address`, `tranche`, `amount`, `fee_amount`, `currency`, `status`, `payment_reference`, `recorded_at`).
- `odoo`: Maps fields to Odoo Purchase Order import headers (`Purchase Order`, `External Reference`, `Company`, `Vendor`, `Order Line/Description`, `Order Line/Unit Price`, `Order Line/Fee`, `Currency`, `State`, `Payment Reference`, `Order Date`).
- `sap`: Maps fields to SAP PO/Payment headers (`EBELN`, `XBLNR`, `BUKRS`, `LIFNR`, `TXZ01`, `NETWR`, `NAVNW`, `WAERS`, `STATU`, `BELNR`, `AEDAT`).

## Sample Odoo Import Round-Trip

1. Export commitments and payments using `exportErpCsv(rows, "odoo")`.
2. In Odoo **Purchase -> Orders -> Favorites -> Import records**, upload the generated CSV file.
3. All columns auto-map to Odoo's Purchase Order and Order Line fields, and `Payment Reference` reconciles against the corresponding payment entry.
