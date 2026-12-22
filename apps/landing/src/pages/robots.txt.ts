/**
 * robots.txt: every page may be indexed; the sitemap (written by Starlight's sitemap integration,
 * which covers the landing pages too) is named with the deployed site's address (`YGG_SITE_URL`).
 */
import type { APIRoute } from "astro";
import { siteUrl } from "../config.ts";

export const GET: APIRoute = () =>
  new Response(`User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap-index.xml\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
