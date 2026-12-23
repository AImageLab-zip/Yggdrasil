// @vitest-environment node
import "fake-indexeddb/auto";
import {
  createProjectEpoch,
  type EpochWrap,
  generateIdentity,
  openEpochChain,
  projectSafetyCode,
  ready,
  recordHash,
  replayLog,
  rotateEpoch,
  safetyCode,
  uuidv7,
  wrapEpochKeyFor,
} from "@yggdrasil/crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { keyChanges, pendingRotation } from "./keyChanges.ts";
import type { KeyCandidate } from "./service.ts";
import { member, ProjectLog, person, rejection, sync } from "./testing.ts";

// An admin's worker: signing on the verified head, the wrap policy (specs/ygg1 §14.3) and
// removals with their rotation. `ProjectLog` is the server; its creator is another admin.

beforeAll(ready);

const ADMIN_EMAIL = "admin@example.org";

/** A keyed project whose second admin is the worker under test, holding the epoch-1 key. */
async function adminWorker() {
  const { keys, bundle } = await member();
  const log = await ProjectLog.create(person());
  const invitationId = uuidv7();
  await log.append({ type: "invitation", invitationId, email: ADMIN_EMAIL, role: "admin" });
  await log.append({
    type: "member-key",
    userId: bundle.userId,
    invitationId,
    x25519: bundle.x25519,
    ed25519: bundle.ed25519,
  });
  const epoch = createProjectEpoch();
  await log.publishEpoch(epoch);
  await sync(keys, log);
  const key = await wrapEpochKeyFor(log.projectId, epoch, bundle.x25519);
  await keys.openWrap(log.projectId, { epoch: 1, key, chain: [] });
  return { keys, bundle, log, epoch };
}

/** Someone with keys of their own, invited (in the log) by the creator. */
async function invitee(log: ProjectLog, email = `${uuidv7()}@example.org`) {
  const { keys, bundle } = await member();
  const invitationId = uuidv7();
  await log.append({ type: "invitation", invitationId, email, role: "annotator" });
  const candidate: KeyCandidate = {
    userId: bundle.userId,
    email,
    invitationId,
    x25519: bundle.x25519,
    ed25519: bundle.ed25519,
  };
  return { keys, bundle, candidate };
}

/** Opens a wrap with `privateKey`, checked against the log as a member's client does. */
async function openWith(log: ProjectLog, privateKey: Uint8Array, wrap: EpochWrap) {
  const state = await replayLog(log.projectId, log.entries);
  return openEpochChain(log.projectId, privateKey, wrap, state.epochs);
}

describe("signing records", () => {
  it("signs on the verified head, and refuses what the log would refuse", async () => {
    const { keys, bundle, log } = await adminWorker();
    const invitationId = uuidv7();
    const signed = await keys.signLogRecord(log.projectId, {
      type: "invitation",
      invitationId,
      email: "new@example.org",
      role: "viewer",
    });
    expect(signed.signer).toBe(bundle.userId);
    await log.push(signed);
    const state = await replayLog(log.projectId, log.entries);
    expect(state.invitations.get(invitationId)?.status).toBe("pending");

    // A role the member already has, and a member's removal without a rotation.
    await sync(keys, log);
    const same = keys.signLogRecord(log.projectId, {
      type: "role-change",
      userId: bundle.userId,
      role: "admin",
    });
    expect((await rejection(same)).code).toBe("record-refused");
    // A pending invitation is revoked by a removal without rotation.
    const revoke = await keys.removeMember(log.projectId, { userId: uuidv7(), invitationId });
    expect(revoke.rotation).toBeNull();
    await log.push(revoke.removal);
    const revoked = await replayLog(log.projectId, log.entries);
    expect(revoked.invitations.get(invitationId)?.status).toBe("revoked");
    await sync(keys, log);
    const again = keys.removeMember(log.projectId, { userId: uuidv7(), invitationId });
    expect((await rejection(again)).code).toBe("record-refused");
  });
});

describe("wrap policy", () => {
  it("admits an invited, never-seen key without asking", async () => {
    const { keys, log, epoch } = await adminWorker();
    const { candidate, bundle, keys: theirs } = await invitee(log);
    await sync(keys, log);
    expect(await keys.reviewKey(log.projectId, candidate)).toEqual({ kind: "auto" });

    const admission = await keys.admitMember(log.projectId, candidate, { confirmed: false });
    await log.push(admission.record);
    const state = await replayLog(log.projectId, log.entries);
    expect(state.members.get(bundle.userId)?.role).toBe("annotator");

    // The invitee's worker opens the wrap to the project's epoch key.
    await sync(theirs, log);
    expect(await theirs.openWrap(log.projectId, { ...admission.wrap, chain: [] })).toEqual([1]);
    expect(admission.wrap.epoch).toBe(epoch.epoch);
    // Bound now: nothing more to wrap.
    await sync(keys, log);
    expect(await keys.reviewKey(log.projectId, candidate)).toEqual({ kind: "bound" });
  });

  it("asks for the safety code when a member's keys change", async () => {
    const { keys, bundle: admin, log } = await adminWorker();
    const { candidate } = await invitee(log);
    await sync(keys, log);
    await log.push((await keys.admitMember(log.projectId, candidate, { confirmed: false })).record);
    await sync(keys, log);

    // An identity reset: the same account, new keys.
    const fresh = generateIdentity();
    const reset = {
      ...candidate,
      x25519: fresh.x25519.publicKey,
      ed25519: fresh.ed25519.publicKey,
    };
    // The project safety code over the pinned root (§15.1), as the member's app shows it.
    const code = await projectSafetyCode(await recordHash(log.at(1).record), admin, reset);
    expect(await keys.reviewKey(log.projectId, reset)).toEqual({
      kind: "confirm",
      reason: "key-change",
      safetyCode: code,
    });
    expect(code).not.toBe(await safetyCode(admin, reset));
    const unconfirmed = keys.admitMember(log.projectId, reset, { confirmed: false });
    expect((await rejection(unconfirmed)).code).toBe("confirmation-required");
    // Saying it was them, without the code, is for open projects: not for this one, whatever a
    // server that calls it open has the page ask.
    const word = keys.admitMember(log.projectId, reset, { confirmed: true, withoutCode: true });
    expect((await rejection(word)).code).toBe("confirmation-required");

    const admission = await keys.admitMember(log.projectId, reset, { confirmed: true });
    await log.push(admission.record);
    const state = await replayLog(log.projectId, log.entries);
    expect(state.members.get(candidate.userId)?.x25519).toEqual(fresh.x25519.publicKey);
    const opened = await openWith(log, fresh.x25519.privateKey, { ...admission.wrap, chain: [] });
    expect([...opened.keys()]).toEqual([1]);

    // The old keys still open epoch 1: the admin's app offers a rotation (R1-L3), whose wraps
    // go to the members' keys of the log, the new ones included, never to the old ones.
    await sync(keys, log);
    const rotation = await keys.rotateProjectKey(log.projectId);
    await log.push(rotation.record);
    expect(await sync(keys, log)).toMatchObject({ alert: null, epoch: 2 });
    const wrap = rotation.wraps.find((w) => w.recipientId === candidate.userId);
    if (!wrap) throw new Error("no wrap for the member");
    const second = await openWith(log, fresh.x25519.privateKey, {
      epoch: 2,
      key: wrap.key,
      chain: [],
    });
    expect([...second.keys()]).toEqual([2]);
    const { members } = await replayLog(log.projectId, log.entries);
    expect(rotation.wraps.map((w) => w.recipientId).sort()).toEqual([...members.keys()].sort());
  });

  it("asks for keys it has seen before, for the same account or another", async () => {
    const { keys, log } = await adminWorker();
    const { candidate: known } = await invitee(log);
    await sync(keys, log);
    await log.push((await keys.admitMember(log.projectId, known, { confirmed: false })).record);

    // A second project: the same person with other keys, and someone presenting their keys.
    const other = await ProjectLog.create(person());
    const again = (await invitee(other, known.email)).candidate;
    const sameAccount = { ...again, userId: known.userId };
    const copier = (await invitee(other)).candidate;
    const copied = { ...copier, x25519: known.x25519, ed25519: known.ed25519 };
    await sync(keys, log); // Notes the admitted member's keys as seen.
    await sync(keys, other);

    expect(await keys.reviewKey(other.projectId, sameAccount)).toMatchObject({
      kind: "confirm",
      reason: "known-person",
    });
    expect(await keys.reviewKey(other.projectId, copied)).toMatchObject({
      kind: "confirm",
      reason: "keys-of-another",
    });
  });

  it("knows a person by the signed invitation email, under any account ID (R1-L5)", async () => {
    const { keys, log } = await adminWorker();
    const { candidate: bob } = await invitee(log, "Bob@example.org");
    await sync(keys, log);
    await log.push((await keys.admitMember(log.projectId, bob, { confirmed: false })).record);
    await sync(keys, log);

    // A second project invites the same email. The server presents keys of its own, under
    // Bob's account or under an account it minted for the occasion: both wait for a code.
    const other = await ProjectLog.create(person());
    const invitationId = uuidv7();
    await other.append({
      type: "invitation",
      invitationId,
      email: "bob@example.org",
      role: "viewer",
    });
    await sync(keys, other);
    const server = generateIdentity();
    const forged: KeyCandidate = {
      userId: bob.userId,
      email: "bob@example.org",
      invitationId,
      x25519: server.x25519.publicKey,
      ed25519: server.ed25519.publicKey,
    };
    for (const candidate of [forged, { ...forged, userId: uuidv7() }]) {
      expect(await keys.reviewKey(other.projectId, candidate)).toMatchObject({
        kind: "confirm",
        reason: "known-person",
      });
      const refused = keys.admitMember(other.projectId, candidate, { confirmed: false });
      expect((await rejection(refused)).code).toBe("confirmation-required");
    }
    // Bob's own keys under another account ID: keys of another account, a code too.
    expect(
      await keys.reviewKey(other.projectId, {
        ...bob,
        userId: uuidv7(),
        invitationId,
        email: "bob@example.org",
      }),
    ).toMatchObject({ kind: "confirm", reason: "keys-of-another" });
  });

  it("knows a removed member from the history, on a device that synced after (R1-L5)", async () => {
    const { keys, log, epoch } = await adminWorker();
    // The creator admits and removes Leah before this worker reads the log again.
    const leah = person();
    const first = uuidv7();
    await log.append({
      type: "invitation",
      invitationId: first,
      email: "leah@example.org",
      role: "viewer",
    });
    await log.append({
      type: "member-key",
      userId: leah.userId,
      invitationId: first,
      x25519: leah.identity.x25519.publicKey,
      ed25519: leah.identity.ed25519.publicKey,
    });
    await log.append({ type: "removal", subjectId: leah.userId });
    await log.publishEpoch((await rotateEpoch(log.projectId, epoch)).next);
    const again = uuidv7();
    await log.append({
      type: "invitation",
      invitationId: again,
      email: "leah@example.org",
      role: "viewer",
    });
    await sync(keys, log);

    const server = generateIdentity();
    const forged: KeyCandidate = {
      userId: uuidv7(),
      email: "leah@example.org",
      invitationId: again,
      x25519: server.x25519.publicKey,
      ed25519: server.ed25519.publicKey,
    };
    expect(await keys.reviewKey(log.projectId, forged)).toMatchObject({
      kind: "confirm",
      reason: "known-person",
    });
    expect(await keys.reviewKey(log.projectId, { ...forged, userId: leah.userId })).toMatchObject({
      kind: "confirm",
      reason: "known-person",
    });
  });

  it("wraps nothing to keys the log does not invite", async () => {
    const { keys, log } = await adminWorker();
    const { candidate } = await invitee(log);
    await sync(keys, log);
    const strangers: KeyCandidate[] = [
      { ...candidate, email: "someone-else@example.org" },
      { ...candidate, invitationId: uuidv7() },
      { ...candidate, invitationId: null },
    ];
    for (const stranger of strangers) {
      expect(await keys.reviewKey(log.projectId, stranger)).toEqual({ kind: "unknown" });
      const refused = keys.admitMember(log.projectId, stranger, { confirmed: true });
      expect((await rejection(refused)).code).toBe("record-refused");
    }
  });
});

describe("removal", () => {
  it("rotates the epoch and wraps to the remaining members only", async () => {
    const { keys, bundle: admin, log } = await adminWorker();
    const staying = await invitee(log);
    const leaving = await invitee(log);
    await sync(keys, log);
    for (const { candidate } of [staying, leaving]) {
      await log.push(
        (await keys.admitMember(log.projectId, candidate, { confirmed: false })).record,
      );
      await sync(keys, log);
    }

    const { removal, rotation } = await keys.removeMember(log.projectId, leaving.candidate);
    if (!rotation) throw new Error("a member's removal rotates the epoch");
    await log.push(removal);
    await log.push(rotation.record);
    const state = await replayLog(log.projectId, log.entries);
    expect(state.epoch).toBe(2);
    expect(state.members.has(leaving.bundle.userId)).toBe(false);
    expect(rotation.wraps.map((w) => w.recipientId).sort()).toEqual(
      [log.admin.userId, admin.userId, staying.bundle.userId].sort(),
    );

    // A remaining member opens epoch 2, and epoch 1 through the chain.
    await sync(staying.keys, log);
    const wrap = rotation.wraps.find((w) => w.recipientId === staying.bundle.userId);
    expect(wrap).toBeDefined();
    const chain = [{ epoch: 1, key: rotation.chain }];
    expect(
      await staying.keys.openWrap(log.projectId, {
        epoch: 2,
        key: wrap?.key ?? new Uint8Array(),
        chain,
      }),
    ).toEqual([1, 2]);
    // The removed member receives nothing of epoch 2.
    expect(rotation.wraps.some((w) => w.recipientId === leaving.bundle.userId)).toBe(false);
  });

  it("seals nothing under an epoch older than an object it was shown (L19)", async () => {
    const { keys, bundle, log } = await adminWorker();
    await sync(keys, log);
    const object = { context: { type: "project-text" }, objectId: uuidv7() } as const;
    expect((await keys.sealSmall(log.projectId, object, new Uint8Array(1))).epoch).toBe(1);

    // Another admin rotated; the server shows this tab an object of epoch 2 but withholds the
    // epoch record: the object does not open, and nothing more is sealed under epoch 1.
    const rotation = await keys.rotateProjectKey(log.projectId);
    await rejection(keys.openSmall(log.projectId, 2, object, new Uint8Array(80)));
    const refused = await rejection(keys.sealSmall(log.projectId, object, new Uint8Array(1)));
    expect(refused.code).toBe("epoch-behind");

    // Once the log shows the rotation, sealing goes on under epoch 2.
    await log.push(rotation.record);
    await sync(keys, log);
    const wrap = rotation.wraps.find((w) => w.recipientId === bundle.userId);
    if (!wrap) throw new Error("a wrap to the admin");
    await keys.openWrap(log.projectId, { epoch: 2, key: wrap.key, chain: [] });
    expect((await keys.sealSmall(log.projectId, object, new Uint8Array(1))).epoch).toBe(2);
  });

  it("seals nothing new while a removal waits for its rotation (G2-I2)", async () => {
    const { keys, bundle, log } = await adminWorker();
    const leaving = await invitee(log);
    await sync(keys, log);
    await log.push(
      (await keys.admitMember(log.projectId, leaving.candidate, { confirmed: false })).record,
    );
    await sync(keys, log);
    const object = { context: { type: "project-text" }, objectId: uuidv7() } as const;
    await keys.sealSmall(log.projectId, object, new Uint8Array(1));

    // The server appends the signed removal and drops the rotation signed with it.
    const { removal, rotation } = await keys.removeMember(log.projectId, leaving.candidate);
    if (!rotation) throw new Error("a member's removal rotates the epoch");
    await log.push(removal);
    await sync(keys, log);
    const refused = await rejection(keys.sealSmall(log.projectId, object, new Uint8Array(1)));
    expect(refused.code).toBe("rotation-pending");
    const asset = keys.sealAsset(log.projectId, uuidv7(), new Uint8Array(8));
    expect((await rejection(asset)).code).toBe("rotation-pending");

    // Once the rotation follows, sealing goes on under the new epoch.
    await log.push(rotation.record);
    await sync(keys, log);
    const wrap = rotation.wraps.find((w) => w.recipientId === bundle.userId);
    if (!wrap) throw new Error("a wrap to the admin");
    await keys.openWrap(log.projectId, { epoch: 2, key: wrap.key, chain: [] });
    const sealed = await keys.sealSmall(log.projectId, object, new Uint8Array(1));
    expect(sealed.epoch).toBe(2);
  });

  it("admits no account whose ID the log uses for an invitation or a processor (R1-M2)", async () => {
    const { keys, log } = await adminWorker();
    const { bundle: other } = await member();
    // The server mints the invitee's account with the ID of the invitation the admin's client
    // drew, so that removing the member would later read as revoking the invitation.
    const invitationId = uuidv7();
    const email = "leaver@example.org";
    await log.append({ type: "invitation", invitationId, email, role: "annotator" });
    await sync(keys, log);
    const colliding: KeyCandidate = {
      userId: invitationId,
      email,
      invitationId,
      x25519: other.x25519,
      ed25519: other.ed25519,
    };
    expect((await keys.reviewKey(log.projectId, colliding)).kind).toBe("unknown");
    const refused = keys.admitMember(log.projectId, colliding, { confirmed: true });
    expect((await rejection(refused)).code).toBe("record-refused");
    // Nor under a processor's ID; a log that admits one anyway does not replay.
    const processorId = uuidv7();
    await log.append({
      type: "processor",
      processorId,
      entryId: "threshold",
      descriptorSha256: new Uint8Array(32),
      x25519: other.x25519,
      ed25519: other.ed25519,
      access: "per-job",
    });
    await sync(keys, log);
    const asProcessor = { ...colliding, userId: processorId };
    expect((await keys.reviewKey(log.projectId, asProcessor)).kind).toBe("unknown");
    await log.append({ type: "member-key", ...asProcessor, invitationId });
    expect((await sync(keys, log)).alert).toBe("invalid");
  });

  it("names each removal by what its subject was before it (R1-M2)", async () => {
    const { log } = await adminWorker();
    // A log of a server that minted a user ID equal to an invitation ID, read without replay:
    // the member is what the removal removes, whatever the invitation map says afterwards.
    const invitationId = uuidv7();
    const someone = generateIdentity();
    const before = log.entries.length;
    await log.append({ type: "invitation", invitationId, email: "x@example.org", role: "viewer" });
    await log.append({
      type: "member-key",
      userId: invitationId,
      invitationId,
      x25519: someone.x25519.publicKey,
      ed25519: someone.ed25519.publicKey,
    });
    await log.append({ type: "removal", subjectId: invitationId });
    const changes = keyChanges(log.entries);
    expect(changes.slice(-2).map((c) => c.kind)).toEqual(["admitted", "removed"]);
    // So the removal still waits for its rotation (G2-I2), which the label used to hide.
    const state = await replayLog(log.projectId, log.entries.slice(0, before));
    expect(pendingRotation(changes, state)?.subjectId).toBe(invitationId);
  });

  it("needs the current epoch key", async () => {
    const { keys, log, epoch } = await adminWorker();
    // Epoch 2, not wrapped to this admin yet.
    await log.publishEpoch((await rotateEpoch(log.projectId, epoch)).next);
    await sync(keys, log);
    const refused = keys.removeMember(log.projectId, {
      userId: log.admin.userId,
      invitationId: null,
    });
    expect((await rejection(refused)).code).toBe("no-epoch-key");
  });
});
