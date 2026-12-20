import { test, expect } from "@playwright/test";
import { LIVE, SKIP_REASON } from "./helpers/env";
import { apiRequest } from "./helpers/api";

/**
 * Issue #533 acceptance criterion: intake of 50 bags fully offline, then
 * sync, produces one lot, verified against the real API and Postgres.
 */
test.skip(!LIVE, SKIP_REASON);

test("intakes 50 bags offline and syncs them into one lot", async ({ page, context }) => {
  const crop = `Maize-Offline-${Date.now()}`;
  await page.goto("/");
  await page.getByRole("button", { name: "Offline intake" }).click();
  await expect(page.getByRole("heading", { name: "Record lot intake" })).toBeVisible();

  await context.setOffline(true);

  await page.locator("#intake-crop").fill(crop);
  await page.locator("#intake-grade").fill("1");
  await page.locator("#intake-moisture").fill("13.5");
  await page.locator("#intake-bag-weights").fill(Array.from({ length: 50 }, () => "50").join("\n"));
  await expect(page.getByText("50 bags · 2500.00 kg")).toBeVisible();

  await page.getByRole("button", { name: "Queue intake" }).click();
  await expect(page.getByText("Queued intakes (1)")).toBeVisible();
  await expect(page.getByText(/No connection/)).toBeVisible();

  await context.setOffline(false);
  await page.getByRole("button", { name: "Sync queued intakes" }).click();
  await expect(page.getByText(/Synced 1 lot: LOT-/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Queued intakes (0)")).toBeVisible();

  const lots = await apiRequest<Array<{ crop: string; weightKg: number; bagCount: number }>>(
    `/v1/lots?crop=${encodeURIComponent(crop)}`,
  );
  expect(lots).toHaveLength(1);
  expect(lots[0]).toMatchObject({ crop, weightKg: 2500, bagCount: 50 });
});
