import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { extractOperations } from "../../scripts/generate-api-client.mjs";
import { API_OPERATIONS } from "../../packages/api-client/src/generated.js";

const apiDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const openapiYaml = readFileSync(join(apiDir, "openapi.yaml"), "utf8");
const serverSource = readFileSync(join(apiDir, "src/server.ts"), "utf8");

describe("OpenAPI conformance & generated client (issue #583)", () => {
  it("keeps packages/api-client/src/generated.ts in sync with api/openapi.yaml", () => {
    const parsed = extractOperations(openapiYaml);
    expect(API_OPERATIONS).toEqual(parsed);
  });

  it("documents core commitment and transaction routes from server.ts in openapi.yaml", () => {
    const ops = extractOperations(openapiYaml);
    const has = (method: string, path: string) => ops.some((o) => o.method === method && o.path === path);

    expect(serverSource).toContain('"/health"');
    expect(has("GET", "/health")).toBe(true);
    expect(has("GET", "/commitments")).toBe(true);
    expect(has("GET", "/commitments/{contractId}")).toBe(true);
    expect(has("POST", "/commitments/deploy")).toBe(true);
    expect(has("POST", "/transactions/submit")).toBe(true);
  });
});
