/**
 * Where the command line keeps what it needs between runs, readable by the user only
 * (`~/.config/yggdrasil`, or `$YGG_CONFIG_DIR`):
 *
 * - `credentials.json`: per server and account, the device key that makes this machine one of the
 *   account's trusted devices (raw AES-GCM bytes, the key a browser keeps non-extractable in
 *   IndexedDB; specs/ygg1 §11.2) with its slot, and the session's refresh token;
 * - `trust.json`: each project's pinned log root and head (public values, as a browser's trust
 *   store keeps them; `docs/architecture.md` §4.5);
 * - `uploads/`: kept uploads, sealed under a key derived from the identity (`state.ts`).
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function configDir(): string {
  const env = process.env;
  if (env.YGG_CONFIG_DIR) return env.YGG_CONFIG_DIR;
  if (process.platform === "win32" && env.APPDATA) return join(env.APPDATA, "yggdrasil");
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "yggdrasil");
}

/** One account on one server, as this machine holds it. */
export interface Account {
  readonly server: string;
  readonly email: string;
  readonly userId: string;
  /** This machine's device slot in the account's key bundle. */
  readonly deviceSlot: string;
  /** The device key's raw bytes, base64. */
  readonly deviceKey: string;
  /** The refresh cookie of the session; empty when signed out. */
  readonly refresh: string;
  /** What tells the server that the account knows this machine (`Session.browser`). */
  readonly browser?: string;
}

interface Credentials {
  readonly v: 1;
  readonly accounts: readonly Account[];
  /** The account commands use when none is named: the last one signed in. */
  readonly current?: { readonly server: string; readonly email: string };
}

/**
 * Writes `text` to `name` in the config directory, readable by the user only, atomically. Each
 * write has a temporary file of its own, so writes of the same file at once do not collide.
 */
export async function writePrivate(path: string, text: string | Uint8Array): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

export async function readOptional(path: string): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await readFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const credentialsPath = () => join(configDir(), "credentials.json");

async function readCredentials(): Promise<Credentials> {
  const bytes = await readOptional(credentialsPath());
  if (!bytes) return { v: 1, accounts: [] };
  return JSON.parse(new TextDecoder().decode(bytes)) as Credentials;
}

async function writeCredentials(credentials: Credentials): Promise<void> {
  await writePrivate(credentialsPath(), `${JSON.stringify(credentials, null, 2)}\n`);
}

const same = (a: { server: string; email: string }, server: string, email: string) =>
  a.server === server && a.email === email;

/**
 * The account to use: the one named (server and email, either may be left out when only one
 * account matches), else the current one.
 */
export async function findAccount(server?: string, email?: string): Promise<Account | undefined> {
  const { accounts, current } = await readCredentials();
  if (!server && !email && current) {
    return accounts.find((a) => same(a, current.server, current.email));
  }
  const matches = accounts.filter(
    (a) => (!server || a.server === server) && (!email || a.email === email),
  );
  if (matches.length === 1) return matches[0];
  // Several match: the current one, when it is among them.
  return current ? matches.find((a) => same(a, current.server, current.email)) : undefined;
}

/** Stores `account` (replacing the same server and email) and makes it the current one. */
export async function saveAccount(account: Account): Promise<void> {
  const credentials = await readCredentials();
  await writeCredentials({
    v: 1,
    accounts: [
      ...credentials.accounts.filter((a) => !same(a, account.server, account.email)),
      account,
    ],
    current: { server: account.server, email: account.email },
  });
}

/** Forgets an account's device key and session on this machine. */
export async function removeAccount(server: string, email: string): Promise<void> {
  const credentials = await readCredentials();
  const accounts = credentials.accounts.filter((a) => !same(a, server, email));
  const current =
    credentials.current && !same(credentials.current, server, email)
      ? credentials.current
      : undefined;
  await writeCredentials({ v: 1, accounts, ...(current ? { current } : {}) });
}

/** A project's pinned log root and head (hex). */
export interface Pin {
  readonly root: string;
  readonly seq: number;
  readonly head: string;
}

const trustPath = () => join(configDir(), "trust.json");

type Pins = Record<string, Pin>;

/** Pins are kept per server, account and project. */
const pinKey = (server: string, userId: string, projectId: string) =>
  `${server} ${userId} ${projectId}`;

export async function readPin(
  server: string,
  userId: string,
  projectId: string,
): Promise<Pin | undefined> {
  const bytes = await readOptional(trustPath());
  const pins = bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as Pins) : {};
  return pins[pinKey(server, userId, projectId)];
}

export async function writePin(
  server: string,
  userId: string,
  projectId: string,
  pin: Pin,
): Promise<void> {
  const bytes = await readOptional(trustPath());
  const pins = bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as Pins) : {};
  pins[pinKey(server, userId, projectId)] = pin;
  await writePrivate(trustPath(), `${JSON.stringify(pins, null, 2)}\n`);
}
