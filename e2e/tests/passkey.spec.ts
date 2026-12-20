import { test, expect } from "@playwright/test";
import { APP_ORIGINS, LIVE } from "./helpers/env";

test("a platform credential provisions a testnet cooperative in under two minutes", async ({ page, browserName }) => {
  test.skip(!LIVE || !process.env.VITE_PASSKEY_SPONSOR || browserName !== "chromium",
    "Requires Chromium, E2E_LIVE=1 and a configured testnet sponsor");
  test.setTimeout(120_000);
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  const { authenticatorId } = await session.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol:"ctap2", transport:"internal", hasResidentKey:true,
      hasUserVerification:true, isUserVerified:true, automaticPresenceSimulation:true },
  });
  try {
    await page.goto(APP_ORIGINS["coop-pwa"]);
    await page.getByRole("button",{name:"Create testnet passkey account"}).click();
    const field = page.getByLabel("Cooperative address for new testnet commitments");
    await expect(field).toHaveValue(/^C[A-Z2-7]{55}$/, {timeout:100_000});
    const address = await field.inputValue();
    const { credentials } = await session.send("WebAuthn.getCredentials",{authenticatorId});
    expect(credentials).toHaveLength(1);
    await page.reload();
    await expect(field).toHaveValue(address);
  } finally { await session.send("WebAuthn.removeVirtualAuthenticator",{authenticatorId}); }
});

test("buyer passkey smart wallet provisions and persists across reload", async ({ page, browserName }) => {
  test.skip(!LIVE || !process.env.VITE_PASSKEY_SPONSOR || browserName !== "chromium",
    "Requires Chromium, E2E_LIVE=1 and a configured testnet sponsor");
  test.setTimeout(120_000);
  const session = await page.context().newCDPSession(page);
  await session.send("WebAuthn.enable");
  const { authenticatorId } = await session.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  try {
    await page.goto(APP_ORIGINS["buyer-app"]);
    await page.getByRole("button", { name: "Create passkey smart wallet" }).click();
    await expect(page.locator(".wallet-address")).toBeVisible({ timeout: 100_000 });
    const { credentials } = await session.send("WebAuthn.getCredentials", { authenticatorId });
    expect(credentials).toHaveLength(1);
    await page.reload();
    await expect(page.locator(".wallet-address")).toBeVisible();
  } finally { await session.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }); }
});
