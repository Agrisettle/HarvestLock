import { readFile } from "node:fs/promises";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { join } from "node:path";

/**
 * #563: a performance budget for the dashboard's *initial* load (index.html),
 * not the whole dist/ output -- claim.html is a separate, intentionally tiny
 * entry (#520) and isn't part of this budget. scripts/check-bundle-size.mjs
 * still enforces a 512 KiB ceiling across every JS file in dist/assets as a
 * coarser backstop; this script is the field-conditions budget from the
 * issue: initial JS under 120 KiB gzipped, plus CSS and total first-load
 * budgets, sized for a low-end Android phone on a 2G/slow-3G link.
 */
const gzipAsync = promisify(gzip);
const distDir = join(import.meta.dirname, "..", "dist");

const BUDGETS = {
  jsBytes: 120 * 1024,
  cssBytes: 40 * 1024,
  totalBytes: 170 * 1024,
};

let indexHtml;
try {
  indexHtml = await readFile(join(distDir, "index.html"), "utf8");
} catch {
  console.error("Bundle budget check failed: dist/index.html is missing. Run the production build first.");
  process.exit(1);
}

function extractAssetPaths(html, tagPattern) {
  return [...html.matchAll(tagPattern)].map((match) => match[1]).filter((src) => src.endsWith(".js") || src.endsWith(".css"));
}

// Matches the built asset paths index.html actually references for its
// initial load: <script type="module" src="...">, <link rel="modulepreload"
// href="...">, and <link rel="stylesheet" href="...">. That's everything the
// browser fetches before first paint/interactive for this entry point.
const scriptSrcs = extractAssetPaths(indexHtml, /<script[^>]+(?:src)="([^"]+)"/g);
const linkHrefs = extractAssetPaths(indexHtml, /<link[^>]+(?:href)="([^"]+)"/g);
const assetPaths = [...new Set([...scriptSrcs, ...linkHrefs])];

if (assetPaths.length === 0) {
  console.error("Bundle budget check failed: no script/link assets found in dist/index.html.");
  process.exit(1);
}

async function gzipSize(relativePath) {
  // index.html references assets with a base prefix (e.g. "/coop/assets/..")
  // in combined deployments; dist/ is always the build root regardless.
  const relative = relativePath.replace(/^\/+/, "").replace(/^(coop|HarvestLock\/coop)\//, "");
  const contents = await readFile(join(distDir, relative));
  return (await gzipAsync(contents)).byteLength;
}

const sizes = await Promise.all(
  assetPaths.map(async (path) => ({ path, bytes: await gzipSize(path), kind: path.endsWith(".css") ? "css" : "js" }),
  ),
);

const jsBytes = sizes.filter((a) => a.kind === "js").reduce((sum, a) => sum + a.bytes, 0);
const cssBytes = sizes.filter((a) => a.kind === "css").reduce((sum, a) => sum + a.bytes, 0);
const totalBytes = jsBytes + cssBytes;

for (const asset of sizes) {
  console.log(`${asset.path}: ${(asset.bytes / 1024).toFixed(1)} KiB gzip`);
}
console.log(`\nInitial JS:    ${(jsBytes / 1024).toFixed(1)} / ${(BUDGETS.jsBytes / 1024).toFixed(0)} KiB gzip`);
console.log(`Initial CSS:   ${(cssBytes / 1024).toFixed(1)} / ${(BUDGETS.cssBytes / 1024).toFixed(0)} KiB gzip`);
console.log(`Initial total: ${(totalBytes / 1024).toFixed(1)} / ${(BUDGETS.totalBytes / 1024).toFixed(0)} KiB gzip`);

let failed = false;
if (jsBytes > BUDGETS.jsBytes) {
  console.error(`\nInitial JS budget exceeded: ${(jsBytes / 1024).toFixed(1)} KiB > ${(BUDGETS.jsBytes / 1024).toFixed(0)} KiB.`);
  failed = true;
}
if (cssBytes > BUDGETS.cssBytes) {
  console.error(`\nInitial CSS budget exceeded: ${(cssBytes / 1024).toFixed(1)} KiB > ${(BUDGETS.cssBytes / 1024).toFixed(0)} KiB.`);
  failed = true;
}
if (totalBytes > BUDGETS.totalBytes) {
  console.error(`\nInitial total budget exceeded: ${(totalBytes / 1024).toFixed(1)} KiB > ${(BUDGETS.totalBytes / 1024).toFixed(0)} KiB.`);
  failed = true;
}

if (failed) process.exit(1);
console.log("\nBundle budget check passed.");
