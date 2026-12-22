/**
 * The link-preview pictures (1200 x 630): `public/og.png`, every page's own, and
 * `public/og-agent.png`, the paper's, for the agent page. One card, two texts, beside the same VTK
 * rendering (`jaw.webp`: ToothFairy3 case F_009, the hero's scene, bone on the left and its
 * reference labels on the right), in the site's own face with the mark of `docs/brand/logo.svg`.
 * Drawn by headless Chromium from a local HTML file; nothing is fetched from elsewhere.
 *
 *   pnpm run og
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

interface Card {
  file: string;
  title: [plain: string, accent: string];
  size: number;
  text: string;
  by: [strong: string, plain: string];
}

const cards: Card[] = [
  {
    file: "og.png",
    title: ["Collect and annotate", "medical imaging datasets."],
    size: 58,
    text: "The open-source research platform where open models propose and clinicians decide",
    by: ["AImageLab", "University of Modena and Reggio Emilia"],
  },
  {
    file: "og-agent.png",
    title: ["Is an AI Agent", "a Medical Reader?"],
    size: 67,
    text: "A controlled human-agent annotation study for medical image segmentation",
    by: ["Lorenzo Borghi, Federico Bolelli", "University of Modena and Reggio Emilia"],
  },
];

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const font = here(
  "../../node_modules/@fontsource-variable/host-grotesk/files/host-grotesk-latin-wght-normal.woff2",
);
const brand = readFileSync(here("../../../../docs/brand/logo.svg"), "utf8");
const tree = /<path[^>]*\sd="([^"]+)"/.exec(brand)?.[1];
const viewBox = /viewBox="([^"]+)"/.exec(brand)?.[1];
if (!tree || !viewBox) throw new Error("docs/brand/logo.svg has no path or no viewBox");

const html = ({ title, size, text, by }: Card) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
@font-face { font-family: "Host Grotesk"; src: url("file://${font}") format("woff2"); font-weight: 100 900; }
* { box-sizing: border-box; margin: 0; }
body { position: relative; width: 1200px; height: 630px; overflow: hidden; background: #000; color: #f2f3f6; font-family: "Host Grotesk", sans-serif; }
.render { position: absolute; top: 37px; right: 40px; height: 520px; }
.copy { position: absolute; inset: 52px; width: 590px; display: flex; flex-direction: column; justify-content: space-between; }
.name { display: flex; align-items: center; gap: 12px; font-size: 30px; font-weight: 600; letter-spacing: -0.03em; }
.name svg { width: 44px; height: 44px; fill: #36c9a1; }
h1 { font-weight: 600; line-height: 1; letter-spacing: -0.04em; }
h1 span { display: block; color: #36c9a1; }
.text { margin-top: 26px; max-width: 23em; color: #c3c8d1; font-size: 23px; line-height: 1.35; letter-spacing: -0.01em; text-wrap: balance; }
.by { color: #c3c8d1; font-size: 18px; line-height: 1.5; }
.by strong { color: #f2f3f6; font-weight: 600; }
.credit { position: absolute; right: 52px; bottom: 26px; color: #8b929e; font-size: 12px; }
</style></head><body>
<img class="render" src="file://${here("./jaw.webp")}" alt="">
<div class="copy">
  <p class="name"><svg viewBox="${viewBox}"><path d="${tree}"/></svg>Yggdrasil</p>
  <div><h1 style="font-size:${size}px">${title[0]} <span>${title[1]}</span></h1><p class="text">${text}</p></div>
  <p class="by"><strong>${by[0]}</strong><br>${by[1]}</p>
</div>
<p class="credit">CBCT and labels: ToothFairy3, CC BY-NC-SA 4.0</p>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "ygg-og-"));
const browser = await chromium.launch();
try {
  const tab = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  for (const card of cards) {
    const page = join(dir, `${card.file}.html`);
    writeFileSync(page, html(card));
    await tab.goto(`file://${page}`, { waitUntil: "load" });
    await tab.evaluate(() => document.fonts.ready);
    const path = here(`../../public/${card.file}`);
    await tab.screenshot({ path, type: "png" });
    console.log(path);
  }
} finally {
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
}
