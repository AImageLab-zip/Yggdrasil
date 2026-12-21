/**
 * The link-preview picture (`public/og.png`, 1200 x 630): the site's headline beside a real VTK
 * rendering of the hero (`public/hero3d/`, made by `scripts/render3d/`), set in the site's own
 * face, with the full mark of `docs/brand/logo-full.svg` in the accent green. Drawn by headless Chromium from a local HTML file; nothing is fetched from elsewhere.
 *
 *   node scripts/og.ts [rendering.webp]
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const image = process.argv[2] ?? here("../public/hero3d/final-maxillo.webp");
const font = here(
  "../node_modules/@fontsource-variable/host-grotesk/files/host-grotesk-latin-wght-normal.woff2",
);
const out = here("../public/og.png");
// The full mark of the brand files, in the dark theme's accent green on the black card.
const brand = readFileSync(here("../../../docs/brand/logo-full.svg"), "utf8");
const tree = /<path[^>]*\sd="([^"]+)"/.exec(brand)?.[1];
const viewBox = /viewBox="([^"]+)"/.exec(brand)?.[1];
if (!tree || !viewBox) throw new Error("docs/brand/logo-full.svg has no path or no viewBox");

const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
@font-face { font-family: "Host Grotesk"; src: url("file://${font}") format("woff2"); font-weight: 100 900; }
html, body { margin: 0; width: 1200px; height: 630px; background: #000; color: #f2f3f6; overflow: hidden; }
body { display: grid; grid-template-columns: 520px 680px; font-family: "Host Grotesk", sans-serif; }
.copy { display: grid; align-content: space-between; padding: 56px 0 48px 64px; }
.name { display: flex; align-items: center; gap: 12px; margin: 0; font-size: 30px; font-weight: 700; letter-spacing: -0.02em; }
.name svg { width: 60px; height: 32px; fill: #36c9a1; }
h1 { margin: 0; font-size: 58px; font-weight: 600; line-height: 1.04; letter-spacing: -0.03em; }
.accent { color: #36c9a1; }
.sub { margin: 20px 0 0; color: #b1b6c1; font-size: 22px; line-height: 1.4; }
.credit { margin: 0; color: #8d93a0; font-size: 15px; line-height: 1.4; }
.render { width: 680px; height: 630px; object-fit: cover; object-position: 60% 50%; }
</style></head><body>
<div class="copy">
  <p class="name"><svg viewBox="${viewBox}"><path fill-rule="evenodd" d="${tree}"/></svg>Yggdrasil</p>
  <div><h1>Collect and annotate <span class="accent">medical imaging datasets.</span></h1>
  <p class="sub">Open-source: open segmentation models and AI agents propose, clinicians have the last word.</p></div>
  <p class="credit">A public dental CBCT with its reference labels (ToothFairy3, CC BY-NC-SA 4.0), rendered with VTK. Research use only.</p>
</div>
<img class="render" src="file://${image}" alt="">
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "ygg-og-"));
const page = join(dir, "og.html");
writeFileSync(page, html);
const browser = await chromium.launch();
try {
  const tab = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  await tab.goto(`file://${page}`, { waitUntil: "load" });
  await tab.evaluate(() => document.fonts.ready);
  await tab.screenshot({ path: out, type: "png" });
  console.log(out);
} finally {
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
}
