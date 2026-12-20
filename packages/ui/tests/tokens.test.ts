// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { LABEL_PALETTE, nextLabelColor } from "../src/palette.ts";

// Resolves every colour token in tokens.css to its light and dark value, then checks the pairs the
// components use against WCAG 2.2 AA: 4.5:1 for text, 3:1 for borders, indicators and focus rings.

type Theme = "light" | "dark";
type Rgb = [number, number, number];

const css = readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8");
const start = css.indexOf("[data-theme] {");
const rootBlock = css.slice(start, css.indexOf("}", start));
const declarations = new Map(
  [...rootBlock.matchAll(/--ygg-([\w-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? "", m[2] ?? ""]),
);

function resolve(name: string, theme: Theme): string {
  const value = declarations.get(name);
  if (value === undefined) throw new Error(`unknown token --ygg-${name}`);
  const ref = /^var\(--ygg-([\w-]+)\)$/.exec(value);
  if (ref) return resolve(ref[1] ?? "", theme);
  const pair = /^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/.exec(value);
  if (pair) return (theme === "light" ? pair[1] : pair[2]) ?? "";
  if (/^#[0-9a-f]{6}$/.test(value)) return value;
  throw new Error(`--ygg-${name} is not a colour: ${value}`);
}

function rgb(name: string, theme: Theme): Rgb {
  const hex = resolve(name, theme);
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

/** `top` at `alpha` over `bottom`, as `bg-ok/10` renders on a surface. */
function over(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return top.map((c, i) => c * alpha + (bottom[i] ?? 0) * (1 - alpha)) as Rgb;
}

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const themes: Theme[] = ["light", "dark"];
const surfaces = ["surface", "canvas", "subtle"];
const statuses = ["ok", "warn", "error", "info", "model"];

describe.each(themes)("%s theme", (theme) => {
  const c = (name: string) => rgb(name, theme);

  test("text on surfaces is at least 4.5:1", () => {
    const pairs: Array<[string, string]> = [];
    for (const bg of surfaces) {
      for (const fg of ["fg", "fg-muted", ...statuses.map((s) => `${s}-fg`)]) pairs.push([fg, bg]);
    }
    for (const bg of ["signal-600", "signal-700", "signal-800", "error-fg"])
      pairs.push(["on-fill", bg]);
    pairs.push(["signal-700", "signal-50"]);
    // Tooltips and the primary button: inverted, the surface colour on the text colour.
    pairs.push(["surface", "fg"]);
    pairs.push(["surface", "ink-800"]);
    pairs.push(["surface", "ink-700"]);
    const failing = pairs
      .map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: contrast(c(fg), c(bg)) }))
      .filter((p) => p.ratio < 4.5);
    expect(failing).toEqual([]);
  });

  test("status badge text on its tint is at least 4.5:1", () => {
    for (const status of statuses) {
      const tint = over(c(status), 0.1, c("surface"));
      expect(contrast(c(`${status}-fg`), tint), status).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("control boundaries and indicators are at least 3:1", () => {
    for (const bg of ["surface", "canvas"]) {
      expect(contrast(c("line-strong"), c(bg)), `line-strong on ${bg}`).toBeGreaterThanOrEqual(3);
      expect(contrast(c("signal-600"), c(bg)), `signal-600 on ${bg}`).toBeGreaterThanOrEqual(3);
      // The warning icon often stands alone.
      expect(contrast(c("warn"), c(bg)), `warn on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });

  test("chart tracks and the lowest heat-map step are at least 3:1 (WCAG 1.4.11)", () => {
    for (const bg of ["surface", "canvas"]) {
      expect(contrast(c("track"), c(bg)), `track on ${bg}`).toBeGreaterThanOrEqual(3);
    }
    // The console's weekly heat map, drawn on a panel, starts its ramp at signal-400.
    expect(contrast(c("signal-400"), c("surface")), "signal-400 on surface").toBeGreaterThanOrEqual(
      3,
    );
  });

  test("the focus ring stands out from every surface", () => {
    expect(contrast(c("guide-amber"), c("focus-core"))).toBeGreaterThanOrEqual(3);
    for (const bg of surfaces) {
      const best = Math.max(contrast(c("guide-amber"), c(bg)), contrast(c("focus-core"), c(bg)));
      expect(best, bg).toBeGreaterThanOrEqual(3);
      // The 2 px outline alone, not only its 1 px core (WCAG 1.4.11).
      expect(contrast(c("focus-ring"), c(bg)), `focus-ring on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });
});

test("the viewer surface and the label palette do not change with the theme", () => {
  for (const name of ["ink-950", ...Array.from({ length: 12 }, (_, i) => `label-${i + 1}`)]) {
    expect(resolve(name, "light"), name).toBe(resolve(name, "dark"));
  }
});

test("LABEL_PALETTE matches the label tokens, in order", () => {
  expect(LABEL_PALETTE.map((color) => color.toLowerCase())).toEqual(
    Array.from({ length: 12 }, (_, i) => resolve(`label-${i + 1}`, "light")),
  );
  expect(nextLabelColor([])).toBe("#E5484D");
  expect(nextLabelColor(["#e5484d", "#FFB224"])).toBe("#0091FF");
  expect(nextLabelColor([...LABEL_PALETTE, "#000000"])).toBe("#0091FF");
});

test("touch screens get the comfortable density, compact subtrees included", () => {
  const touch = css.slice(css.indexOf("@media (pointer: coarse)"));
  expect(touch).toMatch(
    /:root,\s*\[data-theme\],\s*\[data-density="compact"\]\s*\{[^}]*--ygg-control-height: 2\.5rem/,
  );
});
