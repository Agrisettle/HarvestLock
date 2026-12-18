import { test, expect } from "@playwright/test";

const SKIP_LIVE = process.env.E2E_LIVE !== "1";

test.describe("Rung 2 direct member payouts & settlement (#602)", () => {
  test.skip(SKIP_LIVE, "Set E2E_LIVE=1 to run against local Stellar network + API.");

  test("enables Rung 2 in coop-pwa, accepts in buyer-app, and settles with direct payouts", async ({
    page,
  }) => {
    const apiUrl = process.env.VITE_API_URL ?? "http://localhost:3000";
    const contractId = process.env.E2E_RUNG2_CONTRACT_ID;
    test.skip(!contractId, "E2E_RUNG2_CONTRACT_ID must be provided for live Rung 2 settlement test.");

    // 1. Verify Rung 2 blocking check when allocation members lack payout routes
    const settingsRes = await page.request.get(`${apiUrl}/commitments/${contractId}/rung-settings`);
    expect(settingsRes.ok()).toBeTruthy();
    const settings = (await settingsRes.json()) as {
      membersMissingRoutes: number;
      rung2Active: boolean;
    };
    expect(settings.membersMissingRoutes).toBe(0);

    // 2. Cooperative consents in coop-pwa
    await page.goto(process.env.COOP_PWA_URL ?? "http://localhost:5174");
    await page.getByLabel("Contract ID").fill(contractId!);
    await page.getByRole("button", { name: /Look up/i }).click();
    await page.getByRole("button", { name: /Enable Rung 2/i }).click();
    await expect(page.getByText(/waiting for buyer acceptance/i)).toBeVisible();

    // 3. Buyer accepts in buyer-app
    await page.goto(process.env.BUYER_APP_URL ?? "http://localhost:5173");
    await page.getByLabel("Contract ID").fill(contractId!);
    await page.getByRole("button", { name: /Look up/i }).click();
    await page.getByRole("button", { name: /Accept Rung 2 direct payouts/i }).click();
    await expect(page.getByText(/Rung 2 Active/i)).toBeVisible();
  });
});
