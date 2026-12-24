/**
 * Writes the commit a binary is built from into its bundle, which `ygg --version` prints after the
 * version (`COMMIT` in `src/api.ts`): `4.0.0+1a2b3c4d`, with `-dirty` when the sources had changes
 * of their own. Run by `deno task bundle`; outside a git checkout the bundle stays as it is.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const BUNDLE = new URL("../dist/ygg.js", import.meta.url);
const PLACE = '"@commit@"';

function commit(): string | undefined {
  try {
    // No tag's name, only the commit: `--exclude '*'`.
    const args = ["describe", "--always", "--abbrev=8", "--dirty", "--exclude", "*"];
    return execFileSync("git", args, {
      cwd: new URL(".", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (error) {
    console.error(`No commit in the version: ${(error as Error).message}`);
    return undefined;
  }
}

const text = readFileSync(BUNDLE, "utf8");
if (text.split(PLACE).length !== 2) throw new Error(`the bundle holds ${PLACE} not exactly once`);
const found = commit();
if (found) writeFileSync(BUNDLE, text.replace(PLACE, JSON.stringify(found)));
