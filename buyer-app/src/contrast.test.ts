import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Read from disk: Vitest replaces imported CSS with an empty string.
const css = readFileSync("src/index.css", "utf8");

/**
 * WCAG AA contrast for the colours DisputeSection and ReassignBuyerSection render, worked out from
 * the tokens in index.css. axe can't check this in jsdom (see a11y.ts), so a
 * token change that drops a pair below the minimum fails here instead.
 */
function token(name: string): string {
  const value = new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`).exec(css)?.[1];
  if (!value) throw new Error(`No --${name} in index.css`);
  return value;
}

/** The value `selector` sets for `property`, with a `var(--token)` resolved. */
function declared(selector: string, property: string): string {
  const start = css.indexOf(`\n${selector} {`);
  if (start === -1) throw new Error(`No ${selector} rule in index.css`);
  const body = css.slice(start, css.indexOf("}", start));
  const value = new RegExp(`\\n\\s*${property}:[^;]*?(?:var\\(--([\\w-]+)\\)|(#[0-9a-f]{6}));`).exec(body);
  if (!value) throw new Error(`No ${property} colour in ${selector}`);
  return value[2] ?? token(value[1]!);
}

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** `top` painted over `under` at the given opacity. */
function blend(top: string, under: string, alpha: number): string {
  const base = channels(under);
  return `#${channels(top)
    .map((c, i) => Math.round(c * alpha + base[i]! * (1 - alpha)).toString(16).padStart(2, "0"))
    .join("")}`;
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Minimums from WCAG 2.1: 1.4.3 for normal-size text, 1.4.11 for controls. */
const TEXT = 4.5;
const CONTROL = 3;

const card = token("void-raised");
const errorBanner = blend(token("signal"), card, 0.12);

describe("DisputeSection contrast (#78)", () => {
  it.each([
    ["action button text", declared(".action-button.secondary", "color"), card, TEXT],
    ["action button text on focus and hover", token("gold-bright"), card, TEXT],
    ["action button outline", declared(".action-button.secondary", "border"), card, CONTROL],
    ["status text", declared(".cancel-status", "color"), card, TEXT],
    ["error banner text", declared(".error-banner", "color"), errorBanner, TEXT],
    ["error banner border", declared(".error-banner", "border"), card, CONTROL],
    ["focus ring", declared(":focus-visible", "outline"), card, CONTROL],
  ])("%s", (_pair, foreground, background, minimum) => {
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(minimum);
  });
});

describe("ReassignBuyerSection contrast (#80)", () => {
  it.each([
    ["form label", declared(".reassign-form label", "color"), card, TEXT],
    ["address field text", declared(".reassign-form input", "color"), declared(".reassign-form input", "background"), TEXT],
    ["address field placeholder", declared(".reassign-form input::placeholder", "color"), declared(".reassign-form input", "background"), TEXT],
    ["address field outline", declared(".reassign-form input", "border"), card, CONTROL],
  ])("%s", (_pair, foreground, background, minimum) => {
    expect(contrast(foreground, background)).toBeGreaterThanOrEqual(minimum);
  });
});
