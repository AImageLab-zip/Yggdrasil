/**
 * The storage host serves inert downloads only (review finding H1). A member can store any
 * bytes, a page included; what comes back from the S3 host is an octet-stream attachment under a
 * sandbox CSP, on a domain apart from the app's, so it can neither run as a page nor set the app's
 * cookies.
 */
import { expect, type Page, test } from "@playwright/test";
import { FreshProject } from "../e2e/fresh.ts";
import { smoke } from "./stack.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "photo",
      plugin: "ygg.image2d@1",
      name: "Clinical photo",
      formats: ["png", "jpeg"],
      deid: { profile: "strip-metadata" },
      layout: "single",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [],
});

const PAGE = [
  "<!doctype html><title>stored</title>",
  "<script>",
  "document.title = 'ran';",
  "console.log('stored script ran');",
  "document.cookie = '__Host-ygg_access=planted; Secure; Path=/';",
  "document.cookie = 'ygg_access=planted; Domain=localhost; Path=/v1';",
  "</script>",
].join("");

/** A stored page and the URL the storage host serves it from. */
async function storedPage(): Promise<string> {
  const { project, sites } = await FreshProject.createActive("storage", MANIFEST, ["Modena"]);
  const site = sites.get("Modena") ?? "";
  const { series } = await project.createSeries(site, "XSS-001", "photo", "ygg.image2d@1");
  const url = await project.storeObject(series, new TextEncoder().encode(PAGE));
  expect(new URL(url).origin).toBe(new URL(smoke.s3Url).origin);
  return url;
}

function recordConsole(page: Page): string[] {
  const messages: string[] = [];
  page.on("console", (message) => messages.push(message.text()));
  page.on("pageerror", (error) => messages.push(error.message));
  return messages;
}

test("a stored page comes back as an octet-stream attachment under a sandbox CSP", async ({
  request,
}) => {
  const url = await storedPage();
  const response = await request.get(url);
  expect(response.status()).toBe(200);
  expect(await response.text()).toBe(PAGE);
  const headers = response.headers();
  expect(headers["content-type"]).toBe("application/octet-stream");
  expect(headers["content-disposition"]).toBe("attachment");
  expect(headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  expect(headers["set-cookie"]).toBeUndefined();
});

test("a browser that opens it downloads it and runs nothing", async ({ page, context }) => {
  const url = await storedPage();
  const messages = recordConsole(page);
  const download = page.waitForEvent("download");
  // An attachment never becomes a document: the navigation ends in a download.
  await expect(page.goto(url)).rejects.toThrow(/Download is starting|ERR_ABORTED/);
  expect((await download).suggestedFilename()).toBeTruthy();
  expect(page.url()).toBe("about:blank");
  expect(messages).toEqual([]);
  expect(await context.cookies()).toEqual([]);
});

test("without the attachment, the sandbox still gives the page no script or cookies", async ({
  page,
  context,
}) => {
  const url = await storedPage();
  // A proxy or cache in between that dropped the disposition and restored the type: the CSP
  // sandbox is what remains.
  await page.route(url, async (route) => {
    const response = await route.fetch();
    const headers: Record<string, string> = { ...response.headers(), "content-type": "text/html" };
    delete headers["content-disposition"];
    await route.fulfill({ response, headers });
  });
  const messages = recordConsole(page);
  await context.clearCookies();
  await page.goto(url);

  await expect(page).toHaveTitle("stored");
  expect(messages.filter((m) => m.includes("stored script ran"))).toEqual([]);
  expect(await context.cookies()).toEqual([]);
  // DevTools can still evaluate in the sandboxed document: what would a script there get?
  const origin = await page.evaluate(() => window.origin);
  const cookie = await page.evaluate(() => {
    try {
      return `read: ${JSON.stringify(document.cookie)}`;
    } catch (error) {
      return `refused: ${(error as Error).name}`;
    }
  });
  expect(origin).toBe("null");
  expect(cookie).toBe("refused: SecurityError");
  test.info().annotations.push({ type: "probe", description: JSON.stringify({ origin, cookie }) });
});
