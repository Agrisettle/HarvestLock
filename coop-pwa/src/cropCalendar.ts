/**
 * Planting-calendar context for commitments (issue #578).
 *
 * Commitments record no crop or location (neither the contract nor the
 * API has a field for either), so the cooperative picks a growing zone and
 * a crop. The choice is kept on this device only; see `seasonContext.ts`.
 *
 * The calendar is deliberately coarse: three broad zones, month
 * granularity, main season only. It is an indicative summary of the FAO
 * GIEWS country brief crop calendar for Nigeria and the FEWS NET Nigeria
 * seasonal calendar, not a dataset either publishes in this form. Real
 * dates move by weeks with the rains and by LGA. docs/crop-calendar.md
 * records the sources and how to replace this table with partner-validated
 * data. Until then the UI labels it "typical", never as a forecast.
 *
 * A crop's lean period here means the months before its main harvest, when
 * last season's stock of that crop is lowest and new grain isn't in yet:
 * the hardest time to source the contracted quantity. Cassava is harvested
 * year-round, so it has none.
 */

export const ZONES = ["north", "middleBelt", "south"] as const;
export type Zone = (typeof ZONES)[number];

export const CROPS = ["maize", "sorghum", "millet", "rice", "soybean", "cowpea", "cassava"] as const;
export type Crop = (typeof CROPS)[number];

/** Months are 1 (January) to 12 (December). */
export interface CropSeason {
  plant: readonly number[];
  harvest: readonly number[];
  lean: readonly number[];
}

/** A representative point per zone, used only to ask for a weather forecast. */
export const ZONE_POINTS: Record<Zone, { latitude: number; longitude: number; place: string }> = {
  north: { latitude: 12.0, longitude: 8.52, place: "Kano" },
  middleBelt: { latitude: 9.08, longitude: 7.4, place: "Abuja" },
  south: { latitude: 7.38, longitude: 3.94, place: "Ibadan" },
};

const range = (from: number, to: number): number[] => {
  const out: number[] = [];
  for (let m = from; ; m = (m % 12) + 1) {
    out.push(m);
    if (m === to) return out;
  }
};

const YEAR_ROUND: CropSeason = { plant: range(1, 12), harvest: range(1, 12), lean: [] };

/** `undefined` where the crop isn't a typical main-season crop for the zone. */
export const CROP_CALENDAR: Record<Zone, Partial<Record<Crop, CropSeason>>> = {
  north: {
    maize: { plant: range(5, 6), harvest: range(9, 10), lean: range(6, 8) },
    sorghum: { plant: range(5, 7), harvest: range(10, 12), lean: range(6, 9) },
    millet: { plant: range(5, 6), harvest: range(8, 9), lean: range(6, 7) },
    rice: { plant: range(6, 7), harvest: range(10, 12), lean: range(7, 9) },
    soybean: { plant: range(6, 7), harvest: range(10, 11), lean: range(7, 9) },
    cowpea: { plant: range(7, 8), harvest: range(10, 11), lean: range(7, 9) },
  },
  middleBelt: {
    maize: { plant: range(4, 5), harvest: range(8, 9), lean: range(5, 7) },
    sorghum: { plant: range(5, 6), harvest: range(10, 11), lean: range(6, 9) },
    rice: { plant: range(5, 7), harvest: range(10, 12), lean: range(7, 9) },
    soybean: { plant: range(6, 7), harvest: range(10, 11), lean: range(7, 9) },
    cowpea: { plant: range(7, 8), harvest: range(10, 11), lean: range(7, 9) },
    cassava: YEAR_ROUND,
  },
  south: {
    maize: { plant: range(3, 4), harvest: range(7, 8), lean: range(4, 6) },
    rice: { plant: range(4, 6), harvest: range(8, 10), lean: range(6, 7) },
    cowpea: { plant: range(8, 9), harvest: range(11, 12), lean: range(9, 10) },
    cassava: YEAR_ROUND,
  },
};

export function cropsForZone(zone: Zone): Crop[] {
  return CROPS.filter((crop) => CROP_CALENDAR[zone][crop] !== undefined);
}

/** Nigeria is UTC+1 all year (no daylight saving). */
const WAT_OFFSET_SECS = 3600;

/** Calendar month (1–12) of a unix-seconds timestamp in West Africa Time. */
export function monthInWat(unixSecs: number): number {
  return new Date((unixSecs + WAT_OFFSET_SECS) * 1000).getUTCMonth() + 1;
}

export type DeadlineCheck =
  | { kind: "no-deadline" }
  | { kind: "unknown-crop" }
  | { kind: "lean"; month: number; harvest: readonly number[] }
  | { kind: "clear"; month: number };

/**
 * Whether a delivery deadline falls in the crop's typical lean period for
 * the zone. `deliveryDeadline` is the contract's unix-seconds string;
 * "0" (none set) answers `no-deadline`.
 */
export function checkDeliveryDeadline(zone: Zone, crop: Crop, deliveryDeadline: string): DeadlineCheck {
  const season = CROP_CALENDAR[zone][crop];
  if (!season) return { kind: "unknown-crop" };
  const secs = Number(deliveryDeadline);
  if (!Number.isFinite(secs) || secs <= 0) return { kind: "no-deadline" };
  const month = monthInWat(secs);
  return season.lean.includes(month) ? { kind: "lean", month, harvest: season.harvest } : { kind: "clear", month };
}
