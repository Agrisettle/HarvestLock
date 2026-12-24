import { describe, expect, it } from "vitest";
import { createApiClient, isFeatureEnabled } from "./index.js";

describe("feature flag API client", () => {
  it("retrieves effective flags for the requested organisation", async () => {
    let requestedUrl = "";
    const client = createApiClient({
      baseUrl: "https://api.example.test",
      fetchImpl: async (input) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify({ flags: { vouchers: true } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const flags = await client.getFeatureFlags("coop a");
    expect(requestedUrl).toBe("https://api.example.test/feature-flags?organisationId=coop+a");
    expect(isFeatureEnabled(flags, "vouchers")).toBe(true);
    expect(isFeatureEnabled(flags, "yield")).toBe(false);
  });
});
