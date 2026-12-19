import { ZONE_POINTS, type Zone } from "./cropCalendar";

/**
 * Rainfall outlook for a growing zone (issue #578), from Open-Meteo's free
 * forecast API: no key, no account, CC BY 4.0 (the UI carries the
 * attribution the licence asks for). Only the zone's representative point
 * from `ZONE_POINTS` is sent, never a farm's or member's location.
 *
 * Every successful read is cached in localStorage, so the summary still
 * shows offline, at a depot with no signal, from the last time it loaded.
 * The UI says how old a cached summary is.
 */
export const FORECAST_ENDPOINT = "https://api.open-meteo.com/v1/forecast";
export const FORECAST_DAYS = 16;
export const FORECAST_CACHE_PREFIX = "harvestlock.forecast.";
/** A day with at least this much rain counts as a rainy day (the WMO convention). */
export const RAINY_DAY_MM = 1;
/** Cached data older than this is labelled out of date. */
export const FORECAST_STALE_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

export interface ForecastDay {
  /** ISO date, local to the zone (Africa/Lagos). */
  date: string;
  precipitationMm: number;
}

export interface CachedForecast {
  zone: Zone;
  /** When the forecast was fetched, ms since epoch. */
  fetchedAt: number;
  days: ForecastDay[];
}

export interface ForecastSummary {
  days: number;
  totalMm: number;
  rainyDays: number;
  wettest: ForecastDay | null;
}

export type ForecastResult = { source: "live" | "cache"; forecast: CachedForecast };

export class ForecastUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ForecastUnavailableError";
  }
}

export function forecastUrl(zone: Zone): string {
  const { latitude, longitude } = ZONE_POINTS[zone];
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    daily: "precipitation_sum",
    forecast_days: String(FORECAST_DAYS),
    timezone: "Africa/Lagos",
  });
  return `${FORECAST_ENDPOINT}?${params.toString()}`;
}

/** Validates Open-Meteo's `daily` block; throws on anything else rather than showing made-up numbers. */
export function parseForecast(body: unknown): ForecastDay[] {
  const daily = (body as { daily?: { time?: unknown; precipitation_sum?: unknown } } | null)?.daily;
  const time = daily?.time;
  const rain = daily?.precipitation_sum;
  if (!Array.isArray(time) || !Array.isArray(rain) || time.length !== rain.length || time.length === 0) {
    throw new ForecastUnavailableError("the weather service sent an unexpected response");
  }
  const days: ForecastDay[] = [];
  time.forEach((date, i) => {
    const mm = rain[i];
    // A null is a day the model has no value for; skip it rather than read it as dry.
    if (typeof date !== "string" || mm === null) return;
    if (typeof mm !== "number" || !Number.isFinite(mm) || mm < 0) {
      throw new ForecastUnavailableError("the weather service sent an unexpected response");
    }
    days.push({ date, precipitationMm: mm });
  });
  if (days.length === 0) throw new ForecastUnavailableError("the weather service sent no usable days");
  return days;
}

export function summariseForecast(days: readonly ForecastDay[]): ForecastSummary {
  let totalMm = 0;
  let rainyDays = 0;
  let wettest: ForecastDay | null = null;
  for (const day of days) {
    totalMm += day.precipitationMm;
    if (day.precipitationMm >= RAINY_DAY_MM) rainyDays += 1;
    if (!wettest || day.precipitationMm > wettest.precipitationMm) wettest = day;
  }
  return { days: days.length, totalMm: Math.round(totalMm * 10) / 10, rainyDays, wettest };
}

export function isForecastStale(forecast: CachedForecast, now: number): boolean {
  return now - forecast.fetchedAt > FORECAST_STALE_MS;
}

function readCache(storage: Storage | undefined, zone: Zone): CachedForecast | null {
  try {
    const raw = storage?.getItem(FORECAST_CACHE_PREFIX + zone);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedForecast>;
    if (parsed.zone !== zone || typeof parsed.fetchedAt !== "number" || !Array.isArray(parsed.days)) return null;
    return { zone, fetchedAt: parsed.fetchedAt, days: parseForecast({ daily: toDaily(parsed.days) }) };
  } catch {
    return null;
  }
}

function toDaily(days: unknown[]) {
  return {
    time: days.map((d) => (d as ForecastDay).date),
    precipitation_sum: days.map((d) => (d as ForecastDay).precipitationMm),
  };
}

function writeCache(storage: Storage | undefined, forecast: CachedForecast) {
  try {
    storage?.setItem(FORECAST_CACHE_PREFIX + forecast.zone, JSON.stringify(forecast));
  } catch {
    // Full or disabled storage: the live figures still show, just not offline.
  }
}

function defaultStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Reads the live forecast and caches it; if that fails for any reason
 * (offline, timeout, bad response), falls back to the last cached copy.
 * Throws `ForecastUnavailableError` only when there is neither.
 */
export async function loadForecast(
  zone: Zone,
  {
    fetchImpl = (...args: Parameters<typeof fetch>) => fetch(...args),
    storage = defaultStorage(),
    now = Date.now,
  }: { fetchImpl?: typeof fetch; storage?: Storage; now?: () => number } = {},
): Promise<ForecastResult> {
  try {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined;
    const res = await fetchImpl(forecastUrl(zone), { signal });
    if (!res.ok) throw new ForecastUnavailableError(`the weather service answered ${res.status}`);
    const forecast: CachedForecast = { zone, fetchedAt: now(), days: parseForecast(await res.json()) };
    writeCache(storage, forecast);
    return { source: "live", forecast };
  } catch (err) {
    const cached = readCache(storage, zone);
    if (cached) return { source: "cache", forecast: cached };
    const reason = err instanceof Error ? err.message : String(err);
    throw new ForecastUnavailableError(reason, { cause: err });
  }
}
