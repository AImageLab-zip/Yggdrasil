/**
 * The seeded E2E database (`seed.setup.ts`): the project `seed-demo` and its accounts, whose
 * device keys the seed wrote to `SEED_DIR`. Seeded accounts are shared, and two sign-ins of one
 * address at once could read each other's codes from Mailpit, so specs that sign them in run
 * serially in one file.
 */
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { ok, Session } from "../../../scripts/seed/client.ts";
import { API_PORT, SEED_DIR, WEB_URL } from "./env.ts";
import { type DeviceKey, signInWithDevice } from "./helpers.ts";

export const SEED_SLUG = "seed-demo";
export const SEED_TITLE = "Demo: synthetic imaging";
/** Admin of `seed-demo`. */
export const ADA = "ada@seed.example.org";
/** Second admin of `seed-demo`; reviews annotations. */
export const BRUNO = "bruno@seed.example.org";
/** Annotator of `seed-demo`, scoped to the Bologna site. */
export const CHIARA = "chiara@seed.example.org";
/** The seed's open demo project (spec §9), administered by Ada and Bruno. */
export const OPEN_SEED_TITLE = "Public demo: synthetic sample";
/** A demo account, which visits the open demo project without being a member. */
export const VISITOR = "visitor@seed.example.org";

/** The device key the seed made for `email`. */
export function seededDevice(email: string): DeviceKey {
  const users = JSON.parse(readFileSync(`${SEED_DIR}/users.json`, "utf8")) as Record<
    string,
    DeviceKey
  >;
  const user = users[email];
  if (!user) throw new Error(`the seed has no device key for ${email}`);
  return user;
}

/** Signs a seeded account in on a browser that holds its device key, which unlocks the keys. */
export async function signInSeeded(page: Page, email: string): Promise<void> {
  await signInWithDevice(page, email, seededDevice(email));
}

/** An API session of Ada, the seed project's admin. */
async function adminClient() {
  const session = new Session(`http://127.0.0.1:${API_PORT}`, WEB_URL);
  const me = await session.signIn(ADA);
  return { session, userId: me.id };
}

async function projectId(session: Session): Promise<string> {
  const projects = ok(await session.api.GET("/v1/projects"), "listing projects");
  const project = projects.find((p) => p.slug === SEED_SLUG);
  if (!project) throw new Error(`no project ${SEED_SLUG}`);
  return project.id;
}

/**
 * Removes Ada's annotations of `tasks` in `seed-demo`, so a test that annotates starts afresh:
 * accepted ones are rejected first (an accepted annotation is final for its author).
 */
export async function clearAdaAnnotations(tasks: readonly string[]): Promise<void> {
  const { session, userId } = await adminClient();
  const id = await projectId(session);
  for (const task of tasks) {
    const page = ok(
      await session.api.GET("/v1/projects/{project_id}/annotations", {
        params: { path: { project_id: id }, query: { task, limit: 500 } },
      }),
      `listing ${task} annotations`,
    );
    for (const item of page.items) {
      const actor = item.provenance.actor;
      if (actor.kind !== "user" || actor.id !== userId) continue;
      const params = { path: { project_id: id, annotation_id: item.id } };
      const deleted = await session.api.DELETE(
        "/v1/projects/{project_id}/annotations/{annotation_id}",
        { params },
      );
      if (!deleted.response.ok) throw new Error(`deleting ${item.id}: ${deleted.response.status}`);
    }
  }
}

/** The first item of Ada's queue in `seed-demo`, required work only or optional work too. */
export async function adaNextItem(optional: boolean) {
  const { session } = await adminClient();
  const id = await projectId(session);
  return ok(
    await session.api.GET("/v1/projects/{project_id}/annotations/next", {
      params: { path: { project_id: id }, query: { optional } },
    }),
    "reading Ada's queue",
  ).item;
}

/** The statuses of Ada's live annotations of `tasks` in `seed-demo`, sorted. */
export async function adaStatuses(tasks: readonly string[]): Promise<string[]> {
  const { session, userId } = await adminClient();
  const id = await projectId(session);
  const statuses: string[] = [];
  for (const task of tasks) {
    const page = ok(
      await session.api.GET("/v1/projects/{project_id}/annotations", {
        params: { path: { project_id: id }, query: { task, limit: 500 } },
      }),
      `listing ${task} annotations`,
    );
    for (const item of page.items) {
      const actor = item.provenance.actor;
      if (actor.kind === "user" && actor.id === userId && item.deletedAt === null) {
        statuses.push(item.status);
      }
    }
  }
  return statuses.sort();
}
