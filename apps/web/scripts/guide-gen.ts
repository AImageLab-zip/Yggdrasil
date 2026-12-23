/**
 * Writes the guided setup assistant's server files from their one source in the app
 * (`make gen`): the tool definitions (`src/wizard/guided/guideTools.ts`) to
 * `apps/api/src/ygg_api/llm/guide_tools.json` (those changing a published project replaces to
 * `guide_change_tools.json`), and the knowledge pack
 * (`src/wizard/guided/knowledge.ts`: the hand-written `platform.md`, `specs/manifest/` and the
 * built-in plugins) to `apps/api/src/ygg_api/llm/guide_knowledge.md`. It loads them through Vite,
 * as the app's modules need. `guideFiles.test.ts` fails when the files are stale.
 *
 *   node scripts/guide-gen.ts
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer, createServerModuleRunner } from "vite";

const web = fileURLToPath(new URL("..", import.meta.url));
const llm = fileURLToPath(new URL("../../api/src/ygg_api/llm/", import.meta.url));
const server = await createServer({
  root: web,
  appType: "custom",
  logLevel: "warn",
  server: { middlewareMode: true, hmr: false, ws: false },
});
const runner = createServerModuleRunner(server.environments.ssr, { hmr: false });
try {
  const tools = (await runner.import(
    "/src/wizard/guided/guideTools.ts",
  )) as typeof import("../src/wizard/guided/guideTools.ts");
  const knowledge = (await runner.import(
    "/src/wizard/guided/knowledge.ts",
  )) as typeof import("../src/wizard/guided/knowledge.ts");
  const { registry } = (await runner.import(
    "/src/plugins.ts",
  )) as typeof import("../src/plugins.ts");
  writeFileSync(`${llm}guide_tools.json`, tools.guideToolsFile());
  writeFileSync(`${llm}guide_change_tools.json`, tools.changeToolsFile());
  writeFileSync(`${llm}guide_knowledge.md`, knowledge.knowledgePack(registry));
} finally {
  await runner.close();
  await server.close();
}
