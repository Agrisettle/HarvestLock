import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import config from "../capacitor.config";

describe("Capacitor Android config (#623)", () => {
  it("wraps the same built PWA bundle with a stable app id", () => {
    expect(config.appId).toBe("com.harvestlock.coop");
    expect(config.webDir).toBe("dist");
    expect(config.server?.androidScheme).toBe("https");
  });

  it("targets Android 8 (API 26) and above", () => {
    const gradle = readFileSync(resolve(process.cwd(), "android/variables.gradle"), "utf8");
    expect(gradle).toMatch(/minSdkVersion\s*=\s*26/);
  });
});
