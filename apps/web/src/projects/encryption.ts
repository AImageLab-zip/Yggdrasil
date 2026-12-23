/**
 * What differs between the two kinds of project in the app, in one place (spec §8), as
 * `projects/policy.py` is in the API. A project is **server-encrypted** (`server`: the server holds
 * its key) or **end-to-end encrypted** (`e2e`: only its members' devices do). Pages ask here what
 * applies, and never read the project's columns or the log's `open` for it themselves.
 *
 * The log this browser verified decides wherever it has one: a server that calls an end-to-end
 * encrypted project server-encrypted, to have an admin skip the numbers to compare, changes
 * nothing on a page that has read the log. What is signed or wrapped is decided again in the crypto
 * worker, on the same log.
 */
import { type QueryClient, useQuery } from "@tanstack/react-query";
import type { LogStatus } from "../crypto/service.ts";
import { type Project, projectKeysQuery } from "./data.ts";

export type Encryption = "server" | "e2e";

/**
 * The project's kind: the verified log's once the project has a key, else (nothing read yet, no
 * key, or an alert) what the server says it was created as.
 */
export function encryptionOf(
  project: Pick<Project, "encryption">,
  log: LogStatus | null | undefined,
): Encryption {
  if (!log || log.alert !== null || log.epoch === 0) return project.encryption;
  return log.open ? "server" : "e2e";
}

/** `encryptionOf` with what this browser has verified already: never a fetch. */
export function useEncryption(project: Pick<Project, "id" | "encryption">): Encryption {
  const keys = useQuery({ ...projectKeysQuery(project.id), enabled: false });
  return encryptionOf(project, keys.data?.log);
}

/** The kind the verified log says, for a claim shown to members; null until one is read. */
export function useVerifiedEncryption(project: Pick<Project, "id" | "epoch">): Encryption | null {
  const { data } = useQuery({ ...projectKeysQuery(project.id), enabled: project.epoch > 0 });
  const log = data?.log;
  if (!log || log.alert !== null || log.epoch === 0) return null;
  return log.open ? "server" : "e2e";
}

/** `useEncryption` outside a component, or for each of a list. */
export function knownEncryption(
  queryClient: QueryClient,
  project: Pick<Project, "id" | "encryption">,
): Encryption {
  return encryptionOf(
    project,
    queryClient.getQueryData(projectKeysQuery(project.id).queryKey)?.log,
  );
}

/**
 * Whether people of the project may have to wait for one another: for an admin's app to let them
 * in, for a call to compare numbers, for a second admin. Never where the server holds the key.
 */
export function waitsForPeople(encryption: Encryption): boolean {
  return encryption === "e2e";
}
