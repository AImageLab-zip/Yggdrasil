/** The `ygg` command line as the browser specs run it: a process, and signing it in. */
import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { SEED_PASSWORD } from "../../../scripts/seed/project.ts";
import { WEB_URL } from "./env.ts";
import { readOtp } from "./helpers.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const MAIN = join(ROOT, "apps/cli/src/main.ts");

/** A running `ygg` process: its stderr as lines, its stdin, and its exit code. */
export class Ygg {
  readonly process: ChildProcess;
  readonly lines: string[] = [];
  private buffer = "";
  readonly exited: Promise<number>;

  constructor(args: readonly string[], configDir: string, env: Record<string, string> = {}) {
    // The compiled binary when CI built one, else the sources through Deno.
    const binary = process.env.YGG_CLI_BINARY;
    const [program, prefix] = binary ? [binary, []] : ["deno", ["run", "-A", MAIN]];
    this.process = spawn(program, [...prefix, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env, YGG_CONFIG_DIR: configDir, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const take = (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const parts = this.buffer.split("\n");
      this.buffer = parts.pop() ?? "";
      this.lines.push(...parts);
    };
    this.process.stderr?.on("data", take);
    this.process.stdout?.on("data", take);
    this.exited = new Promise((resolve) =>
      this.process.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1))),
    );
  }

  /** The text so far, with a prompt not yet ended by a newline. */
  get text(): string {
    return [...this.lines, this.buffer].join("\n");
  }

  /** Waits until the output matches `pattern`; returns the match. */
  async waitFor(pattern: RegExp, timeout = 60_000): Promise<RegExpExecArray> {
    await expect
      .poll(() => pattern.test(this.text), { message: `${pattern} in:\n${this.text}`, timeout })
      .toBe(true);
    const match = pattern.exec(this.text);
    if (!match) throw new Error(`${pattern} matched, then did not`);
    return match;
  }

  write(line: string): void {
    this.process.stdin?.write(`${line}\n`);
  }

  async code(timeout = 120_000): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<number>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`ygg did not exit:\n${this.text}`)), timeout);
    });
    try {
      return await Promise.race([this.exited, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** `ygg login`: the email code, then the data password (specs/ygg1 §11.3), with no approval. */
export async function loginYgg(email: string, configDir: string): Promise<void> {
  const asked = new Date(Date.now() - 1000);
  const ygg = new Ygg(["login", "--server", WEB_URL, "--email", email], configDir);
  await ygg.waitFor(/Enter to get one by email: /);
  ygg.write("");
  await ygg.waitFor(/Code from the email: /);
  ygg.write(await readOtp(email, asked));
  await ygg.waitFor(/Data password: /);
  ygg.write("not the data password");
  await ygg.waitFor(/Wrong password\. Try again\./);
  ygg.write(SEED_PASSWORD);
  expect(await ygg.code()).toBe(0);
  expect(ygg.text).toContain("This machine can now open your data.");
  expect(ygg.text).not.toContain("/security?approve=");
}
