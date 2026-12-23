/**
 * axe over every page of the built site (`dist/`, after `astro build`), with the WCAG 2.2 A and AA
 * rules, in the light and the dark theme, at desktop and phone widths, and checks that no page
 * scrolls sideways and none has a patterned ground (DESIGN.md, the Plain Ground Rule). On windows
 * of 1600 px and more, the home page's rendering and its pause button must end at the header's right
 * margin. The privacy pictures must play to their end on their own clock once in view, and a phone's
 * header must keep to one row. The pages are served from `dist/` by a small static server on 127.0.0.1, so
 * nothing else is needed.
 *
 * Exits with status 1 and lists every violation.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, relative } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "@playwright/test";

const dist = new URL("../dist/", import.meta.url).pathname;
const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".wasm": "application/wasm",
};

function pages(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return pages(path);
    if (!name.endsWith(".html")) return [];
    const route = `/${relative(dist, path)}`;
    return [route.endsWith("/index.html") ? route.slice(0, -"index.html".length) : route];
  });
}

const routes = pages(dist).sort();
if (routes.length === 0) {
  console.error(`No HTML in ${dist}: run astro build first.`);
  process.exit(1);
}

const server = createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
  let file = join(dist, pathname);
  if (pathname.endsWith("/")) file = join(file, "index.html");
  if (!file.startsWith(dist) || !existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404, { "Content-Type": TYPES[".html"] });
    response.end(readFileSync(join(dist, "404.html")));
    return;
  }
  response.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
  response.end(readFileSync(file));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const VARIANTS = [
  { name: "light", colorScheme: "light", viewport: { width: 1280, height: 800 } },
  { name: "dark", colorScheme: "dark", viewport: { width: 1280, height: 800 } },
  { name: "phone", colorScheme: "light", viewport: { width: 390, height: 844 } },
  { name: "phone-dark", colorScheme: "dark", viewport: { width: 390, height: 844 } },
] as const;

const browser = await chromium.launch();
const problems: string[] = [];
try {
  for (const variant of VARIANTS) {
    const context = await browser.newContext({
      colorScheme: variant.colorScheme,
      viewport: variant.viewport,
    });
    const page = await context.newPage();
    for (const route of routes) {
      await page.goto(`${origin}${route}`, { waitUntil: "networkidle" });
      // What plays once has played: axe would measure the contrast of a text half faded in.
      await page.waitForFunction(() =>
        document
          .getAnimations()
          .every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
      );
      const { violations } = await new AxeBuilder({ page }).withTags(WCAG).analyze();
      // Nothing may push the page sideways (WCAG 1.4.10 reflow, at phone width above all).
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      if (overflow > 0) {
        problems.push(`${route} [${variant.name}] scrolls sideways by ${overflow} px`);
      }
      const patterned = await page.evaluate(() =>
        [document.body, ...document.querySelectorAll("main, main > *, header, footer")]
          .filter((el) => getComputedStyle(el).backgroundImage !== "none")
          .map((el) => `${el.tagName.toLowerCase()}.${el.className}`),
      );
      if (patterned.length > 0) {
        problems.push(`${route} [${variant.name}] has a patterned ground: ${patterned.join(", ")}`);
      }
      for (const v of violations) {
        for (const node of v.nodes) {
          const why = node.failureSummary?.split("\n").at(-1)?.trim();
          problems.push(`${route} [${variant.name}] ${v.id}: ${why} @ ${node.html.slice(0, 160)}`);
        }
      }
    }
    await context.close();
  }
  for (const width of [1600, 1728, 1920, 2560, 3440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(`${origin}/`);
    const [margin, ...ends] = await page.evaluate(() =>
      [".site-actions .button", ".hero-picture", ".hero-pause"].map((selector) =>
        Math.round(document.querySelector(selector)?.getBoundingClientRect().right ?? -1),
      ),
    );
    if (ends.some((end) => end !== margin)) {
      problems.push(`/ [${width} px] the hero ends at ${ends.join(" and ")}, not at ${margin}`);
    }
    await page.close();
  }
  for (const [route, picture] of [
    ["/", ".pv"],
    ["/privacy-by-design/", ".flow"],
  ] as const) {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    await page.goto(`${origin}${route}`);
    await page.locator(picture).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(4500);
    const clocks = await page.locator(picture).evaluate((el) =>
      el.getAnimations({ subtree: true }).map((animation) => {
        const own = animation.timeline === document.timeline;
        return own ? animation.playState : "tied to the scroll";
      }),
    );
    const wrong = new Set(clocks.filter((state) => state !== "finished"));
    if (clocks.length === 0 || wrong.size > 0) {
      problems.push(`${route} ${picture} does not play to its end: ${[...wrong].join(", ")}`);
    }
    await page.close();
  }
  for (const route of ["/", "/it/"]) {
    const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
    await page.goto(`${origin}${route}`);
    const height = await page.locator(".site-header").evaluate((el) => el.clientHeight);
    if (height > 56)
      problems.push(`${route} [360 px] the header is ${height} px high, not one row`);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

if (problems.length > 0) {
  console.error(`${problems.length} problem(s):\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(
  `axe: ${routes.length} pages × ${VARIANTS.length} variants (${VARIANTS.map((v) => v.name).join(", ")}), no violations.`,
);
