import { describe, it, expect } from "vitest";
import {
  CROPS,
  CROP_CALENDAR,
  ZONES,
  checkDeliveryDeadline,
  cropsForZone,
  monthInWat,
} from "./cropCalendar";

const utc = (iso: string) => String(Date.parse(iso) / 1000);

describe("crop calendar (issue #578)", () => {
  it("has well-formed months for every zone and crop it lists", () => {
    for (const zone of ZONES) {
      for (const crop of cropsForZone(zone)) {
        const season = CROP_CALENDAR[zone][crop]!;
        for (const list of [season.plant, season.harvest, season.lean]) {
          for (const m of list) expect(Number.isInteger(m) && m >= 1 && m <= 12).toBe(true);
          expect(new Set(list).size).toBe(list.length);
        }
        expect(season.plant.length).toBeGreaterThan(0);
        expect(season.harvest.length).toBeGreaterThan(0);
        // A lean month is before the harvest, never during it.
        for (const m of season.lean) expect(season.harvest).not.toContain(m);
      }
    }
  });

  it("only offers crops the zone actually lists", () => {
    expect(cropsForZone("north")).toContain("millet");
    expect(cropsForZone("south")).not.toContain("millet");
    expect(cropsForZone("south")).toContain("cassava");
    for (const zone of ZONES) for (const crop of cropsForZone(zone)) expect(CROPS).toContain(crop);
  });

  it("reads the deadline's month in West Africa Time, not UTC", () => {
    // 23:30 UTC on 31 May is already 00:30 on 1 June in Lagos.
    expect(monthInWat(Number(utc("2027-05-31T23:30:00Z")))).toBe(6);
    expect(monthInWat(Number(utc("2027-05-31T22:30:00Z")))).toBe(5);
  });

  it("warns when the delivery deadline falls in the crop's lean period", () => {
    const check = checkDeliveryDeadline("north", "maize", utc("2027-07-15T12:00:00Z"));
    expect(check).toEqual({ kind: "lean", month: 7, harvest: [9, 10] });
  });

  it("does not warn at harvest time or after it", () => {
    expect(checkDeliveryDeadline("north", "maize", utc("2027-09-15T12:00:00Z"))).toEqual({ kind: "clear", month: 9 });
    expect(checkDeliveryDeadline("north", "maize", utc("2027-12-01T12:00:00Z"))).toEqual({ kind: "clear", month: 12 });
  });

  it("catches the lean period's first and last months exactly", () => {
    expect(checkDeliveryDeadline("north", "sorghum", utc("2027-06-01T00:00:00Z")).kind).toBe("lean");
    expect(checkDeliveryDeadline("north", "sorghum", utc("2027-09-30T22:00:00Z")).kind).toBe("lean");
    // 23:30 UTC on 30 Sept is October in Lagos: harvest, no warning.
    expect(checkDeliveryDeadline("north", "sorghum", utc("2027-09-30T23:30:00Z")).kind).toBe("clear");
    expect(checkDeliveryDeadline("north", "sorghum", utc("2027-05-31T12:00:00Z")).kind).toBe("clear");
  });

  it("never warns for a year-round crop", () => {
    for (let m = 1; m <= 12; m++) {
      const iso = `2027-${String(m).padStart(2, "0")}-15T12:00:00Z`;
      expect(checkDeliveryDeadline("south", "cassava", utc(iso)).kind).toBe("clear");
    }
  });

  it("answers no-deadline for an unset or unreadable deadline, and unknown-crop off the calendar", () => {
    expect(checkDeliveryDeadline("north", "maize", "0")).toEqual({ kind: "no-deadline" });
    expect(checkDeliveryDeadline("north", "maize", "not-a-number")).toEqual({ kind: "no-deadline" });
    expect(checkDeliveryDeadline("south", "millet", utc("2027-07-15T12:00:00Z"))).toEqual({ kind: "unknown-crop" });
  });
});
