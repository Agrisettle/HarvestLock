import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const specPath = join(root, "api", "openapi.yaml");
const outPath = join(root, "packages", "api-client", "src", "generated.ts");

const spec = readFileSync(specPath, "utf8");

export function extractOperations(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const ops = [];
  let inPaths = false;
  let currentPath = null;
  let currentMethod = null;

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
      currentPath = pathMatch[1];
      currentMethod = null;
      continue;
    }
    const methodMatch = /^    (get|post|put|patch|delete):\s*$/.exec(line);
    if (methodMatch && currentPath) {
      currentMethod = methodMatch[1].toUpperCase();
      continue;
    }
    const opMatch = /^      operationId:\s*(\S+)\s*$/.exec(line);
    if (opMatch && currentPath && currentMethod) {
      ops.push({ operationId: opMatch[1], method: currentMethod, path: currentPath });
    }
  }
  return ops;
}

const operations = extractOperations(spec);
const generated = `/* Auto-generated from api/openapi.yaml by scripts/generate-api-client.mjs. Do not edit by hand. */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiOperation {
  operationId: string;
  method: HttpMethod;
  path: string;
}

export const API_OPERATIONS = ${JSON.stringify(operations, null, 2)} as const satisfies readonly ApiOperation[];

export type OperationId = (typeof API_OPERATIONS)[number]["operationId"];
`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, generated, "utf8");
console.log(`Generated ${operations.length} OpenAPI operations -> packages/api-client/src/generated.ts`);
