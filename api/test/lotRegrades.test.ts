import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import {
  getLotRegradeHistory,
  getRegradeNotifications,
  regradeLot,
} from "../src/lotRegrades.js";

describe("lot storage quality loss and re-grading (#620)", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE lot_regrade_notifications, lot_regrades CASCADE");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("records immutable re-grade history with evidence and notifies buyer and cooperative", async () => {
    const inspector = Keypair.random().publicKey();
    const buyer = Keypair.random().publicKey();
    const coop = Keypair.random().publicKey();

    const { regrade, notifications } = await regradeLot({
      lotId: "LOT-2026-01",
      contractId: "C200",
      previousGrade: "Grade A",
      newGrade: "Grade B",
      reason: "moisture damage",
      evidenceUrl: "https://evidence.example.org/lot-2026-01.jpg",
      assessedBy: inspector,
      buyerAddress: buyer,
      cooperativeAddress: coop,
    });

    expect(regrade.previous_grade).toBe("Grade A");
    expect(regrade.new_grade).toBe("Grade B");
    expect(notifications).toHaveLength(2);

    const history = await getLotRegradeHistory("LOT-2026-01");
    expect(history).toHaveLength(1);
    expect(history[0]!.evidence_url).toBe("https://evidence.example.org/lot-2026-01.jpg");

    const buyerNotifs = await getRegradeNotifications(buyer);
    const coopNotifs = await getRegradeNotifications(coop);
    expect(buyerNotifs).toHaveLength(1);
    expect(coopNotifs).toHaveLength(1);

    // Immutability enforced at database level
    await expect(
      pool.query("UPDATE lot_regrades SET new_grade = 'Grade A' WHERE id = $1", [regrade.id]),
    ).rejects.toThrow(/immutable/);

    await expect(
      pool.query("DELETE FROM lot_regrades WHERE id = $1", [regrade.id]),
    ).rejects.toThrow(/immutable/);
  });
});
