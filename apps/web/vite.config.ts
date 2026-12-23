import { execFileSync } from "node:child_process";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";
import { devSecurityHeaders } from "./scripts/devHeaders.ts";

/** The commit this build is made from, for the About dialog's source link (AGPL §13). */
function commit(): string {
  if (process.env.YGG_COMMIT) return process.env.YGG_COMMIT;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

// YGG_WEB_PORT and YGG_API_URL let the E2E suite run its own servers beside the dev ones.
const port = Number(process.env.YGG_WEB_PORT ?? 5173);
const apiUrl = process.env.YGG_API_URL ?? "http://127.0.0.1:8000";
const CORNERSTONE = "@yggdrasil/cornerstone";
/** Where presigned URLs point in development (deploy/dev.env): the CSP's `connect-src`. */
const storageOrigin = new URL(
  process.env.YGG_S3_PUBLIC_ENDPOINT_URL ??
    process.env.YGG_S3_ENDPOINT_URL ??
    "http://127.0.0.1:3900",
).origin;

/**
 * The dev server's proxy to the API. The API trusts forwarded headers from 127.0.0.1 only
 * (`make dev-api`, e2e/api.sh), which is where this proxy connects from. It sets them from the
 * connection itself, so a client's own X-Forwarded-For never reaches the API (review finding I4).
 */
const toApi: ProxyOptions = {
  target: apiUrl,
  // Interactive sessions' WebSockets.
  ws: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      proxyReq.removeHeader("forwarded");
      proxyReq.removeHeader("x-forwarded-proto");
      proxyReq.setHeader("x-forwarded-for", req.socket.remoteAddress ?? "unknown");
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), devSecurityHeaders(storageOrigin)],
  define: {
    __YGG_BUILD__: JSON.stringify({
      version: process.env.YGG_VERSION ?? "0.0.0-dev",
      commit: commit(),
      // A modified deployment must link its own source: set YGG_SOURCE_URL when building it.
      sourceUrl: process.env.YGG_SOURCE_URL ?? "https://github.com/AImageLab-zip/yggdrasil4",
    }),
  },
  // Cornerstone3D (docs/spikes/cs3d-loaders.md), a dependency of @yggdrasil/cornerstone: the DICOM
  // image loader starts its decode worker from `new URL(..., import.meta.url)`, which pre-bundling
  // would break, so it is excluded; core and metadata are pre-bundled in one pass (otherwise the
  // loader gets its own copy of the metadata store), and so are the loader's CommonJS codecs.
  // libheif's bundle (HEIC pictures) is an ES module with its WebAssembly inlined, served as it is.
  optimizeDeps: {
    exclude: ["@cornerstonejs/dicom-image-loader", "libheif-js"],
    include: [
      ...["core", "metadata", "tools"].map((name) => `${CORNERSTONE} > @cornerstonejs/${name}`),
      `${CORNERSTONE} > @cornerstonejs/dicom-image-loader > dicom-parser`,
      ...[
        "codec-charls/decodewasmjs",
        "codec-libjpeg-turbo-8bit/decodewasmjs",
        "codec-libjxl/decodewasmjs",
        "codec-openjpeg/decodewasmjs",
        "codec-openjph/wasmjs",
      ].map(
        (codec) => `${CORNERSTONE} > @cornerstonejs/dicom-image-loader > @cornerstonejs/${codec}`,
      ),
    ],
  },
  build: {
    rolldownOptions: {
      output: {
        // Icons and the router's hooks are many tiny modules: one chunk each instead of a file
        // per icon or hook, which the first page would fetch one by one (audit X-49). The icons
        // the first screen shows are a chunk of their own, so it does not load every page's.
        codeSplitting: {
          groups: [
            { name: "icons", test: /[\\/]lucide-react[\\/]/, tags: ["$initial"], priority: 3 },
            { name: "page-icons", test: /[\\/]lucide-react[\\/]/, priority: 2 },
            // The first screen's other libraries: one chunk instead of a file per shared module.
            { name: "libs", test: /[\\/]node_modules[\\/]/, tags: ["$initial"], priority: 1 },
            {
              name: "router",
              test: /[\\/]@tanstack[\\/](react-router|router-core|history|react-store|store)[\\/]/,
              priority: 2,
            },
          ],
        },
      },
    },
  },
  worker: { format: "es" },
  server: {
    host: "127.0.0.1",
    port,
    strictPort: true,
    proxy: {
      "/v1": toApi,
      // Export links (`/x/<token>`), which Caddy also sends to the API.
      "/x/": toApi,
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
  },
});
