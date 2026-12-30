/**
 * Link checker for the built site (`dist/`, after `astro build`).
 *
 * - Every same-site link, image (each `srcset` candidate too), script, stylesheet and icon must
 *   resolve to a file in `dist/`, and a `#fragment` must name an element of the target page.
 * - Other links must be absolute `https:` URLs (or the configured local defaults, `http:` on
 *   localhost). They are not fetched: the check runs offline and must not depend on other sites.
 *   Before a release, `YGG_LANDING_CHECK_EXTERNAL=1` also fetches each `https:` link once (HEAD,
 *   then GET) and fails on an error status, such as the 404 a private repository answers.
 * - "Edit page" links into the source host only when the build asks for it (`YGG_EDIT_LINKS`).
 *
 * - Every page names its language (`<html lang>`): `it` under `/it/`, `en` elsewhere. A
 *   link from an Italian page to another page of the site stays in Italian (`/it/…`), except the
 *   language switch (`hreflang`) and a link to the same page in English (a translation's
 *   original).
 * - The legal texts (`/terms/`, `/privacy/`, in each language) exist: the bundled one, the page
 *   saying that it is not published yet, or a redirect to the operator's own (`legal/notices.ts`).
 *   No page shows a detail nobody filled in, and one not published is in no sitemap or search.
 * - Every page has what a search result and a link preview need: a title, a description, a
 *   canonical address, one `<h1>` and an `og:image` that exists.
 * - The docs name the app's pages as the app does: no page or label the app no longer has
 *   (`STALE_NAMES`).
 *
 * Exits with status 1 and lists every broken link.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { JSDOM } from "jsdom";
import { editLinks, legal, operator, sourceUrl, withheldPages } from "../src/config.ts";
import { t } from "../src/i18n.ts";

const dist = new URL("../dist/", import.meta.url).pathname;
const SITE = "http://site.invalid";

function htmlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return htmlFiles(path);
    return name.endsWith(".html") ? [path] : [];
  });
}

/** The file a same-site path is served from, or undefined. */
function target(pathname: string): string | undefined {
  const path = join(dist, decodeURIComponent(pathname));
  if (pathname.endsWith("/")) {
    const index = join(path, "index.html");
    return existsSync(index) ? index : undefined;
  }
  return existsSync(path) && statSync(path).isFile() ? path : undefined;
}

const documents = new Map<string, Document>();
function load(file: string): Document {
  const cached = documents.get(file);
  if (cached) return cached;
  const document = new JSDOM(readFileSync(file, "utf8")).window.document;
  documents.set(file, document);
  return document;
}

/** The page's own URL path, as the server maps it to `file`. */
function pagePath(file: string): string {
  const path = `/${relative(dist, file)}`;
  return path.endsWith("/index.html") ? path.slice(0, -"index.html".length) : path;
}

const ATTRIBUTES: [selector: string, attribute: string][] = [
  ["a[href]", "href"],
  ["link[href]", "href"],
  ["img[src]", "src"],
  ["script[src]", "src"],
  ["source[src]", "src"],
  ["img[srcset]", "srcset"],
  ["source[srcset]", "srcset"],
];

/**
 * Names of pages and steps the app no longer has, in either language: the docs say Settings,
 * Releases (tabs Releases, Snapshots, Archive) and the console's Status instead.
 */
const STALE_NAMES = [
  /\bwizard\b/i,
  /\bExport page\b/i,
  /\bSnapshots page\b/i,
  /\bInstance health\b/i,
  /\bexports list\b/i,
  /procedura guidata/i,
  /pagina Esportazione/i,
  /pagina Snapshot\b/i,
  /Stato dell'istanza/i,
  /elenco delle esportazioni/i,
];

const problems: string[] = [];
let checked = 0;
/** Each external `https:` link, with the first page that has it (for the opt-in fetch). */
const external = new Map<string, string>();

const files = htmlFiles(dist);
if (files.length === 0) {
  console.error(`No HTML in ${dist}: run astro build first.`);
  process.exit(1);
}

/** The URLs an element's attribute names: one, or each candidate of a `srcset`. */
function urls(element: Element, attribute: string): string[] {
  const raw = element.getAttribute(attribute) ?? "";
  if (attribute !== "srcset") return [raw];
  return raw
    .split(",")
    .map((candidate) => candidate.trim().split(/\s+/)[0] ?? "")
    .filter((url) => url !== "");
}

/** A page that only leads to the operator's own text (`redirects` in `astro.config.ts`). */
const redirects = new Set(
  files.filter((file) => load(file).querySelector('meta[http-equiv="refresh"]')),
);

for (const file of files) {
  const document = load(file);
  if (/PLACEHOLDER|SEGNAPOSTO/.test(document.querySelector("main")?.textContent ?? "")) {
    problems.push(`${pagePath(file)}: a detail nobody filled in`);
  }
  if (redirects.has(file)) continue;
  const base = new URL(pagePath(file), SITE);
  const italian = pagePath(file).startsWith("/it/");
  const lang = document.documentElement.getAttribute("lang");
  if (lang !== (italian ? "it" : "en")) {
    problems.push(`${pagePath(file)}: <html lang="${lang}">, expected ${italian ? "it" : "en"}`);
  }
  for (const selector of ["title", 'meta[name="description"]', 'link[rel="canonical"]', "h1"]) {
    const found = document.querySelectorAll(selector).length;
    if (found !== 1) problems.push(`${pagePath(file)}: ${found} ${selector}, expected 1`);
  }
  const preview = document.querySelector('meta[property="og:image"]')?.getAttribute("content");
  if (!preview || !target(new URL(preview, base).pathname)) {
    problems.push(`${pagePath(file)}: og:image ${preview ?? "missing"}`);
  }
  if (/^\/(it\/)?docs\//.test(pagePath(file))) {
    const text = document.querySelector("main")?.textContent ?? "";
    for (const name of STALE_NAMES) {
      const found = name.exec(text);
      if (found)
        problems.push(`${pagePath(file)}: names "${found[0]}", which the app no longer has`);
    }
  }
  for (const [selector, attribute] of ATTRIBUTES) {
    for (const [element, raw] of [...document.querySelectorAll(selector)].flatMap((element) =>
      urls(element, attribute).map((url) => [element, url] as const),
    )) {
      const rel = element.getAttribute("rel") ?? "";
      // Canonical and sitemap links name the deployed site (YGG_SITE_URL): check their path here.
      const value = ["canonical", "sitemap"].includes(rel) ? new URL(raw, base).pathname : raw;
      // The not-found page names its own route, which only exists as /404.html.
      if (rel === "canonical" && file.endsWith("/404.html")) continue;
      checked += 1;
      const where = `${pagePath(file)}: ${selector.split("[")[0]} ${attribute}="${raw}"`;
      if (value === "" || /^(mailto|tel):/.test(value)) continue;
      let url: URL;
      try {
        url = new URL(value, base);
      } catch {
        problems.push(`${where}: not a URL`);
        continue;
      }
      if (url.origin !== SITE) {
        const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
        if (url.protocol !== "https:" && !local) problems.push(`${where}: not https`);
        if (url.protocol === "https:" && !external.has(url.href)) external.set(url.href, where);
        // Starlight's "Edit page" is the source link in the page footer's meta line.
        if (!editLinks && selector === "a[href]" && element.closest("footer .meta")) {
          if (url.href.startsWith(sourceUrl)) {
            problems.push(`${where}: an "Edit page" link, but YGG_EDIT_LINKS is off`);
          }
        }
        continue;
      }
      const found = target(url.pathname);
      if (!found) {
        problems.push(`${where}: ${url.pathname} does not exist`);
        continue;
      }
      if (
        italian &&
        selector === "a[href]" &&
        url.pathname.endsWith("/") &&
        !url.pathname.startsWith("/it/") &&
        !element.hasAttribute("hreflang") &&
        `/it${url.pathname}` !== pagePath(file)
      ) {
        problems.push(`${where}: an Italian page links to the English ${url.pathname}`);
      }
      const id = decodeURIComponent(url.hash.slice(1));
      if (id && found.endsWith(".html") && !load(found).getElementById(id)) {
        problems.push(`${where}: no element #${id} in ${url.pathname}`);
      }
    }
  }
}

const sitemap = readdirSync(dist)
  .filter((name) => /^sitemap.*\.xml$/.test(name))
  .map((name) => readFileSync(join(dist, name), "utf8"))
  .join();
for (const page of ["privacy", "terms"] as const) {
  for (const [lang, path] of [
    ["en", `/${page}/`],
    ["it", `/it/${page}/`],
  ] as const) {
    const file = target(path);
    if (!file) {
      problems.push(`${path}: the page does not exist`);
      continue;
    }
    const { url } = legal[page];
    const shown = load(file).querySelector("main")?.textContent ?? "";
    const waits = shown.includes(t(lang).legal[page].missing);
    if (url) {
      const to = load(file).querySelector('meta[http-equiv="refresh"]')?.getAttribute("content");
      if (!to?.endsWith(`url=${url}`)) problems.push(`${path}: does not lead to ${url}`);
    } else if (waits !== withheldPages.includes(page)) {
      problems.push(
        `${path}: ${waits ? "not published, though complete" : "published incomplete"}`,
      );
    } else if (!waits && !shown.includes(operator.name ?? "")) {
      problems.push(`${path}: does not name the operator`);
    }
    if (withheldPages.includes(page) && sitemap.includes(`${path}<`)) {
      problems.push(`${path}: in the sitemap, though not published`);
    }
  }
}

/** The status `href` answers with, HEAD first and GET where a site refuses HEAD. */
async function fetchStatus(href: string): Promise<number> {
  const options = { redirect: "follow", signal: AbortSignal.timeout(15_000) } as const;
  const head = await fetch(href, { ...options, method: "HEAD" });
  if (head.status < 400 || ![403, 405, 501].includes(head.status)) return head.status;
  const get = await fetch(href, { ...options, method: "GET" });
  await get.body?.cancel();
  return get.status;
}

if (/^(true|1|yes|on)$/i.test(process.env.YGG_LANDING_CHECK_EXTERNAL?.trim() ?? "")) {
  const entries = [...external];
  for (let i = 0; i < entries.length; i += 8) {
    await Promise.all(
      entries.slice(i, i + 8).map(async ([href, where]) => {
        try {
          const status = await fetchStatus(href);
          if (status >= 400) problems.push(`${where}: answers ${status}`);
        } catch (error) {
          problems.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    );
  }
  console.log(`External: ${entries.length} distinct https links fetched.`);
}

if (problems.length > 0) {
  console.error(`${problems.length} problem(s):\n${problems.join("\n")}`);
  process.exit(1);
}
console.log(`Links: ${checked} checked in ${files.length} pages, none broken.`);
