import { useEffect, useId, useMemo, useState } from "react";
import type { CommitmentDetail } from "../api";
import {
  CROP_CALENDAR,
  ZONES,
  ZONE_POINTS,
  checkDeliveryDeadline,
  cropsForZone,
  type Crop,
  type Zone,
} from "../cropCalendar";
import {
  FORECAST_DAYS,
  isForecastStale,
  loadForecast,
  summariseForecast,
  type ForecastResult,
} from "../forecast";
import { useI18n, type TranslationKey } from "../i18n";

export const SEASON_CHOICE_PREFIX = "harvestlock.season.";

interface Choice {
  zone: Zone | "";
  crop: Crop | "";
}

function readChoice(contractId: string): Choice {
  try {
    const raw = localStorage.getItem(SEASON_CHOICE_PREFIX + contractId);
    const parsed = raw ? (JSON.parse(raw) as Partial<Choice>) : {};
    const zone = (ZONES as readonly string[]).includes(parsed.zone ?? "") ? (parsed.zone as Zone) : "";
    const crop = zone && parsed.crop && CROP_CALENDAR[zone][parsed.crop as Crop] ? (parsed.crop as Crop) : "";
    return { zone, crop };
  } catch {
    return { zone: "", crop: "" };
  }
}

function writeChoice(contractId: string, choice: Choice) {
  try {
    localStorage.setItem(SEASON_CHOICE_PREFIX + contractId, JSON.stringify(choice));
  } catch {
    // Disabled storage: the choice still applies for this visit.
  }
}

type ForecastState =
  | { kind: "loading" }
  | { kind: "ready"; result: ForecastResult; stale: boolean }
  | { kind: "unavailable"; message: string };

/**
 * Weather and planting-calendar context next to a commitment's deadlines
 * (issue #578): a typical crop calendar for the chosen zone, a warning when
 * the delivery deadline lands in the crop's lean period, and a rainfall
 * outlook that keeps working offline from its last saved copy.
 */
export function SeasonContextSection({ commitment, contractId }: { commitment: CommitmentDetail; contractId: string }) {
  const { t, intlLocale } = useI18n();
  const id = useId();
  const [choiceFor, setChoiceFor] = useState<{ contractId: string; choice: Choice }>(() => ({
    contractId,
    choice: readChoice(contractId),
  }));
  // Re-read the saved choice when the commitment changes, without an effect.
  const choice = choiceFor.contractId === contractId ? choiceFor.choice : readChoice(contractId);
  const choose = (next: Choice) => {
    writeChoice(contractId, next);
    setChoiceFor({ contractId, choice: next });
  };

  const monthName = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(intlLocale, { month: "short", timeZone: "UTC" });
    return (m: number) => fmt.format(new Date(Date.UTC(2026, m - 1, 1)));
  }, [intlLocale]);
  const months = (list: readonly number[]) =>
    list.length === 1 ? monthName(list[0]) : `${monthName(list[0])}–${monthName(list[list.length - 1])}`;
  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeZone: "Africa/Lagos" }),
    [intlLocale],
  );

  const zoneName = (zone: Zone) => t(`zone.${zone}` as TranslationKey);
  const cropName = (crop: Crop) => t(`crop.${crop}` as TranslationKey);

  return (
    <section className="season-section" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`}>{t("season.heading")}</h2>
      <p className="season-note">{t("season.intro")}</p>
      <div className="season-pickers">
        <label htmlFor={`${id}-zone`}>{t("season.zoneLabel")}</label>
        <select
          id={`${id}-zone`}
          value={choice.zone}
          onChange={(e) => {
            const zone = e.target.value as Zone | "";
            const crop = zone && choice.crop && CROP_CALENDAR[zone][choice.crop] ? choice.crop : "";
            choose({ zone, crop });
          }}
        >
          <option value="">{t("season.choose")}</option>
          {ZONES.map((zone) => (
            <option key={zone} value={zone}>
              {t(`zoneOption.${zone}` as TranslationKey)}
            </option>
          ))}
        </select>
        <label htmlFor={`${id}-crop`}>{t("season.cropLabel")}</label>
        <select
          id={`${id}-crop`}
          value={choice.crop}
          disabled={!choice.zone}
          onChange={(e) => choose({ zone: choice.zone, crop: e.target.value as Crop | "" })}
        >
          <option value="">{t("season.choose")}</option>
          {choice.zone &&
            cropsForZone(choice.zone).map((crop) => (
              <option key={crop} value={crop}>
                {cropName(crop)}
              </option>
            ))}
        </select>
      </div>

      {choice.zone && choice.crop && (
        <CalendarSummary
          zone={choice.zone}
          crop={choice.crop}
          deliveryDeadline={commitment.delivery_deadline}
          zoneName={zoneName}
          cropName={cropName}
          months={months}
          formatDate={(secs) => dateFormatter.format(new Date(secs * 1000))}
        />
      )}
      {choice.zone && <ForecastSummaryView zone={choice.zone} />}

      <p className="season-note">
        {t("season.weatherBy")}{" "}
        <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">
          {t("season.openMeteo")}
        </a>{" "}
        {t("season.sources")}
      </p>
    </section>
  );
}

function CalendarSummary({
  zone,
  crop,
  deliveryDeadline,
  zoneName,
  cropName,
  months,
  formatDate,
}: {
  zone: Zone;
  crop: Crop;
  deliveryDeadline: string;
  zoneName: (zone: Zone) => string;
  cropName: (crop: Crop) => string;
  months: (list: readonly number[]) => string;
  formatDate: (secs: number) => string;
}) {
  const { t } = useI18n();
  const season = CROP_CALENDAR[zone][crop];
  if (!season) return null;
  const check = checkDeliveryDeadline(zone, crop, deliveryDeadline);
  const vars = { crop: cropName(crop), zone: zoneName(zone) };
  return (
    <>
      <p>
        {season.lean.length === 0
          ? t("season.calendarYearRound", vars)
          : t("season.calendar", { ...vars, plant: months(season.plant), harvest: months(season.harvest) })}
      </p>
      {check.kind === "lean" && (
        <p className="season-warning">
          {t("season.leanWarning", {
            ...vars,
            date: formatDate(Number(deliveryDeadline)),
            harvest: months(check.harvest),
          })}
        </p>
      )}
      {check.kind === "clear" && (
        <p>{t("season.deadlineClear", { ...vars, date: formatDate(Number(deliveryDeadline)) })}</p>
      )}
      {check.kind === "no-deadline" && <p>{t("season.noDeadline")}</p>}
    </>
  );
}

function ForecastSummaryView({ zone }: { zone: Zone }) {
  const { t, intlLocale } = useI18n();
  const [loaded, setLoaded] = useState<{ zone: Zone; state: ForecastState } | null>(null);
  const state: ForecastState = loaded?.zone === zone ? loaded.state : { kind: "loading" };

  useEffect(() => {
    let cancelled = false;
    loadForecast(zone)
      .then((result): ForecastState => ({ kind: "ready", result, stale: isForecastStale(result.forecast, Date.now()) }))
      .catch((err: unknown): ForecastState => ({
        kind: "unavailable",
        message: err instanceof Error ? err.message : String(err),
      }))
      .then((next) => {
        if (!cancelled) setLoaded({ zone, state: next });
      });
    return () => {
      cancelled = true;
    };
  }, [zone]);

  const number = new Intl.NumberFormat(intlLocale, { maximumFractionDigits: 1 });
  const savedAt = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeStyle: "short" });
  const dayFormat = new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "short", timeZone: "UTC" });

  return (
    <div className="season-forecast">
      <h3>{t("season.forecastHeading", { days: FORECAST_DAYS, place: ZONE_POINTS[zone].place })}</h3>
      <div role="status">
      {state.kind === "loading" && <p>{t("season.forecastLoading")}</p>}
      {state.kind === "unavailable" && <p>{t("season.forecastUnavailable", { message: state.message })}</p>}
      {state.kind === "ready" &&
        (() => {
          const { forecast, source } = state.result;
          const summary = summariseForecast(forecast.days);
          return (
            <>
              <p>
                {t("season.forecastSummary", {
                  total: number.format(summary.totalMm),
                  days: summary.days,
                  rainy: summary.rainyDays,
                })}
                {summary.wettest && summary.wettest.precipitationMm > 0 && (
                  <>
                    {" "}
                    {t("season.forecastWettest", {
                      date: dayFormat.format(new Date(`${summary.wettest.date}T00:00:00Z`)),
                      mm: number.format(summary.wettest.precipitationMm),
                    })}
                  </>
                )}
              </p>
              {source === "cache" && (
                <p className="season-note">
                  {t("season.forecastCached", { time: savedAt.format(new Date(forecast.fetchedAt)) })}
                  {state.stale && <> {t("season.forecastStale")}</>}
                </p>
              )}
            </>
          );
        })()}
      </div>
    </div>
  );
}
