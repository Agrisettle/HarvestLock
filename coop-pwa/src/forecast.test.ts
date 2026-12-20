import { describe, it, expect, vi } from "vitest";
import {
  FORECAST_CACHE_PREFIX,
  FORECAST_STALE_MS,
  ForecastUnavailableError,
  forecastUrl,
  isForecastStale,
  loadForecast,
  parseForecast,
  summariseForecast,
} from "./forecast";

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

const body = {
  daily: {
    time: ["2027-07-01", "2027-07-02", "2027-07-03", "2027-07-04"],
    precipitation_sum: [0, 12.4, 0.6, 30.1],
  },
};

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: () => Promise.resolve(json) } as Response;
}

describe("forecast (issue #578)", () => {
  it("asks Open-Meteo for the zone's representative point only, in Lagos time", () => {
    const url = new URL(forecastUrl("north"));
    expect(url.origin + url.pathname).toBe("https://api.open-meteo.com/v1/forecast");
    expect(url.searchParams.get("latitude")).toBe("12");
    expect(url.searchParams.get("longitude")).toBe("8.52");
    expect(url.searchParams.get("daily")).toBe("precipitation_sum");
    expect(url.searchParams.get("forecast_days")).toBe("16");
    expect(url.searchParams.get("timezone")).toBe("Africa/Lagos");
  });

  it("summarises total rain, rainy days (≥ 1 mm) and the wettest day", () => {
    expect(summariseForecast(parseForecast(body))).toEqual({
      days: 4,
      totalMm: 43.1,
      rainyDays: 2,
      wettest: { date: "2027-07-04", precipitationMm: 30.1 },
    });
  });

  it("skips days the model has no value for, rather than counting them dry", () => {
    const days = parseForecast({ daily: { time: ["a", "b"], precipitation_sum: [null, 2] } });
    expect(days).toEqual([{ date: "b", precipitationMm: 2 }]);
  });

  it("rejects malformed responses instead of inventing numbers", () => {
    for (const bad of [null, {}, { daily: { time: ["a"], precipitation_sum: [] } }, { daily: { time: ["a"], precipitation_sum: [-1] } }, { daily: { time: ["a"], precipitation_sum: [null] } }]) {
      expect(() => parseForecast(bad)).toThrow(ForecastUnavailableError);
    }
  });

  it("caches a live read, then serves it from cache when offline", async () => {
    const storage = memoryStorage();
    const live = await loadForecast("north", { fetchImpl: vi.fn().mockResolvedValue(ok(body)), storage, now: () => 1_000 });
    expect(live.source).toBe("live");
    expect(JSON.parse(storage.getItem(`${FORECAST_CACHE_PREFIX}north`)!).fetchedAt).toBe(1_000);

    const offline = await loadForecast("north", {
      fetchImpl: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
      storage,
    });
    expect(offline).toEqual({ source: "cache", forecast: live.forecast });
  });

  it("falls back to the cache on an HTTP error or a bad body too", async () => {
    const storage = memoryStorage();
    await loadForecast("south", { fetchImpl: vi.fn().mockResolvedValue(ok(body)), storage });
    const http = await loadForecast("south", {
      fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 503 } as Response),
      storage,
    });
    expect(http.source).toBe("cache");
    const garbled = await loadForecast("south", { fetchImpl: vi.fn().mockResolvedValue(ok({ nope: 1 })), storage });
    expect(garbled.source).toBe("cache");
  });

  it("keeps each zone's cache separate", async () => {
    const storage = memoryStorage();
    await loadForecast("north", { fetchImpl: vi.fn().mockResolvedValue(ok(body)), storage });
    await expect(
      loadForecast("south", { fetchImpl: vi.fn().mockRejectedValue(new TypeError("offline")), storage }),
    ).rejects.toThrow(ForecastUnavailableError);
  });

  it("throws with the reason when offline with nothing cached, or the cache is corrupt", async () => {
    await expect(
      loadForecast("north", { fetchImpl: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")), storage: memoryStorage() }),
    ).rejects.toThrow("Failed to fetch");
    const corrupt = memoryStorage({ [`${FORECAST_CACHE_PREFIX}north`]: "{not json" });
    await expect(
      loadForecast("north", { fetchImpl: vi.fn().mockRejectedValue(new TypeError("offline")), storage: corrupt }),
    ).rejects.toThrow(ForecastUnavailableError);
  });

  it("still returns the live figures when storage refuses to save them", async () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const result = await loadForecast("north", { fetchImpl: vi.fn().mockResolvedValue(ok(body)), storage });
    expect(result.source).toBe("live");
  });

  it("flags a cached forecast older than a day", () => {
    const forecast = { zone: "north" as const, fetchedAt: 0, days: [] };
    expect(isForecastStale(forecast, FORECAST_STALE_MS)).toBe(false);
    expect(isForecastStale(forecast, FORECAST_STALE_MS + 1)).toBe(true);
  });
});
