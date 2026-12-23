// @vitest-environment node
import "fake-indexeddb/auto";
import {
  decodeRecord,
  generateIdentity,
  openKey,
  publicKeyOf,
  ready,
  replayLog,
  sealSmallObject,
  uuidv7,
} from "@yggdrasil/crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { DRAFT_KINDS, draftStore, LEGACY_DRAFT_KINDS, legacyKindOf } from "./drafts.ts";
import { member, ProjectLog, person, rejection, sync, worker } from "./testing.ts";

// Setting a project up from its creator's worker: the genesis record, epoch 1 and the manifest
// record; and the encrypted draft store (specs/ygg1 §10.2). `ProjectLog` plays the server.

beforeAll(ready);

/** A project shell whose creator is the worker under test, with the genesis record posted. */
async function creator() {
  const { keys, bundle } = await member();
  const log = new ProjectLog(uuidv7(), person());
  await log.push(await keys.signGenesis(log.projectId));
  return { keys, bundle, log };
}

describe("project setup", () => {
  it("starts the log with the creator's keys and refuses a second genesis", async () => {
    const { keys, bundle, log } = await creator();
    const state = await replayLog(log.projectId, log.entries);
    const creatorKeys = state.members.get(bundle.userId);
    expect(creatorKeys?.x25519).toEqual(bundle.x25519);
    expect(creatorKeys?.ed25519).toEqual(bundle.ed25519);
    expect((await keys.signGenesis(uuidv7())).signer).toBe(bundle.userId);

    const status = await sync(keys, log);
    expect(status.alert).toBeNull();
    expect((await rejection(keys.signGenesis(log.projectId))).code).toBe("record-refused");
  });

  it("creates epoch 1 wrapped to the log's members, once", async () => {
    const { keys, bundle, log } = await creator();
    expect((await rejection(keys.createFirstEpoch(log.projectId, "e2e"))).code).toBe(
      "log-unverified",
    );
    await sync(keys, log);
    const first = await keys.createFirstEpoch(log.projectId, "e2e");
    expect(first.wraps.map((wrap) => wrap.recipientId)).toEqual([bundle.userId]);
    await log.push(first.record);
    const status = await sync(keys, log);
    expect(status.alert === null && status.epoch).toBe(1);

    const wrap = first.wraps[0];
    if (!wrap) throw new Error("no wrap");
    expect(await keys.openWrap(log.projectId, { epoch: 1, key: wrap.key, chain: [] })).toEqual([1]);
    const object = { context: { type: "project-text" }, objectId: uuidv7() } as const;
    const { epoch, sealed } = await keys.sealSmall(log.projectId, object, new Uint8Array([7]));
    expect(epoch).toBe(1);
    expect(await keys.openSmall(log.projectId, 1, object, sealed)).toEqual(new Uint8Array([7]));
    expect((await rejection(keys.createFirstEpoch(log.projectId, "e2e"))).code).toBe(
      "record-refused",
    );
  });

  it("wraps every epoch to the escrow key of an open project's log, and only then", async () => {
    const { keys, log } = await creator();
    await sync(keys, log);
    const plain = await keys.createFirstEpoch(log.projectId, "e2e");
    expect(plain.escrow).toBeNull();

    const escrow = generateIdentity().x25519;
    await log.push(await keys.signEscrow(log.projectId, escrow.publicKey));
    const status = await sync(keys, log);
    expect(status.alert === null && status.open).toBe(true);
    const first = await keys.createFirstEpoch(log.projectId, "server");
    if (!first.escrow) throw new Error("no escrow wrap");
    await log.push(first.record);
    const state = await replayLog(log.projectId, log.entries);
    const opened = await openKey(escrow.privateKey, first.escrow, {
      purpose: "bound-epoch-key",
      subjectId: log.projectId,
      epoch: 1,
      root: state.root,
    });
    expect(publicKeyOf(opened)).toEqual(state.epochs.get(1)?.publicKey);
    await sync(keys, log);
    // A keyed project never becomes open.
    expect((await rejection(keys.signEscrow(log.projectId, escrow.publicKey))).code).toBe(
      "record-refused",
    );
  });

  it("keys an end-to-end encrypted project only on a log this account founded", async () => {
    const refusal = async (keys: Awaited<ReturnType<typeof creator>>["keys"], log: ProjectLog) => {
      expect((await sync(keys, log)).alert).toBeNull();
      const error = await rejection(keys.createFirstEpoch(log.projectId, "e2e"));
      expect(error.code).toBe("not-the-founder");
    };
    // The server's key named in the creator's own history: it would hold the project key.
    const named = await creator();
    await sync(named.keys, named.log);
    const server = generateIdentity();
    await named.log.push(await named.keys.signEscrow(named.log.projectId, server.x25519.publicKey));
    await refusal(named.keys, named.log);

    // A history someone else started, in which this account is an ordinary admin.
    const { keys, bundle } = await member();
    const founder = person();
    const log = new ProjectLog(uuidv7(), founder);
    const invitationId = uuidv7();
    await log.append({
      type: "genesis",
      x25519: founder.identity.x25519.publicKey,
      ed25519: founder.identity.ed25519.publicKey,
    });
    await log.append({ type: "invitation", invitationId, email: "a@example.org", role: "admin" });
    await log.append({
      type: "member-key",
      userId: bundle.userId,
      invitationId,
      x25519: bundle.x25519,
      ed25519: bundle.ed25519,
    });
    await refusal(keys, log);

    // Under this account's own ID, but with keys that are not this browser's.
    const other = await member();
    const impostor = { userId: other.bundle.userId, identity: generateIdentity() };
    const forged = new ProjectLog(uuidv7(), impostor);
    await forged.append({
      type: "genesis",
      x25519: impostor.identity.x25519.publicKey,
      ed25519: impostor.identity.ed25519.publicKey,
    });
    await refusal(other.keys, forged);
  });

  it("never keys a server-encrypted project end to end", async () => {
    const { keys, log } = await creator();
    await sync(keys, log);
    const error = await rejection(keys.createFirstEpoch(log.projectId, "server"));
    expect(error.code).toBe("not-the-founder");
  });

  it("makes the server an admin only where the verified log is open (YGG1 1.16)", async () => {
    const { keys, bundle, log } = await creator();
    await sync(keys, log);
    const server = { userId: log.projectId, identity: generateIdentity() };
    const signer = server.identity.ed25519.publicKey;
    // End-to-end encrypted: the server is no admin, whatever it asks.
    expect((await rejection(keys.signServerAdmin(log.projectId, signer))).code).toBe(
      "record-refused",
    );
    await log.push(await keys.signEscrow(log.projectId, server.identity.x25519.publicKey));
    await sync(keys, log);
    // A log that names no signing key of the server yet (before 1.11) names it first.
    const records = await keys.signServerAdmin(log.projectId, signer);
    expect(records.map(({ record }) => decodeRecord(record).type)).toEqual([
      "escrow-signer",
      "invitation",
      "member-key",
    ]);
    for (const record of records) await log.push(record);
    const joined = await sync(keys, log);
    expect(joined.alert === null && joined.serverAdmits && joined.serverIsAdmin).toBe(true);
    expect(joined.alert === null && joined.admins).toEqual([bundle.userId, log.projectId]);
    expect((await rejection(keys.signServerAdmin(log.projectId, signer))).code).toBe(
      "record-refused",
    );
    const first = await keys.createFirstEpoch(log.projectId, "server");
    await log.push(first.record);
    await sync(keys, log);
    const own = first.wraps[0];
    if (!own) throw new Error("no wrap");
    await keys.openWrap(log.projectId, { epoch: 1, key: own.key, chain: [] });

    // The server admits an invitee; the admin's worker lists it as the server's.
    const invitee = person();
    const invitationId = uuidv7();
    const invitation = { type: "invitation", invitationId, email: "i@example.org", role: "viewer" };
    await log.push(await keys.signLogRecord(log.projectId, invitation as never));
    await log.append(
      {
        type: "escrow-admission",
        userId: invitee.userId,
        invitationId,
        x25519: invitee.identity.x25519.publicKey,
        ed25519: invitee.identity.ed25519.publicKey,
      },
      server,
    );
    const admitted = await sync(keys, log);
    expect(admitted.alert === null && admitted.members).toContain(invitee.userId);
    const history = await keys.keyHistory(log.projectId);
    const change = history.changes.find((c) => c.subjectId === invitee.userId);
    expect(change).toMatchObject({ kind: "admitted", byServer: true, email: "i@example.org" });
    expect(history.changes.some((c) => c.kind === "server-signer")).toBe(true);

    // Removing a member of an open project does not rotate, and nothing waits for a rotation.
    const removal = await keys.removeMember(log.projectId, {
      userId: invitee.userId,
      invitationId,
    });
    expect(removal.rotation).toBeNull();
    await log.push(removal.removal);
    await sync(keys, log);
    const object = { context: { type: "project-text" }, objectId: uuidv7() } as const;
    expect((await keys.sealSmall(log.projectId, object, new Uint8Array([1]))).epoch).toBe(1);
  });

  it("takes what the server signs as an admin of an open project's log (YGG1 1.16)", async () => {
    const { keys, log } = await creator();
    await sync(keys, log);
    const server = { userId: log.projectId, identity: generateIdentity() };
    await log.push(await keys.signEscrow(log.projectId, server.identity.x25519.publicKey));
    await sync(keys, log);
    for (const record of await keys.signServerAdmin(
      log.projectId,
      server.identity.ed25519.publicKey,
    )) {
      await log.push(record);
    }
    await sync(keys, log);
    const first = await keys.createFirstEpoch(log.projectId, "server");
    // The server is wrapped the key as any member of the log.
    expect(first.wraps.map((wrap) => wrap.recipientId)).toContain(log.projectId);
    await log.push(first.record);

    const admin = person();
    const invitationId = uuidv7();
    await log.append(
      { type: "invitation", invitationId, email: "a@example.org", role: "admin" },
      server,
    );
    const bind = (who: typeof admin, invitation: string | null) =>
      log.append(
        {
          type: "member-key",
          userId: admin.userId,
          invitationId: invitation,
          x25519: who.identity.x25519.publicKey,
          ed25519: who.identity.ed25519.publicKey,
        },
        server,
      );
    await bind(admin, invitationId);
    const reset = person();
    await bind(reset, null);
    const status = await sync(keys, log);
    expect(status.alert === null && status.admins).toContain(admin.userId);
    // Their new keys are the log's: no admin has a number to compare.
    const candidate = {
      userId: admin.userId,
      email: "a@example.org",
      invitationId,
      x25519: reset.identity.x25519.publicKey,
      ed25519: reset.identity.ed25519.publicKey,
    };
    expect(await keys.reviewKey(log.projectId, candidate)).toEqual({ kind: "bound" });

    // They start over again, and this admin says it was them: no code to compare in an open project.
    const own = first.wraps.find((wrap) => wrap.recipientId !== log.projectId);
    if (!own) throw new Error("no wrap");
    await keys.openWrap(log.projectId, { epoch: 1, key: own.key, chain: [] });
    const again = person().identity;
    const admission = await keys.admitMember(
      log.projectId,
      { ...candidate, x25519: again.x25519.publicKey, ed25519: again.ed25519.publicKey },
      { confirmed: true, withoutCode: true },
    );
    await log.push(admission.record);
    expect((await sync(keys, log)).alert).toBeNull();
  });

  it("stops trusting an end-to-end encrypted project whose server signs as an admin", async () => {
    const { keys, bundle, log } = await creator();
    await sync(keys, log);
    await log.push((await keys.createFirstEpoch(log.projectId, "e2e")).record);
    await sync(keys, log);
    const server = { userId: log.projectId, identity: generateIdentity() };
    expect(
      (await rejection(keys.signServerAdmin(log.projectId, server.identity.ed25519.publicKey)))
        .code,
    ).toBe("record-refused");
    const stolen = person().identity;
    await log.append(
      {
        type: "member-key",
        userId: bundle.userId,
        invitationId: null,
        x25519: stolen.x25519.publicKey,
        ed25519: stolen.ed25519.publicKey,
      },
      server,
    );
    expect((await sync(keys, log)).alert).toBe("invalid");
  });

  it("refuses a server-signed admission in an end-to-end encrypted log", async () => {
    const { keys, log } = await creator();
    await sync(keys, log);
    await log.push((await keys.createFirstEpoch(log.projectId, "e2e")).record);
    await sync(keys, log);
    const invitee = person();
    const invitationId = uuidv7();
    const invitation = { type: "invitation", invitationId, email: "i@example.org", role: "viewer" };
    await log.push(await keys.signLogRecord(log.projectId, invitation as never));
    await log.append(
      {
        type: "escrow-admission",
        userId: invitee.userId,
        invitationId,
        x25519: invitee.identity.x25519.publicKey,
        ed25519: invitee.identity.ed25519.publicKey,
      },
      { userId: log.projectId, identity: generateIdentity() },
    );
    expect((await sync(keys, log)).alert).toBe("invalid");
  });

  it("signs a manifest record on the head", async () => {
    const { keys, log } = await creator();
    await sync(keys, log);
    const sha256 = new Uint8Array(32).fill(9);
    await log.push(
      await keys.signLogRecord(log.projectId, { type: "manifest", version: 1, sha256 }),
    );
    const state = await replayLog(log.projectId, log.entries);
    expect(state.head.seq).toBe(2);
  });
});

describe("drafts", () => {
  it("are stored encrypted, per identity and kind, until deleted", async () => {
    const { keys, bundle } = await member();
    const projectId = uuidv7();
    expect(await keys.loadDraft("manifest", projectId)).toBeNull();
    const text = '{"manifest":"Glioma follow-up"}';
    await keys.saveDraft("manifest", projectId, text);
    expect(await keys.loadDraft("manifest", projectId)).toBe(text);
    // Another kind of the same project is another draft.
    expect(await keys.loadDraft("basics", projectId)).toBeNull();

    const raw = await rawDraft(bundle.userId, `manifest:${projectId}`);
    expect(Object.keys(raw as object).sort()).toEqual(["enc", "id", "userId"]);
    expect(new TextDecoder().decode((raw as { enc: Uint8Array }).enc)).not.toContain("Glioma");

    await keys.lock();
    expect((await rejection(keys.loadDraft("manifest", projectId))).code).toBe("locked");
    await keys.unlock(bundle, { kind: "device" });
    expect(await keys.loadDraft("manifest", projectId)).toBe(text);

    // A new identity of the same account (after starting over) reads nothing.
    const other = worker();
    await other.startOver(bundle.userId);
    expect(await other.loadDraft("manifest", projectId)).toBeNull();

    await keys.deleteDraft("manifest", projectId);
    expect(await keys.loadDraft("manifest", projectId)).toBeNull();
  });

  it("keeps kinds apart whatever project IDs the server chooses (R1-L11)", async () => {
    // The reviewer's case: the operator gives project Y the ID of X with the last byte XORed by
    // 0x71 ^ 0xb5, so that Y's Basics draft and X's kept upload had one storage ID.
    const store = draftStore(new Uint8Array(32).fill(7), uuidv7());
    const x = "01928f3e-7b1a-7c2d-8e4f-a1b2c3d4e5f6";
    const y = `${x.slice(0, -2)}${(0xf6 ^ 0x71 ^ 0xb5).toString(16).padStart(2, "0")}`;
    const kept = JSON.stringify({ v: 1, patients: [], mapping: [["MRN-1", "P-1"]], run: { v: 1 } });
    await store.write("upload", x, kept);
    expect(await store.read("basics", y)).toBeNull();
    await store.write("basics", y, JSON.stringify({ format: 1, fields: {} }));
    await store.remove("basics", y);
    expect(await store.read("upload", x)).toBe(kept);
    // Any project ID, the user's own and the other kinds' included: one draft each.
    for (const kind of DRAFT_KINDS) {
      for (const id of [x, y])
        expect(await store.read(kind, id)).toBe(kind === "upload" && id === x ? kept : null);
    }
  });

  it("reads only a draft of the kind asked for, whatever the storage key holds", async () => {
    const userId = uuidv7();
    const key = new Uint8Array(32).fill(9);
    const store = draftStore(key, userId);
    const projectId = uuidv7();
    await store.write("upload", projectId, "{}");
    // An entry of another kind put under this kind's storage key does not read as this kind.
    const raw = (await rawDraft(userId, `upload:${projectId}`)) as { enc: Uint8Array };
    await putRawDraft({ userId, id: `basics:${projectId}`, enc: raw.enc });
    expect(await store.read("basics", projectId)).toBeNull();
    expect(await store.read("upload", projectId)).toBe("{}");
  });

  it("moves the drafts of the earlier layout to their kind, by what they hold (R1-L11)", async () => {
    const userId = uuidv7();
    const key = new Uint8Array(32).fill(11);
    const projectId = "01928f3e-7b1a-7c2d-8e4f-a1b2c3d4e5f6";
    const masked = (mask: number) =>
      `${projectId.slice(0, -2)}${(0xf6 ^ mask).toString(16).padStart(2, "0")}`;
    const texts = {
      manifest: JSON.stringify({ format: 1, manifest: "{}" }),
      basics: JSON.stringify({ format: 1, fields: { title: { value: "t", base: "" } } }),
      upload: JSON.stringify({ v: 1, patients: [], mapping: [], run: { v: 1 } }),
      "export-form": JSON.stringify({ v: 1, worker: "", destination: "host" }),
      descriptors: JSON.stringify({ v: 1, descriptors: [] }),
    } as const;
    const legacy = {
      manifest: projectId,
      basics: masked(0xb5),
      upload: masked(0x71),
      "export-form": masked(0x5e),
      descriptors: masked(0x3c),
    };
    for (const kind of LEGACY_DRAFT_KINDS) {
      const enc = sealSmallObject(key, new TextEncoder().encode(texts[kind]), {
        type: "draft-store",
        objectId: legacy[kind],
      });
      await putRawDraft({ userId, id: legacy[kind], enc });
    }
    // A draft another identity sealed stays where it is, unread.
    const foreign = sealSmallObject(new Uint8Array(32), new TextEncoder().encode(texts.upload), {
      type: "draft-store",
      objectId: masked(0x01),
    });
    await putRawDraft({ userId, id: masked(0x01), enc: foreign });

    const store = draftStore(key, userId);
    for (const kind of LEGACY_DRAFT_KINDS) {
      expect(await store.read(kind, projectId)).toBe(texts[kind]);
    }
    for (const kind of LEGACY_DRAFT_KINDS) {
      expect(await rawDraft(userId, legacy[kind])).toBeUndefined();
    }
    expect(await rawDraft(userId, masked(0x01))).toBeDefined();
    expect(legacyKindOf("not json")).toBeUndefined();
  });
});

function draftsDb<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open("ygg-drafts");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const request = run(open.result.transaction("entries", mode).objectStore("entries"));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error);
      open.result.close();
    };
  });
}

const rawDraft = (userId: string, id: string) =>
  draftsDb<unknown>("readonly", (s) => s.get([userId, id]));
const putRawDraft = (entry: { userId: string; id: string; enc: Uint8Array }) =>
  draftsDb<unknown>("readwrite", (s) => s.put(entry));
