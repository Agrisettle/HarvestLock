import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const apiDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(apiDir, "..");
const openapiYaml = readFileSync(join(apiDir, "openapi.yaml"), "utf8");
const serverSource = readFileSync(join(apiDir, "src/server.ts"), "utf8");
const generatedSource = readFileSync(join(repoRoot, "packages/api-client/src/generated.ts"), "utf8");

interface ApiOperation {
  operationId: string;
  method: string;
  path: string;
}

function extractOperations(yamlText: string): ApiOperation[] {
  const lines = yamlText.split(/\r?\n/);
  const ops: ApiOperation[] = [];
  let inPaths = false;
  let currentPath: string | null = null;
  let currentMethod: string | null = null;

  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths && /^[a-zA-Z0-9_-]+:/.test(line)) {
      inPaths = false;
      continue;
    }
    if (!inPaths) continue;

    const pathMatch = /^  (\/[^:]+):\s*$/.exec(line);
    if (pathMatch) {
      currentPath = pathMatch[1]!;
      currentMethod = null;
      continue;
    }
    const methodMatch = /^    (get|post|put|patch|delete):\s*$/.exec(line);
    if (methodMatch && currentPath) {
      currentMethod = methodMatch[1]!.toUpperCase();
      continue;
    }
    const opMatch = /^      operationId:\s*(\S+)\s*$/.exec(line);
    if (opMatch && currentPath && currentMethod) {
      ops.push({ operationId: opMatch[1]!, method: currentMethod, path: currentPath });
    }
  }
  return ops;
}

describe("OpenAPI conformance & generated client (issue #583)", () => {
  it("keeps packages/api-client/src/generated.ts in sync with api/openapi.yaml", () => {
    const match = /export const API_OPERATIONS = (\[[\s\S]*?\]) as const/.exec(generatedSource);
    expect(match).not.toBeNull();
    const generatedOps = JSON.parse(match![1]!) as ApiOperation[];
    expect(generatedOps).toEqual(extractOperations(openapiYaml));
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
