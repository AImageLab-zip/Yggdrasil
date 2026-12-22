import type { APIRoute } from "astro";
// The mark drawn for a browser tab (docs/brand/mark.py).
import icon from "../../../../docs/brand/favicon.svg?raw";

export const GET: APIRoute = () =>
  new Response(icon, { headers: { "Content-Type": "image/svg+xml" } });
