import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * CI guard for #562: fails the build if any non-English locale catalog is
 * missing a key present in en.json, or has a mismatched {placeholder} set
 * for a key it does carry. Mirrors the checks in src/i18n/i18n.test.tsx so
 * a catalog regression is caught whether or not vitest ran.
 */
const i18nDir = join(import.meta.dirname, "..", "src", "i18n");
const locales = ["yo", "ha", "ig"];

async function loadJson(name) {
  const text = await readFile(join(i18nDir, `${name}.json`), "utf8");
  return JSON.parse(text);
}

function placeholders(value) {
  return new Set([...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]));
}

function setsEqual(a, b) {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

const en = await loadJson("en");
const englishKeys = Object.keys(en);

let failed = false;

for (const locale of locales) {
  const catalog = await loadJson(locale);
  const localeKeys = new Set(Object.keys(catalog));
  const missing = englishKeys.filter((key) => !localeKeys.has(key));
  const extra = Object.keys(catalog).filter((key) => !(key in en));
  const badPlaceholders = englishKeys
    .filter((key) => key in catalog)
    .filter((key) => !setsEqual(placeholders(en[key]), placeholders(catalog[key])));

  if (missing.length > 0) {
    failed = true;
    console.error(`${locale}.json is missing ${missing.length} key(s):\n  ${missing.join("\n  ")}`);
  }
  if (extra.length > 0) {
    failed = true;
    console.error(`${locale}.json has ${extra.length} key(s) not present in en.json:\n  ${extra.join("\n  ")}`);
  }
  if (badPlaceholders.length > 0) {
    failed = true;
    console.error(
      `${locale}.json has ${badPlaceholders.length} key(s) with a mismatched {placeholder} set:\n  ${badPlaceholders.join("\n  ")}`,
    );
  }
  if (missing.length === 0 && extra.length === 0 && badPlaceholders.length === 0) {
    console.log(`${locale}.json: ${englishKeys.length}/${englishKeys.length} keys, placeholders match.`);
  }
}

if (failed) {
  console.error("\ni18n coverage check failed.");
  process.exit(1);
}

console.log("\ni18n coverage check passed: 100% key coverage in all locales.");
