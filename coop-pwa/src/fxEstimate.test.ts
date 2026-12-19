/// <reference types="node" />
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fxScenario, FX_SCENARIO_MAX_MOVE, FX_SCENARIO_MIN_MOVE, FX_SCENARIO_MOVES } from "./fxEstimate";

const here = dirname(fileURLToPath(import.meta.url));

describe("fxEstimate.ts (coop-pwa copy)", () => {
  // Until shared workspace packages exist (#584), coop-pwa carries a copy of
  // buyer-app's module. This keeps the two from drifting: change one, and
  // this fails until the other matches. buyer-app's fxEstimate.test.ts
  // covers the math itself.
  it("is byte-for-byte the same as buyer-app/src/fxEstimate.ts", () => {
    const normalise = (s: string) => s.replace(/\r\n/g, "\n");
    const ours = normalise(readFileSync(join(here, "fxEstimate.ts"), "utf8"));
    const buyers = normalise(readFileSync(join(here, "..", "..", "buyer-app", "src", "fxEstimate.ts"), "utf8"));
    expect(ours).toBe(buyers);
  });

  it("keeps the cooperative's naira amount fixed at every move, extremes included", () => {
    for (const move of [FX_SCENARIO_MIN_MOVE, ...FX_SCENARIO_MOVES, FX_SCENARIO_MAX_MOVE]) {
      const s = fxScenario(10_000_000_000_000n, 66_700_000_000n, move, { escrowed: 6_500_000_000n });
      expect(s.owedDenominated).toBe(10_000_000_000_000n);
    }
  });
});
