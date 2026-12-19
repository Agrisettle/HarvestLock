import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import { HttpError } from "../src/errors.js";
import {
  bookDeliverySlot,
  getWarehouseCalendar,
  setWarehouseCapacity,
} from "../src/warehouseBookings.js";

describe("warehouse capacity calendar and booking (#619)", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE warehouse_bookings, warehouse_capacities");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("books slots, emits overbooking warning at >=80%, and rejects slot and capacity conflicts", async () => {
    const coop1 = Keypair.random().publicKey();
    const coop2 = Keypair.random().publicKey();

    await setWarehouseCapacity({
      warehouseId: "WH-KANO-1",
      day: "2026-11-10",
      capacityKg: 1000,
    });

    const first = await bookDeliverySlot({
      warehouseId: "WH-KANO-1",
      day: "2026-11-10",
      slotTime: "08:00-10:00",
      cooperativeAddress: coop1,
      contractId: "C100",
      quantityKg: 850,
    });
    expect(first.remainingKg).toBe(150);
    expect(first.warning).toContain("85% capacity");

    // Slot conflict: same slotTime on same day
    await expect(
      bookDeliverySlot({
        warehouseId: "WH-KANO-1",
        day: "2026-11-10",
        slotTime: "08:00-10:00",
        cooperativeAddress: coop2,
        contractId: "C101",
        quantityKg: 100,
      }),
    ).rejects.toThrow(HttpError);

    // Capacity conflict: different slotTime, but exceeds remaining 150 kg
    await expect(
      bookDeliverySlot({
        warehouseId: "WH-KANO-1",
        day: "2026-11-10",
        slotTime: "10:00-12:00",
        cooperativeAddress: coop2,
        contractId: "C101",
        quantityKg: 200,
      }),
    ).rejects.toThrow(HttpError);

    const calendar = await getWarehouseCalendar({
      warehouseId: "WH-KANO-1",
      from: "2026-11-01",
      to: "2026-11-30",
    });
    expect(calendar.days).toHaveLength(1);
    expect(calendar.days[0]!.bookedKg).toBe(850);
    expect(calendar.days[0]!.overbookingWarning).toBe(true);
  });
});
