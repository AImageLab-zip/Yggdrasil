// @vitest-environment node
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import {
  createKeyBundle,
  createProjectEpoch,
  generateIdentity,
  type Identity,
  projectSafetyCode,
  ready,
  recordHash,
  rotateEpoch,
  safetyCode,
  trustStoreKey,
  uuidv7,
  wrapEpochKeyFor,
} from "@yggdrasil/crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { ProjectIndex } from "../data/projectIndex.ts";
import { generateDeviceKey, putDeviceKey } from "./deviceKeys.ts";
import type { StoredBundle } from "./service.ts";
import {
  member,
  type Person,
  ProjectLog,
  person,
  rejection,
  reload,
  sync,
  worker,
} from "./testing.ts";
import { trustStore } from "./trust.ts";

// What a member's browser verified about a project: resetting an alert after comparing a
// safety code, the key-change history with its signers, and forgetting a project that went away.

beforeAll(ready);

const fromHex = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/**
 * The project safety code an admin's app shows for this member (§15.1): over the root of `log`,
 * the one the admin pinned; the same from either side.
 */
async function codeOf(admin: Person, bundle: StoredBundle, log: ProjectLog): Promise<string> {
  const { x25519, ed25519 } = admin.identity;
  return projectSafetyCode(
    await recordHash(log.at(1).record),
    { x25519: x25519.publicKey, ed25519: ed25519.publicKey },
    { x25519: bundle.x25519, ed25519: bundle.ed25519 },
  );
}

describe("trust reset", () => {
  it("re-pins another root only after a matching safety code; a mismatch keeps the block", async () => {
    const { keys, bundle } = await member();
    const admin = person();
    const log = await ProjectLog.create(admin);
    await log.admit(bundle);
    expect(await sync(keys, log)).toMatchObject({ alert: null, head: 3 });
    await expect(
      keys.resetTrust(log.projectId, log.entries, {
        userId: admin.userId,
        code: await codeOf(admin, bundle, log),
      }),
    ).rejects.toMatchObject({ code: "no-alert" });

    // The project starts again from a new genesis (say, after the server lost its data, by an
    // admin who has a new identity since): another root, which only a safety code can check.
    const founder = person();
    const refounded = await ProjectLog.create(founder, log.projectId);
    await refounded.admit(bundle, "viewer");
    // (Read from the pinned head on, the new history differs there: a fork.)
    expect(await sync(keys, refounded)).toEqual({ alert: "fork" });

    // A wrong code, or an account that is no admin of the log, changes nothing.
    const code = await codeOf(founder, bundle, refounded);
    const wrong = code.replace(/^\d/, (d) => String((Number(d) + 1) % 10));
    const mismatch = await rejection(
      keys.resetTrust(log.projectId, refounded.entries, { userId: founder.userId, code: wrong }),
    );
    expect(mismatch.code).toBe("safety-code-mismatch");
    // The code of the old history does not check the new one.
    const old = await rejection(
      keys.resetTrust(log.projectId, refounded.entries, {
        userId: founder.userId,
        code: await codeOf(founder, bundle, log),
      }),
    );
    expect(old.code).toBe("safety-code-mismatch");
    const notAdmin = await rejection(
      keys.resetTrust(log.projectId, refounded.entries, { userId: bundle.userId, code }),
    );
    expect(notAdmin.code).toBe("reset-refused");
    expect(await sync(await reload(bundle), refounded)).toEqual({ alert: "fork" });
    expect((await keys.keyHistory(log.projectId)).resets).toEqual([]);

    // The matching code (spaces and all) re-pins from seq 1 and is recorded on this device.
    const status = await keys.resetTrust(log.projectId, refounded.entries, {
      userId: founder.userId,
      email: "admin@example.org",
      code: code.replaceAll(" ", ""),
    });
    expect(status).toMatchObject({ alert: null, head: 3, admins: [founder.userId] });
    const { resets } = await keys.keyHistory(log.projectId);
    expect(resets).toEqual([
      expect.objectContaining({
        adminId: founder.userId,
        adminEmail: "admin@example.org",
        alert: "fork",
        head: 3,
      }),
    ]);

    // The project is usable again, after a reload too: the log continues from the new head.
    await refounded.publishEpoch(createProjectEpoch());
    const again = await reload(bundle);
    expect(await sync(again, refounded)).toMatchObject({ alert: null, head: 4, epoch: 1 });
    expect((await again.keyHistory(log.projectId)).resets).toHaveLength(1);
  });

  /** An open project of `log` (4 records) with this member. */
  async function openProject() {
    const admin = person();
    const log = await ProjectLog.create(admin);
    const { keys, bundle } = await member();
    await log.append({ type: "escrow", x25519: generateIdentity().x25519.publicKey });
    await log.admit(bundle);
    return { admin, log, keys, bundle };
  }

  /** Fetches and syncs as the page does: once more when the worker asks for another cursor. */
  async function page(keys: Awaited<ReturnType<typeof member>>["keys"], log: ProjectLog) {
    try {
      return await sync(keys, log);
    } catch (error) {
      if ((error as { code?: string }).code !== "log-stale") throw error;
      return sync(keys, log);
    }
  }

  it("takes an open project's history again after a restore from a backup", async () => {
    const { admin, log, keys, bundle } = await openProject();
    await log.publishEpoch(createProjectEpoch());
    await log.append({ type: "role-change", userId: bundle.userId, role: "viewer" });
    expect(await page(keys, log)).toMatchObject({ alert: null, head: 6 });

    // The backup was made before the last two records: a shorter history of the same project.
    await log.truncate(5);
    expect(await page(keys, log)).toMatchObject({ alert: null, head: 4, open: true });
    // Work goes on from there, here and in a browser that meets the new records at once.
    await log.publishEpoch(createProjectEpoch());
    expect(await page(keys, log)).toMatchObject({ alert: null, head: 5, epoch: 1 });
    await log.append({ type: "role-change", userId: bundle.userId, role: "viewer" });
    const again = await reload(bundle);
    expect(await page(again, log)).toMatchObject({ alert: null, head: 6 });
    await log.truncate(5);
    await log.publishEpoch(createProjectEpoch());
    await log.append({ type: "role-change", userId: bundle.userId, role: "reviewer" });
    expect(await page(again, log)).toMatchObject({ alert: null, head: 6, epoch: 1 });

    // Only a history that verifies from the pinned root, and is the same open project's.
    const refounded = await ProjectLog.create(admin, log.projectId);
    await refounded.append({ type: "escrow", x25519: generateIdentity().x25519.publicKey });
    expect(await page(again, refounded)).toMatchObject({ alert: expect.any(String) });
  });

  it("clears the alert an earlier version of the app kept for a restore", async () => {
    const { log, keys, bundle } = await openProject();
    await log.publishEpoch(createProjectEpoch());
    await sync(keys, log);
    await log.truncate(5);
    // What that version left behind: the alert kept, the log read from the pinned head only.
    expect((await rejection(sync(keys, log))).code).toBe("log-stale");
    expect(await sync(await reload(bundle), log)).toMatchObject({ alert: null, head: 4 });
  });

  it("keeps the alert of an end-to-end encrypted project whose history went back", async () => {
    const admin = person();
    const log = await ProjectLog.create(admin);
    const { keys, bundle } = await member();
    await log.admit(bundle);
    await log.publishEpoch(createProjectEpoch());
    await log.append({ type: "role-change", userId: bundle.userId, role: "viewer" });
    expect(await page(keys, log)).toMatchObject({ alert: null, head: 5, open: false });
    await log.truncate(5);
    expect(await page(keys, log)).toEqual({ alert: "rollback" });
    expect(await page(await reload(bundle), log)).toEqual({ alert: "rollback" });
  });

  it("does the same for a project it only kept the pinned head of", async () => {
    for (const open of [true, false]) {
      const admin = person();
      const log = await ProjectLog.create(admin);
      const { keys, bundle } = await member();
      if (open) await log.append({ type: "escrow", x25519: generateIdentity().x25519.publicKey });
      await log.admit(bundle);
      await log.publishEpoch(createProjectEpoch());
      await sync(keys, log);
      await keys.forgetProject(log.projectId);
      await log.truncate(log.entries.length);
      expect(await sync(keys, log)).toMatchObject({ alert: open ? null : "rollback" });
    }
  });

  it("never clears a rollback or a fork of the pinned root with a code (R1-M1)", async () => {
    const admin = person();
    const log = await ProjectLog.create(admin);
    const { keys, bundle } = await member();
    const mallory = await member();
    await log.admit(bundle, "annotator");
    await log.admit(mallory.bundle, "annotator");
    const first = createProjectEpoch();
    await log.publishEpoch(first);
    // The genuine history: the admin removes Mallory and rotates to epoch 2.
    await log.append({ type: "removal", subjectId: mallory.bundle.userId });
    const { next: second } = await rotateEpoch(log.projectId, first);
    await log.publishEpoch(second);
    const pinned = await sync(keys, log);
    expect(pinned).toMatchObject({ alert: null, epoch: 2 });
    const full = [...log.entries];
    const code = await codeOf(admin, bundle, log);

    // The server serves the history before the removal: a rollback, and the admin's code (over
    // the same genesis) matches. Mallory would be a member again, on epoch 1.
    const prefix = full.slice(0, -2);
    expect(
      await keys.syncLog(log.projectId, await keys.logCursor(log.projectId), prefix.slice(-1)),
    ).toEqual({ alert: "rollback" });
    const rollback = await rejection(
      keys.resetTrust(log.projectId, prefix, { userId: admin.userId, code }),
    );
    expect(rollback.code).toBe("reset-rollback");
    expect(await sync(await reload(bundle), log)).toEqual({ alert: "rollback" });
    const wrap = {
      epoch: 1,
      key: await wrapEpochKeyFor(log.projectId, first, bundle.x25519),
      chain: [],
    };
    expect((await rejection(keys.openWrap(log.projectId, wrap))).code).toBe("log-alert");

    // A fork of the same genesis, every record signed by the admin (say, re-signed after a
    // conflict the server made up), is refused alike.
    const forked = new ProjectLog(log.projectId, admin);
    for (const entry of prefix) await forked.push(entry);
    await forked.append({ type: "role-change", userId: mallory.bundle.userId, role: "viewer" });
    const fork = await rejection(
      keys.resetTrust(log.projectId, forked.entries, { userId: admin.userId, code }),
    );
    expect(fork.code).toBe("reset-rollback");

    // The whole history again, which contains the pinned head and continues from it, clears it.
    await log.append({ type: "role-change", userId: bundle.userId, role: "viewer" });
    const status = await keys.resetTrust(log.projectId, log.entries, {
      userId: admin.userId,
      code,
    });
    expect(status).toMatchObject({ alert: null, epoch: 2 });
    expect((status as { members: readonly string[] }).members).not.toContain(mallory.bundle.userId);
  });

  it("keeps the pin of a project that went away: a rollback on return is no code's to clear", async () => {
    const admin = person();
    const log = await ProjectLog.create(admin);
    const { keys, bundle } = await member();
    await log.admit(bundle);
    await log.publishEpoch(createProjectEpoch());
    await sync(keys, log);
    expect(await keys.forgetProject(log.projectId)).toBe(true);
    const prefix = log.entries.slice(0, -1);
    expect(await keys.syncLog(log.projectId, 0, prefix)).toEqual({ alert: "rollback" });
    const refused = await rejection(
      keys.resetTrust(log.projectId, prefix, {
        userId: admin.userId,
        code: await codeOf(admin, bundle, log),
      }),
    );
    expect(refused.code).toBe("reset-rollback");
  });

  it("refuses a forged history that lists the real admin's real keys (G2-H1)", async () => {
    const { keys, bundle } = await member();
    const admin = person();
    const log = await ProjectLog.create(admin);
    await log.admit(bundle);
    await sync(keys, log);

    // The operator forges the project: a ghost admin's genesis, the real admin admitted with
    // their real keys and made an admin, then the member. A fork alerts the member's browser.
    const ghost = person();
    const forged = await ProjectLog.create(ghost, log.projectId);
    const adminBundle = {
      userId: admin.userId,
      x25519: admin.identity.x25519.publicKey,
      ed25519: admin.identity.ed25519.publicKey,
    } as StoredBundle;
    await forged.admit(adminBundle);
    await forged.append({ type: "role-change", userId: admin.userId, role: "admin" });
    await forged.admit(bundle);
    expect(await sync(keys, forged)).toEqual({ alert: "fork" });

    // The member calls the real admin, whose app shows the code over the root it pinned. The
    // identity code of the two would match: both identities are real.
    const identityCode = await safetyCode(
      { x25519: adminBundle.x25519, ed25519: adminBundle.ed25519 },
      { x25519: bundle.x25519, ed25519: bundle.ed25519 },
    );
    for (const code of [await codeOf(admin, bundle, log), identityCode]) {
      const refused = await rejection(
        keys.resetTrust(log.projectId, forged.entries, { userId: admin.userId, code }),
      );
      expect(refused.code).toBe("safety-code-mismatch");
    }
    expect(await sync(await reload(bundle), forged)).toEqual({ alert: "fork" });

    // The forged history's own code is another one: only the operator's history matches it.
    expect(await codeOf(admin, bundle, forged)).not.toBe(await codeOf(admin, bundle, log));
  });

  it("shows a newcomer the code over the root it pinned at first contact (G2-H1)", async () => {
    const admin = person();
    const log = await ProjectLog.create(admin);
    const ghost = person();
    const forged = await ProjectLog.create(ghost, log.projectId);
    const adminBundle = {
      userId: admin.userId,
      x25519: admin.identity.x25519.publicKey,
      ed25519: admin.identity.ed25519.publicKey,
    } as StoredBundle;
    await forged.admit(adminBundle);
    await forged.append({ type: "role-change", userId: admin.userId, role: "admin" });
    for (const [shown, matches] of [
      [log, true],
      [forged, false],
    ] as const) {
      const { keys, bundle } = await member();
      await sync(keys, shown);
      const code = await keys.memberSafetyCode(log.projectId, admin.userId, { admin: true });
      // The real admin's app computes it over the real root: equal only for the real history.
      expect(code === (await codeOf(admin, bundle, log))).toBe(matches);
    }
    // Only an admin of the replayed log has an invitee's code.
    const { keys } = await member();
    await sync(keys, forged);
    const notAdmin = keys.memberSafetyCode(log.projectId, ghost.userId, { admin: true });
    await expect(notAdmin).resolves.toMatch(/^\d{5}( \d{5}){5}$/);
    await forged.append({ type: "role-change", userId: ghost.userId, role: "viewer" });
    await sync(keys, forged);
    const demoted = await rejection(
      keys.memberSafetyCode(log.projectId, ghost.userId, { admin: true }),
    );
    expect(demoted.code).toBe("record-refused");
  });

  it("recovers an unreadable trust entry with a safety code", async () => {
    const { keys, bundle } = await member();
    const admin = person();
    const log = await ProjectLog.create(admin);
    await log.admit(bundle);
    await sync(keys, log);
    // Another identity's entry (as from a damaged store) cannot be read by this one.
    const stranger = generateIdentity();
    const foreign = trustStore(
      await trustStoreKey(stranger, bundle.userId),
      bundle.userId,
      hex(bundle.ed25519),
    );
    await foreign.saveProject(log.projectId, { state: null, alert: null });
    const blocked = await reload(bundle);
    expect(await sync(blocked, log)).toEqual({ alert: "unreadable" });
    const status = await blocked.resetTrust(log.projectId, log.entries, {
      userId: admin.userId,
      code: await codeOf(admin, bundle, log),
    });
    expect(status).toMatchObject({ alert: null, head: 3 });
  });
});

interface VectorEntry {
  readonly record: string;
  readonly signature: string;
  readonly fields: {
    readonly type: string;
    readonly seq: number;
    readonly signer: string;
  } & Record<string, unknown>;
}

describe("key-change history", () => {
  it("lists the signer of each key change of the vector log (keys-log.json)", async () => {
    const vector = JSON.parse(
      readFileSync(
        new URL("../../../../specs/ygg1/vectors/keys-log.json", import.meta.url),
        "utf8",
      ),
    ) as {
      projectId: string;
      entries: VectorEntry[];
      state: { invitations: Record<string, unknown>; processors: Record<string, unknown> };
    };
    const { keys } = await member();
    const entries = vector.entries.map((entry, n) => ({
      seq: entry.fields.seq,
      record: fromHex(entry.record),
      signature: fromHex(entry.signature),
      loggedAt: new Date(Date.UTC(2026, 0, 1 + n)).toISOString(),
    }));
    expect(await keys.syncLog(vector.projectId, 0, entries)).toMatchObject({ alert: null });

    const { changes } = await keys.keyHistory(vector.projectId);
    const expected = vector.entries
      .filter(({ fields }) => !["invitation", "manifest", "pipeline"].includes(fields.type))
      .map(({ fields }) => {
        const subject = (fields.subjectId ?? null) as string | null;
        const kind = {
          genesis: "founded",
          "member-key": fields.invitationId ? "admitted" : "key-changed",
          "role-change": "role-changed",
          epoch: "epoch",
          processor: "processor-registered",
          removal:
            subject && subject in vector.state.invitations
              ? "invitation-revoked"
              : subject && subject in vector.state.processors
                ? "processor-removed"
                : "removed",
        }[fields.type];
        return { seq: fields.seq, kind, signer: fields.signer };
      });
    expect(changes.map(({ seq, kind, signer }) => ({ seq, kind, signer }))).toEqual(expected);
    // Every key change of the vector is there, the ones bob signed as admin included.
    expect(new Set(changes.map((c) => c.signer)).size).toBe(2);
    expect(changes.every((c) => c.loggedAt)).toBe(true);
    const keyChange = changes.find((c) => c.kind === "key-changed");
    const record = vector.entries.find((e) => e.fields.seq === keyChange?.seq)?.fields;
    expect(keyChange).toMatchObject({
      subjectId: record?.userId,
      keys: `${record?.x25519}${record?.ed25519}`,
    });
  });

  it("keeps the history across syncs, and rebuilds one pinned before it existed", async () => {
    const known = await knownMember();
    const admin = person();
    const log = await ProjectLog.create(admin);
    await log.admit(known.bundle);
    await sync(known.keys, log);
    await log.publishEpoch(createProjectEpoch());
    await sync(known.keys, log);
    const kinds = async (keys = known.keys) =>
      (await keys.keyHistory(log.projectId)).changes.map((c) => c.kind);
    expect(await kinds()).toEqual(["founded", "admitted", "epoch"]);

    // An entry kept by an older client has a state but no history: the page reads from seq 1 again.
    const store = trustStore(
      await trustStoreKey(known.identity, known.bundle.userId),
      known.bundle.userId,
      hex(known.bundle.ed25519),
    );
    const stored = await store.project(log.projectId);
    if (!stored?.state) throw new Error("no state");
    await store.saveProject(log.projectId, { state: stored.state, alert: null });
    const again = await known.reopen();
    expect(await again.logCursor(log.projectId)).toBe(0);
    expect(await sync(again, log)).toMatchObject({ alert: null, head: 4 });
    expect(await kinds(again)).toEqual(["founded", "admitted", "epoch"]);
    expect(await again.logCursor(log.projectId)).toBe(3);
  });

  it("replays a state kept before YGG1 1.3 from seq 1 again", async () => {
    const known = await knownMember();
    const admin = person();
    const log = await ProjectLog.create(admin);
    await log.admit(known.bundle);
    const leaving = person();
    const invitationId = uuidv7();
    await log.append({ type: "invitation", invitationId, email: "l@x.org", role: "viewer" });
    await log.append({
      type: "member-key",
      userId: leaving.userId,
      invitationId,
      x25519: leaving.identity.x25519.publicKey,
      ed25519: leaving.identity.ed25519.publicKey,
    });
    await log.append({ type: "removal", subjectId: leaving.userId });
    await sync(known.keys, log);
    const store = trustStore(
      await trustStoreKey(known.identity, known.bundle.userId),
      known.bundle.userId,
      hex(known.bundle.ed25519),
    );
    const stored = await store.project(log.projectId);
    if (!stored?.state) throw new Error("no state");
    expect(stored.state.formerMembers.has(leaving.userId)).toBe(true);
    // As kept before 1.3: no former members (nor removal epochs). Their IDs would be free again.
    const { formerMembers: _, ...old } = stored.state;
    await store.saveProject(log.projectId, { ...stored, state: old as typeof stored.state });
    const again = await known.reopen();
    expect(await again.logCursor(log.projectId)).toBe(0);
    expect(await sync(again, log)).toMatchObject({ alert: null, head: 6 });
    const rebuilt = await store.project(log.projectId);
    expect(rebuilt?.state?.formerMembers.has(leaving.userId)).toBe(true);
    // The removed member's ID stays reserved: a processor under it is refused.
    await log.append({
      type: "processor",
      processorId: leaving.userId,
      entryId: "threshold",
      descriptorSha256: new Uint8Array(32),
      x25519: leaving.identity.x25519.publicKey,
      ed25519: leaving.identity.ed25519.publicKey,
      access: "per-job",
    });
    expect(await sync(again, log)).toMatchObject({ alert: "invalid" });
  });
  it("replays a history kept without invitation emails from seq 1 again (R1-L5)", async () => {
    const known = await knownMember();
    const log = await ProjectLog.create(person());
    const invitationId = uuidv7();
    await log.append({ type: "invitation", invitationId, email: "k@x.org", role: "viewer" });
    await log.append({
      type: "member-key",
      userId: known.bundle.userId,
      invitationId,
      x25519: known.bundle.x25519,
      ed25519: known.bundle.ed25519,
    });
    await sync(known.keys, log);
    const store = trustStore(
      await trustStoreKey(known.identity, known.bundle.userId),
      known.bundle.userId,
      hex(known.bundle.ed25519),
    );
    const stored = await store.project(log.projectId);
    const admitted = stored?.history?.find((change) => change.kind === "admitted");
    expect(admitted?.email).toBe("k@x.org");
    if (!stored?.history) throw new Error("no history");
    const old = stored.history.map(({ email: _, ...change }) => change);
    await store.saveProject(log.projectId, { ...stored, history: old });
    const again = await known.reopen();
    expect(await again.logCursor(log.projectId)).toBe(0);
    expect(await sync(again, log)).toMatchObject({ alert: null, head: 3 });
    const rebuilt = await store.project(log.projectId);
    expect(rebuilt?.history?.find((change) => change.kind === "admitted")?.email).toBe("k@x.org");
  });
});

describe("forgetting a project", () => {
  it("drops the index and the state, keeping the root and head to check a return", async () => {
    const { keys, bundle } = await member();
    const admin = person();
    const log = await ProjectLog.create(admin);
    await log.admit(bundle);
    await sync(keys, log);
    expect(await keys.saveIndex(log.projectId, new Uint8Array(64))).toBeGreaterThan(0);

    expect(await keys.forgetProject(log.projectId)).toBe(true);
    expect(await keys.forgetProject(log.projectId)).toBe(false);
    expect((await keys.keyHistory(log.projectId)).changes).toEqual([]);
    expect(await keys.logCursor(log.projectId)).toBe(0);
    await expect(keys.loadIndex(log.projectId)).rejects.toMatchObject({ code: "log-unverified" });

    // Coming back (re-invited): the same history continues, from seq 1, without an alert.
    expect(await sync(keys, log)).toMatchObject({ alert: null, head: 3 });
    expect(await keys.loadIndex(log.projectId)).toBeNull();
    expect((await keys.keyHistory(log.projectId)).changes).toHaveLength(2);

    // A history that ends before the pinned head, or has another origin, is an alert.
    await keys.forgetProject(log.projectId);
    const shorter = new ProjectLog(log.projectId, admin);
    for (const entry of log.entries.slice(0, 2)) await shorter.push(entry);
    expect(await sync(keys, shorter)).toEqual({ alert: "rollback" });
    const other = await knownMember();
    const forged = await ProjectLog.create(person(), log.projectId);
    await forged.admit(other.bundle);
    const fresh = await reload(bundle);
    // The rollback alert stays until a reset; a forged origin after a forget alerts as well.
    expect(await sync(fresh, forged)).toEqual({ alert: "rollback" });
    const second = await member();
    const project = await ProjectLog.create(person());
    await project.admit(second.bundle);
    await sync(second.keys, project);
    await second.keys.forgetProject(project.projectId);
    const impostor = await ProjectLog.create(person(), project.projectId);
    await impostor.admit(second.bundle);
    expect(await sync(second.keys, impostor)).toEqual({ alert: "root-changed" });
  });

  // G2-M4: a 404 must not reset the revision floors either, or the server could answer one and
  // then serve an older revision of a row this device verified.
  it("keeps the index's revision floors, and nothing else of it", async () => {
    const { keys, bundle } = await member();
    const log = await ProjectLog.create(person());
    await log.admit(bundle);
    await sync(keys, log);
    const index = new ProjectIndex();
    const row = "01928c4e-0000-7000-8000-0000000000aa";
    const encMeta = { enc: "", epoch: 1, keyMode: "derived" as const, revision: 3 };
    const at = "2026-10-04T10:00:00Z";
    index.apply(
      "patient",
      [
        {
          id: row,
          siteId: row,
          encMeta,
          createdAt: at,
          updatedAt: at,
          deletedAt: null,
          completion: {},
        },
      ],
      [{ id: row, meta: { kind: "patient", pseudonym: "P-001" }, revision: 3 }],
    );
    expect(await keys.saveIndex(log.projectId, index.serialize())).toBeGreaterThan(0);

    expect(await keys.forgetProject(log.projectId)).toBe(true);
    expect(await keys.forgetProject(log.projectId)).toBe(false);
    await sync(keys, log);
    const kept = await keys.loadIndex(log.projectId);
    const back = kept && ProjectIndex.fromKept(kept.snapshot, kept.deltas);
    expect(back?.holdsRows()).toBe(false);
    expect(back?.patients.size).toBe(0);
    expect(back?.since("patient")).toBeUndefined();
    expect(back?.minRevision(row)).toBe(3);
  });

  it("forgets the projects the list no longer names", async () => {
    const { keys, bundle } = await member();
    const listed = await ProjectLog.create(person());
    await listed.admit(bundle);
    const left = await ProjectLog.create(person());
    await left.admit(bundle);
    for (const log of [listed, left]) {
      await sync(keys, log);
      expect(await keys.saveIndex(log.projectId, new Uint8Array(64))).toBeGreaterThan(0);
    }
    expect(await keys.forgetUnlisted([listed.projectId])).toEqual([left.projectId]);
    expect(await keys.logCursor(left.projectId)).toBe(0);
    expect(await keys.logCursor(listed.projectId)).toBeGreaterThan(0);
    // Forgotten once: its floors-only snapshot is not forgotten again.
    expect(await keys.forgetUnlisted([listed.projectId])).toEqual([]);
  });
});

/** A member whose identity the test knows, unlocked in a worker with its device key. */
async function knownMember(): Promise<{
  keys: ReturnType<typeof worker>;
  bundle: StoredBundle;
  identity: Identity;
  reopen: () => Promise<ReturnType<typeof worker>>;
}> {
  const identity = generateIdentity();
  const userId = uuidv7();
  const key = await generateDeviceKey();
  const { bundle } = await createKeyBundle(identity, userId, [{ kind: "device", key }]);
  await putDeviceKey({ userId, slotId: bundle.slots[0]?.id ?? "", key });
  const stored: StoredBundle = {
    userId,
    x25519: bundle.publicKeys.x25519,
    ed25519: bundle.publicKeys.ed25519,
    sealed: bundle.sealed,
    slots: bundle.slots,
  };
  const reopen = async () => {
    const keys = worker();
    await keys.unlock(stored, { kind: "device" });
    return keys;
  };
  return { keys: await reopen(), bundle: stored, identity, reopen };
}
