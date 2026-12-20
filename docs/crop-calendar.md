# Crop calendar and rainfall outlook (coop-pwa, issue #578)

`coop-pwa` shows seasonal context next to a commitment's deadlines, so a
cooperative can judge whether a delivery date is realistic before
accepting. This file records where that data comes from, what it is good
for, and how to replace it.

## What the cooperative sees

- **Typical crop calendar** for the chosen zone and crop: planting months
  and harvest months.
- **Lean-period warning** when the commitment's `delivery_deadline` (read
  in West Africa Time, UTC+1) falls in the crop's lean period. Here a lean
  period means the months before the crop's main harvest, when last
  season's stock is lowest and new grain isn't in yet: the hardest time
  to source the contracted quantity.
- **Rainfall outlook** for the next 16 days near the zone's
  representative town, with the total, rainy days (at least 1 mm, the WMO
  convention) and the wettest day.

Commitments record no crop or location (neither the contract nor the API
has a field for either), so the cooperative chooses both. The choice is
kept in `localStorage` per commitment, on that device only. If a crop or
location field is ever added to commitments, read it there instead.

## Crop calendar: `coop-pwa/src/cropCalendar.ts`

**Source.** An indicative summary of two public references for Nigeria:

- FAO GIEWS country brief, crop calendar for Nigeria
  (<https://www.fao.org/giews/countrybrief/country.jsp?code=NGA>).
- FEWS NET Nigeria seasonal calendar
  (<https://fews.net/west-africa/nigeria>), used for the lean seasons.

Neither publishes this table: it is a hand summary at month granularity
for three broad zones (North, Middle Belt, South), main season only.
Treat it as "typical", which is how the UI labels it. Real planting and
harvest move by weeks with the rains, and differ by LGA and variety. The
second maize season in the south is not listed.

**Licence.** The table is facts summarised by hand, not a copy of either
dataset. FAO material is CC BY-NC-SA 3.0 IGO; FEWS NET is US-government
funded and published for public use. If you replace the table with data
copied from either, check its licence and credit it in the UI.

**Replacing it.** Keep the `CROP_CALENDAR` shape (`plant`, `harvest`,
`lean` as month numbers, 1–12) and the tests in `cropCalendar.test.ts`
pass unchanged: they check structure (valid months, no lean month inside
the harvest), not the specific values. Partner-validated calendars from
cooperatives are the best replacement. Add zones by extending `ZONES`,
`ZONE_POINTS` and the `zone.*`/`zoneOption.*` keys in `i18n/en.json`.

## Rainfall outlook: `coop-pwa/src/forecast.ts`

**Source.** Open-Meteo's forecast API
(<https://open-meteo.com/en/docs>), `daily=precipitation_sum`,
`forecast_days=16`, `timezone=Africa/Lagos`. Free, no key and no account.

**Licence.** Open-Meteo data is CC BY 4.0. The section shows "Weather
data by Open-Meteo.com" with a link, which is the attribution the licence
asks for. The free API is for non-commercial use; a commercial
deployment needs an Open-Meteo API plan (or another provider) and the
endpoint in `FORECAST_ENDPOINT` changed to match.

**Privacy.** The browser calls Open-Meteo directly, sending only the
zone's representative point from `ZONE_POINTS` (Kano, Abuja or Ibadan),
never a farm's, a member's or the device's location. `vercel.json`'s
`/coop` Content-Security-Policy allows `https://api.open-meteo.com` in
`connect-src` for this, and nothing else new.

**Offline.** Every successful read is saved in `localStorage` under
`harvestlock.forecast.<zone>`. When the live read fails for any reason
(offline, a timeout after 10 s, an HTTP error, an unexpected body), the
last saved copy is shown with the time it was saved, flagged once it is
more than a day old. With nothing saved, the section says so and asks
for one visit while online. The calendar and the lean-period warning
need no network at all.

**Not a seasonal forecast.** 16 days is the horizon of a weather
forecast, not a seasonal outlook. A seasonal rainfall signal (for
example NiMet's Seasonal Climate Prediction, or the rainfall anomalies
#573 plans to ingest) would be a better guide for deadlines months away;
this is the free, keyless part that works today.
