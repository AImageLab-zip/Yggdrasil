import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import starlight from "@astrojs/starlight";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, passthroughImageService } from "astro/config";
import {
  editLinks,
  legal,
  missingNotices,
  siteUrl,
  sourceFile,
  withheldPages,
} from "./src/config.ts";
import * as notices from "./src/legal/notices.ts";

// The landing page (`src/pages/index.astro`) and the docs (Starlight, under /docs/) are one static
// site with no tracking: no cookies, no analytics, no third-party requests (spec §16). English is
// at the root and Italian under /it/: Starlight's locales for the docs, `src/pages/it/`
// with the strings of `src/i18n.ts` for the landing page and the security policy. A doc missing
// from `src/content/docs/it/` falls back to the English page.
export default defineConfig({
  site: siteUrl,
  // The operator's own legal texts, from the addresses the bundled ones would have.
  redirects: Object.fromEntries(
    withheldPages.flatMap((page) => {
      const { url } = legal[page];
      return url ? [`/${page}/`, `/it/${page}/`].map((path) => [path, url]) : [];
    }),
  ),
  trailingSlash: "always",
  // The dev toolbar would sit on the page in the design captures.
  devToolbar: { enabled: false },
  // Images are committed already sized and compressed; no build-time image processing.
  image: { service: passthroughImageService() },
  integrations: [
    starlight({
      title: "Yggdrasil",
      defaultLocale: "root",
      locales: {
        root: { label: "English", lang: "en" },
        it: { label: "Italiano", lang: "it" },
      },
      description:
        "Collect, view, annotate and process medical images, de-identified and encrypted in the browser.",
      favicon: "/favicon.svg",
      head: [
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
        // The site's link preview; Starlight sets the page's other Open Graph tags.
        { tag: "meta", attrs: { property: "og:image", content: `${siteUrl}/og.png` } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
      ],
      customCss: ["./src/styles/docs.css"],
      components: {
        SiteTitle: "./src/components/DocsSiteTitle.astro",
        Footer: "./src/components/DocsFooter.astro",
        // The source link, labelled in the page's language (Starlight's `social` labels are not).
        SocialIcons: "./src/components/DocsSocialIcons.astro",
      },
      // "Edit page" links into the source host: opt-in (`YGG_EDIT_LINKS`), as they answer 404
      // while the repository is private.
      ...(editLinks ? { editLink: { baseUrl: sourceFile("apps/landing/") } } : {}),
      sidebar: [
        { label: "Overview", translations: { it: "Panoramica" }, link: "/docs/" },
        {
          label: "Install with Docker Compose",
          translations: { it: "Installazione con Docker Compose" },
          link: "/docs/install/",
        },
        {
          label: "Privacy and security model",
          translations: { it: "Modello di privacy e sicurezza" },
          link: "/docs/privacy-security/",
        },
        { label: "Annotating", translations: { it: "Annotare" }, link: "/docs/annotate/" },
        {
          label: "Supported formats",
          translations: { it: "Formati supportati" },
          link: "/docs/formats/",
        },
        {
          label: "Preparing data for upload",
          translations: { it: "Preparare i dati da caricare" },
          link: "/docs/upload/",
        },
        { label: "Specifications", translations: { it: "Specifiche" }, link: "/docs/specs/" },
        {
          label: "Processor SDK quickstart",
          translations: { it: "Guida rapida all'SDK dei processori" },
          link: "/docs/processor-sdk/",
        },
        {
          label: "Plugins",
          translations: { it: "Plugin" },
          items: [
            {
              label: "Plugins and the plugin catalog",
              translations: { it: "I plugin e il catalogo dei plugin" },
              link: "/docs/plugins/",
            },
            {
              label: "Writing a task plugin",
              translations: { it: "Scrivere un plugin di attività" },
              link: "/docs/task-plugin/",
            },
            {
              label: "Writing a modality plugin",
              translations: { it: "Scrivere un plugin di modalità" },
              link: "/docs/modality-plugin/",
            },
          ],
        },
        {
          label: "Bulk upload from the command line",
          translations: { it: "Caricamento massivo dalla riga di comando" },
          link: "/docs/cli/",
        },
        {
          label: "Releases and exports",
          translations: { it: "Rilasci ed esportazioni" },
          link: "/docs/export/",
        },
        {
          label: "Policies",
          translations: { it: "Politiche" },
          items: [
            {
              label: "Security policy",
              translations: { it: "Politica di sicurezza" },
              link: "/security/",
            },
            {
              label: "Privacy notice",
              translations: { it: "Informativa sulla privacy" },
              link: legal.privacy.url ?? "/privacy/",
            },
            {
              label: "Terms of use",
              translations: { it: "Condizioni d'uso" },
              link: legal.terms.url ?? "/terms/",
            },
          ],
        },
      ],
    }),
    {
      name: "legal-texts",
      hooks: {
        "astro:config:setup": ({ injectRoute, logger }) => {
          for (const page of withheldPages.filter((page) => !legal[page].url)) {
            for (const pattern of [`/${page}`, `/it/${page}`]) {
              injectRoute({ pattern, entrypoint: "./src/legal/NotPublished.astro" });
            }
          }
          if (missingNotices.length > 0) {
            logger.warn(
              `${withheldPages.join(" and ")} not published, and no public sign-up: set ${missingNotices.join(", ")}`,
            );
          }
          if (
            notices.accountRetentionDays(process.env) &&
            notices.text(process.env, notices.PRIVACY_SETTINGS.accountRetention)
          ) {
            logger.warn(
              "YGG_PRIVACY_ACCOUNT_RETENTION is not used: the server deletes unused accounts, so the privacy notice states YGG_ACCOUNT_RETENTION_DAYS",
            );
          }
        },
        // After Starlight's sitemap: no search engine is sent to a page that has no text yet.
        "astro:build:done": ({ dir }) => {
          for (const name of readdirSync(dir).filter((file) => /^sitemap-\d+\.xml$/.test(file))) {
            const file = new URL(name, dir);
            const sitemap = readFileSync(file, "utf8");
            const without = withheldPages.reduce(
              (xml, page) =>
                xml.replaceAll(new RegExp(`<url><loc>[^<]*/${page}/</loc>.*?</url>`, "g"), ""),
              sitemap,
            );
            if (without !== sitemap) writeFileSync(file, without);
          }
        },
      },
    },
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
