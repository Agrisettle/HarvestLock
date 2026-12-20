import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const __dirname = dirname(fileURLToPath(import.meta.url));
const portalRoot = resolve(__dirname, "..");
const repoRoot = resolve(portalRoot, "..");
const outDir = resolve(portalRoot, "src", "generated");
const outFile = resolve(outDir, "docsData.json");

function readUtf8(filePath) {
  return readFileSync(filePath, "utf8");
}

function parseOpenApi() {
  const raw = readUtf8(resolve(repoRoot, "api", "openapi.yaml"));
  const spec = YAML.parse(raw);
  const routes = [];
  const methods = ["get", "post", "put", "patch", "delete"];

  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of methods) {
      const op = pathItem[method];
      if (!op) continue;
      routes.push({
        id: `api-${method}-${path.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
        method: method.toUpperCase(),
        path,
        operationId: op.operationId ?? "",
        summary: op.summary ?? "",
        description: op.description ?? "",
        parameters: (op.parameters ?? []).map((p) => ({
          name: p.name ?? p.$ref?.split("/").pop() ?? "param",
          in: p.in ?? "path",
          required: Boolean(p.required),
          description: p.description ?? "",
        })),
        requestBody: op.requestBody
          ? {
              required: Boolean(op.requestBody.required),
              schemaRef:
                op.requestBody.content?.["application/json"]?.schema?.$ref?.split("/").pop() ??
                (op.requestBody.content?.["application/json"]?.schema ? "inline object" : ""),
              properties: Object.keys(
                op.requestBody.content?.["application/json"]?.schema?.properties ?? {},
              ),
            }
          : null,
        responses: Object.entries(op.responses ?? {}).map(([status, res]) => ({
          status,
          description: res?.description ?? res?.$ref?.split("/").pop() ?? "",
        })),
      });
    }
  }

  const schemas = Object.entries(spec.components?.schemas ?? {}).map(([name, schema]) => ({
    name,
    type: schema.type ?? "object",
    description: schema.description ?? "",
    required: schema.required ?? [],
    properties: Object.entries(schema.properties ?? {}).map(([propName, prop]) => ({
      name: propName,
      type: prop.type ?? (prop.$ref ? prop.$ref.split("/").pop() : "any"),
      description: prop.description ?? "",
    })),
  }));

  return {
    title: spec.info?.title ?? "HarvestLock API",
    version: spec.info?.version ?? "0.1.0",
    description: spec.info?.description ?? "",
    routes,
    schemas,
  };
}

function parseContractGlossary() {
  const md = readUtf8(resolve(repoRoot, "docs", "contract-glossary.md"));
  const statuses = [];
  const errors = [];

  for (const line of md.split(/\r?\n/)) {
    const statusMatch = /^\|\s*`([^`]+)`\s*\|\s*([^|]+)\|\s*([^|]+)\|$/.exec(line.trim());
    if (statusMatch && statusMatch[1] !== "Status") {
      statuses.push({
        name: statusMatch[1].trim(),
        description: statusMatch[2].trim(),
        final: statusMatch[3].trim(),
      });
      continue;
    }
    const errorMatch = /^\|\s*(\d+)\s*\|\s*`([^`]+)`\s*\|\s*([^|]+)\|$/.exec(line.trim());
    if (errorMatch) {
      errors.push({
        code: Number(errorMatch[1]),
        name: errorMatch[2].trim(),
        description: errorMatch[3].trim(),
      });
    }
  }

  return { statuses, errors };
}

function parseFirstPrWalkthrough() {
  const md = readUtf8(resolve(repoRoot, "docs", "first-pr-walkthrough.md"));
  const sections = [];
  let current = { title: "First PR Walkthrough", body: [] };

  for (const line of md.split(/\r?\n/)) {
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      if (current.body.length > 0) {
        sections.push({ title: current.title, body: current.body.join("\n").trim() });
      }
      current = { title: heading[1].trim(), body: [] };
    } else if (!line.startsWith("# ")) {
      current.body.push(line);
    }
  }
  if (current.body.length > 0) {
    sections.push({ title: current.title, body: current.body.join("\n").trim() });
  }
  return sections;
}

function detectContractsRepoDocs() {
  const candidates = [
    process.env.CONTRACTS_REPO_DIR,
    resolve(repoRoot, "..", "HarvestLock-Contracts"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const files = ["README.md", "HANDOFF.md", "docs/0002-interface-spec.md", "docs/events.md"];
    const found = [];
    for (const rel of files) {
      const full = resolve(dir, rel);
      if (existsSync(full)) {
        found.push({ path: rel, excerpt: readUtf8(full).slice(0, 1200) });
      }
    }
    if (found.length > 0) {
      return { source: "HarvestLock-Contracts checkout", files: found };
    }
  }
  return { source: "bundled contract specification", files: [] };
}

const CONTRACT_METHODS = [
  {
    name: "initialize",
    category: "Setup",
    auth: "None (one-shot on uninitialized instance)",
    signature: "(buyer, cooperative, warehouse_operator, token, total_amount, advance1_bps, advance2_bps, claim_window_secs, remainder_window_secs, delivery_deadline_secs, contracted_quantity, grade_price_bps, oracle_config)",
    description: "Initializes a deployed escrow contract instance with parties, schedule, grade-price multipliers, and optional Reflector oracle configuration. Moves state to Draft.",
  },
  {
    name: "lock",
    category: "Lifecycle",
    auth: "Buyer",
    signature: "()",
    description: "Transfers the initial advance deposit from the buyer into escrow and transitions the commitment from Draft to Locked.",
  },
  {
    name: "release_advance_1",
    category: "Advances",
    auth: "Buyer",
    signature: "()",
    description: "Opens the first advance tranche claim window and transitions state from Locked to Advance1Released.",
  },
  {
    name: "claim_advance_1",
    category: "Advances",
    auth: "Cooperative",
    signature: "()",
    description: "Transfers Advance 1 funds to the cooperative wallet before the claim window expires.",
  },
  {
    name: "reclaim_advance_1",
    category: "Advances",
    auth: "Buyer",
    signature: "()",
    description: "Reclaims Advance 1 back to the buyer after the claim window expires unclaimed.",
  },
  {
    name: "mark_checkpoint",
    category: "Lifecycle",
    auth: "Warehouse Operator",
    signature: "()",
    description: "Attests the mid-season warehouse checkpoint and transitions state to CheckpointPassed.",
  },
  {
    name: "release_advance_2",
    category: "Advances",
    auth: "Buyer",
    signature: "()",
    description: "Opens the second advance tranche claim window and transitions state to Advance2Released.",
  },
  {
    name: "claim_advance_2",
    category: "Advances",
    auth: "Cooperative",
    signature: "()",
    description: "Transfers Advance 2 funds to the cooperative wallet before the claim window expires.",
  },
  {
    name: "reclaim_advance_2",
    category: "Advances",
    auth: "Buyer",
    signature: "()",
    description: "Reclaims Advance 2 back to the buyer after the claim window expires unclaimed.",
  },
  {
    name: "ready_for_delivery",
    category: "Delivery & Settlement",
    auth: "Cooperative",
    signature: "()",
    description: "Signals the cooperative is ready to deliver and opens the buyer's remainder funding window (ReadyForDelivery).",
  },
  {
    name: "fund_remainder",
    category: "Delivery & Settlement",
    auth: "Buyer",
    signature: "()",
    description: "Transfers the remaining escrow balance from the buyer into the contract before the remainder window lapses.",
  },
  {
    name: "expire_remainder_window",
    category: "Delivery & Settlement",
    auth: "Cooperative",
    signature: "()",
    description: "Marks the buyer in Defaulted if the remainder funding window passed without funding.",
  },
  {
    name: "confirm_delivery",
    category: "Delivery & Settlement",
    auth: "Warehouse Operator",
    signature: "(delivered_quantity, grade_index)",
    description: "Records actual delivered quantity and grade index, computing settlement_bps and transitioning to Delivered.",
  },
  {
    name: "settle",
    category: "Delivery & Settlement",
    auth: "Permissionless (any signer pays fee)",
    signature: "()",
    description: "Computes final payouts (netting claimed advances, applying grade/quantity adjustments and FX resolution), distributes funds, and moves state to Settled.",
  },
  {
    name: "cancel",
    category: "Multi-party & Exceptions",
    auth: "Buyer + Cooperative (multi-sig)",
    signature: "()",
    description: "Unwinds an active pre-delivery commitment and returns escrowed funds to the buyer (Cancelled).",
  },
  {
    name: "reclaim_on_nondelivery",
    category: "Multi-party & Exceptions",
    auth: "Buyer",
    signature: "()",
    description: "Returns remaining escrowed funds to the buyer if the delivery deadline passes without delivery (Forfeited).",
  },
  {
    name: "reassign_buyer",
    category: "Multi-party & Exceptions",
    auth: "Current Buyer + Cooperative + New Buyer",
    signature: "(new_buyer)",
    description: "Novates the buyer position to a new KYB-verified buyer address.",
  },
  {
    name: "flag_dispute",
    category: "Disputes",
    auth: "Any Party (Buyer, Cooperative, or Warehouse Operator)",
    signature: "(flagger)",
    description: "Freezes the commitment into Disputed state, recording dispute_pre_status and opening the dispute timeout.",
  },
  {
    name: "resolve_dispute",
    category: "Disputes",
    auth: "Buyer + Cooperative + Warehouse Operator",
    signature: "()",
    description: "Unfreezes a Disputed commitment by three-party agreement and restores dispute_pre_status.",
  },
  {
    name: "expire_dispute_window",
    category: "Disputes",
    auth: "Permissionless",
    signature: "()",
    description: "Ends a dispute freeze once the dispute timeout has passed.",
  },
  {
    name: "set_allocation",
    category: "Transparency Ladder",
    auth: "Cooperative (pre-lock Draft only)",
    signature: "(members: Vec<AllocationMember>)",
    description: "Records privacy-preserving member allocation hashes (HMAC-SHA256) and basis-point shares on-chain.",
  },
  {
    name: "resolve_fx_shortfall",
    category: "FX Oracle",
    auth: "Permissionless",
    signature: "()",
    description: "Reads the configured Reflector oracle price and computes any FX shortfall or excess.",
  },
  {
    name: "fund_fx_shortfall",
    category: "FX Oracle",
    auth: "Buyer",
    signature: "()",
    description: "Deposits the calculated FX top-up into escrow before the FX shortfall deadline.",
  },
  {
    name: "expire_fx_shortfall",
    category: "FX Oracle",
    auth: "Cooperative",
    signature: "()",
    description: "Marks the commitment Defaulted if the buyer fails to fund the FX shortfall in time.",
  },
  {
    name: "get_status",
    category: "Queries (Read-Only)",
    auth: "Read-only simulation",
    signature: "() -> Status",
    description: "Returns the commitment's current Status enum variant.",
  },
  {
    name: "get_commitment",
    category: "Queries (Read-Only)",
    auth: "Read-only simulation",
    signature: "() -> Commitment",
    description: "Returns the full on-chain Commitment struct.",
  },
  {
    name: "get_allocation",
    category: "Queries (Read-Only)",
    auth: "Read-only simulation",
    signature: "() -> Vec<AllocationMember>",
    description: "Returns the recorded member_hash and share_bps allocation list (throws AllocationNotSet if unset).",
  },
  {
    name: "get_oracle_config",
    category: "Queries (Read-Only)",
    auth: "Read-only simulation",
    signature: "() -> Option<OracleConfig>",
    description: "Returns the Reflector oracle configuration, or null for plain deals.",
  },
  {
    name: "oracle_rate",
    category: "Queries (Read-Only)",
    auth: "Read-only simulation",
    signature: "() -> OracleRate",
    description: "Reads the latest price and timestamp from the configured Reflector oracle.",
  },
];

const openApi = parseOpenApi();
const glossary = parseContractGlossary();
const walkthrough = parseFirstPrWalkthrough();
const contractsRepo = detectContractsRepoDocs();

const payload = {
  generatedAt: new Date().toISOString(),
  openApi,
  glossary,
  walkthrough,
  contractMethods: CONTRACT_METHODS,
  contractsRepo,
};

mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, JSON.stringify(payload, null, 2) + "\n", "utf8");
console.log(
  `Generated docsData.json (${openApi.routes.length} API routes, ${CONTRACT_METHODS.length} contract methods, ${glossary.statuses.length} statuses, ${glossary.errors.length} errors)`,
);
