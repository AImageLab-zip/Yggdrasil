import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { APIRoute } from "astro";

// The home-screen icon: docs/brand/apple-touch-icon.png (drawn by docs/brand/mark.py).
export const GET: APIRoute = () =>
  new Response(readFileSync(resolve("../../docs/brand/apple-touch-icon.png")), {
    headers: { "Content-Type": "image/png" },
  });
