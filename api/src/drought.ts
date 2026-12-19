/**
 * Regional drought exposure using CHIRPS rainfall anomaly data (issue #573).
 * Source: UCSB Climate Hazards Center CHIRPS v2.0 (CC0 / Public Domain).
 */

export type DroughtRiskLevel = "low" | "moderate" | "high" | "severe";

export interface RainfallAnomaly {
  regionCode: string;
  regionName: string;
  period: string;
  rainfallMm: number;
  baselineMm: number;
  anomalyPct: number;
}

export interface CommitmentLocation {
  contractId: string;
  regionCode: string;
  cooperative: string;
  buyer: string;
  totalAmountStroops: string;
}

export interface DroughtExposureItem extends CommitmentLocation {
  regionName: string;
  period: string;
  anomalyPct: number;
  risk: DroughtRiskLevel;
  alert: boolean;
}

export function computeAnomalyPct(rainfallMm: number, baselineMm: number): number {
  if (baselineMm <= 0) return 0;
  return Number((((rainfallMm - baselineMm) / baselineMm) * 100).toFixed(2));
}

export function classifyDroughtRisk(anomalyPct: number, alertThresholdPct = -25): { risk: DroughtRiskLevel; alert: boolean } {
  let risk: DroughtRiskLevel = "low";
  if (anomalyPct <= -40) risk = "severe";
  else if (anomalyPct <= -25) risk = "high";
  else if (anomalyPct <= -10) risk = "moderate";
  return { risk, alert: anomalyPct <= alertThresholdPct };
}

/** Parses CHIRPS-style CSV rows: region_code,region_name,period,rainfall_mm,baseline_mm */
export function parseChirpsCsv(csv: string): RainfallAnomaly[] {
  const lines = csv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  const start = lines[0]!.toLowerCase().startsWith("region_code") ? 1 : 0;
  const out: RainfallAnomaly[] = [];
  for (let i = start; i < lines.length; i++) {
    const [regionCode, regionName, period, rainStr, baseStr] = lines[i]!.split(",").map((s) => s.trim());
    if (!regionCode || !regionName || !period) continue;
    const rainfallMm = Number(rainStr);
    const baselineMm = Number(baseStr);
    if (!Number.isFinite(rainfallMm) || !Number.isFinite(baselineMm) || baselineMm <= 0) continue;
    out.push({
      regionCode,
      regionName,
      period,
      rainfallMm,
      baselineMm,
      anomalyPct: computeAnomalyPct(rainfallMm, baselineMm),
    });
  }
  return out;
}

export function evaluateDroughtExposure(
  commitments: CommitmentLocation[],
  anomalies: RainfallAnomaly[],
  alertThresholdPct = -25,
): { exposure: DroughtExposureItem[]; alerts: DroughtExposureItem[] } {
  const latestByRegion = new Map<string, RainfallAnomaly>();
  for (const a of anomalies) {
    const prev = latestByRegion.get(a.regionCode);
    if (!prev || a.period >= prev.period) latestByRegion.set(a.regionCode, a);
  }

  const exposure: DroughtExposureItem[] = [];
  for (const c of commitments) {
    const a = latestByRegion.get(c.regionCode);
    if (!a) continue;
    const { risk, alert } = classifyDroughtRisk(a.anomalyPct, alertThresholdPct);
    exposure.push({
      ...c,
      regionName: a.regionName,
      period: a.period,
      anomalyPct: a.anomalyPct,
      risk,
      alert,
    });
  }
  return { exposure, alerts: exposure.filter((e) => e.alert) };
}
