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

/** How much of the accent a tint (`--ygg-selected`) lays over what lies behind it. */
function alpha(name: string): number {
  const share = /^color-mix\(in srgb, var\(--ygg-signal-600\) (\d+)%, transparent\)$/.exec(
    declarations.get(name) ?? "",
  );
  if (!share) throw new Error(`--ygg-${name} is not a tint of the accent`);
  return Number(share[1]) / 100;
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
      // signal-600 is link and current-page text as well as an indicator.
      for (const fg of ["fg", "fg-muted", "signal-600", ...statuses.map((s) => `${s}-fg`)])
        pairs.push([fg, bg]);
    }
    for (const bg of ["signal-600", "signal-700", "signal-800", "error-fg"])
      pairs.push(["on-fill", bg]);
    pairs.push(["signal-700", "signal-50"]);
    pairs.push(["signal-900", "signal-50"]);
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

  test("the selected tint carries its text at 4.5:1 and its line at 3:1", () => {
    for (const bg of surfaces) {
      const tint = over(c("signal-600"), alpha("selected"), c(bg));
      const hovered = over(c("signal-600"), alpha("selected-hover"), c(bg));
      // A chosen row keeps its own text colours, the muted ones too.
      for (const fg of ["fg", "fg-muted", "selected-fg", "error-fg", "model-fg"])
        expect(contrast(c(fg), tint), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c("selected-fg"), hovered), `hovered on ${bg}`).toBeGreaterThanOrEqual(4.5);
      for (const ground of [tint, hovered, c(bg)])
        expect(contrast(c("signal-600"), ground), `line on ${bg}`).toBeGreaterThanOrEqual(3);
    }
    // A slider's fill on its track, and the tick in a checked box.
    expect(contrast(c("signal-600"), c("ink-300")), "fill on track").toBeGreaterThanOrEqual(3);
    expect(contrast(c("surface"), c("signal-600")), "tick").toBeGreaterThanOrEqual(4.5);
  });

  test("control boundaries and indicators are at least 3:1", () => {
    for (const bg of ["surface", "canvas"]) {
      expect(contrast(c("line-strong"), c(bg)), `line-strong on ${bg}`).toBeGreaterThanOrEqual(3);
      expect(contrast(c("signal-600"), c(bg)), `signal-600 on ${bg}`).toBeGreaterThanOrEqual(3);
      // The warning icon often stands alone.
      expect(contrast(c("warn"), c(bg)), `warn on ${bg}`).toBeGreaterThanOrEqual(3);
    }
  });

  test("a bar's fill against its track, and the lowest heat-map step, are at least 3:1 (WCAG 1.4.11)", () => {
    // The track itself carries nothing (the value is beside it or announced): the fill must show on it.
    for (const fill of ["signal-600", "warn", "error"]) {
      expect(contrast(c(fill), c("track")), `${fill} on track`).toBeGreaterThanOrEqual(3);
    }
    // The console's weekly heat map, drawn on a panel, starts its ramp at ink-500.
    expect(contrast(c("ink-500"), c("surface")), "ink-500 on surface").toBeGreaterThanOrEqual(3);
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

test("the accent and the done green stay apart", () => {
  // The One Job Rule: selected (signal) and done (ok) are both green, so their hues must differ.
  const hue = (name: string, theme: Theme) => {
    const [r, g, b] = rgb(name, theme).map((v) => v / 255) as Rgb;
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    const h = max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  };
  for (const theme of themes) {
    expect(hue("signal-600", theme) - hue("ok-fg", theme), theme).toBeGreaterThanOrEqual(25);
  }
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
