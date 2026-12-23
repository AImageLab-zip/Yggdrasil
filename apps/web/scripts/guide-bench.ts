/**
 * The guided assistant's benchmark command (`src/wizard/guided/bench/run.ts`). It loads the
 * benchmark through Vite, as the app's modules need, and runs the cases with the `YGG_LLM_*`
 * provider: a paid one, or the development stand-in (`scripts/dev/claude-standin.ts`). Never in
 * CI.
 *
 *   YGG_LLM_PROVIDER=openai YGG_LLM_BASE_URL=http://127.0.0.1:8790/v1 YGG_LLM_MODEL=haiku \
 *     node scripts/guide-bench.ts [--mode creating|changing] [--cases a,b] [--out results.json]
 */
import { fileURLToPath } from "node:url";
import { createServer, createServerModuleRunner } from "vite";

const web = fileURLToPath(new URL("..", import.meta.url));
const root = fileURLToPath(new URL("../../..", import.meta.url));
const server = await createServer({
  root: web,
  appType: "custom",
  logLevel: "warn",
  server: { middlewareMode: true, hmr: false, ws: false },
});
const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
try {
  const bench = (await runner.import(
    "/src/wizard/guided/bench/run.ts",
  )) as typeof import("../src/wizard/guided/bench/run.ts");
  const results = await bench.main(process.argv.slice(2), root);
  if (results.some((result) => !result.score.pass)) process.exitCode = 2;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await runner.close();
  await server.close();
}
// The app's modules keep a channel to its other tabs open, which would keep Node alive.
process.exit();
