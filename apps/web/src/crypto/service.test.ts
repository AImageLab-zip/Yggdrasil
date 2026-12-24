// @vitest-environment node
import "fake-indexeddb/auto";
import { ready, uuidv7, verifyBundleUpdate } from "@yggdrasil/crypto";
import {
  type Endpoint,
  expose,
  type Remote,
  RpcError,
  transfer,
  wrap,
} from "@yggdrasil/plugin-api/rpc";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { getDeviceKey } from "./deviceKeys.ts";
import { createKeyService, type KeyService, type StoredBundle } from "./service.ts";

// The service runs behind the RPC layer over a MessageChannel, as it does in the worker.

const channels: MessagePort[] = [];

afterEach(() => {
  for (const port of channels.splice(0)) port.close();
});

function connect<H extends Record<string, (...args: never[]) => unknown>>(handlers: H): Remote<H> {
  const { port1, port2 } = new MessageChannel();
  channels.push(port1, port2);
  expose(handlers, port1 as unknown as Endpoint, ready());
  return wrap<H>(port2 as unknown as Endpoint);
}

/** A fresh worker: a new service, so nothing is in memory; IndexedDB is shared. */
function worker(): Remote<KeyService> {
  return connect(createKeyService());
}

async function rejection(promise: Promise<unknown>): Promise<RpcError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RpcError);
  return error as RpcError;
}

beforeAll(ready);

describe("rpc", () => {
  it("returns results and rejects with the thrower's code", async () => {
    const remote = connect({
      add: (a: number, b: number) => a + b,
      bytes: async () => new Uint8Array([1, 2, 3]),
      fail: () => {
        throw new RpcError("locked", "nope");
      },
      crash: () => {
        throw new TypeError("plain");
      },
    });
    expect(await remote.add(2, 3)).toBe(5);
    expect(await remote.bytes()).toEqual(new Uint8Array([1, 2, 3]));
    const failed = await rejection(remote.fail());
    expect([failed.code, failed.message]).toEqual(["locked", "nope"]);
    const crashed = await rejection(remote.crash());
    expect([crashed.code, crashed.name]).toEqual(["internal", "TypeError"]);
  });

  it("rejects unknown methods and inherited properties", async () => {
    const remote = connect({ ok: () => true }) as unknown as Remote<{
      missing(): void;
      toString(): string;
    }>;
    expect((await rejection(remote.missing())).code).toBe("unknown-method");
    expect((await rejection(remote.toString())).code).toBe("unknown-method");
  });

  it("transfers marked buffers instead of copying them", async () => {
    const remote = connect({ length: (bytes: Uint8Array) => bytes.length });
    const bytes = new Uint8Array(32);
    expect(await remote.length(transfer(bytes, [bytes.buffer]))).toBe(32);
    expect(bytes.byteLength).toBe(0);
  });

  it("keeps concurrent calls apart", async () => {
    const remote = connect({
      echo: async (value: number) => {
        await new Promise((resolve) => setTimeout(resolve, value));
        return value;
      },
    });
    expect(await Promise.all([remote.echo(20), remote.echo(1), remote.echo(10)])).toEqual([
      20, 1, 10,
    ]);
  });
});

describe("key service", () => {
  it("sets up an identity with a device slot for this browser", async () => {
    const keys = worker();
    const userId = uuidv7();
    const bundle = await keys.setUp(userId);

    expect(bundle.slots.map((s) => s.kind)).toEqual(["device"]);
    const status = await keys.status();
    expect(status).toMatchObject({ unlocked: true, userId });
    expect(status.unlocked && status.x25519).toEqual(bundle.x25519);
    expect(await keys.deviceSlot(userId)).toBe(bundle.slots[0]?.id);
    // The device key in IndexedDB cannot be exported.
    expect((await getDeviceKey(userId))?.key.extractable).toBe(false);
  });

  it("starts over with a new identity", async () => {
    const keys = worker();
    const userId = uuidv7();
    const bundle = await keys.setUp(userId);
    const fresh = await keys.startOver(userId);
    expect(fresh.x25519).not.toEqual(bundle.x25519);
    expect(fresh.slots.map((s) => s.kind)).toEqual(["device"]);
    expect(await keys.deviceSlot(userId)).toBe(fresh.slots[0]?.id);
    // The old bundle's device key is gone with it.
    expect((await rejection(worker().unlock(bundle, { kind: "device" }))).code).toBe(
      "no-device-key",
    );
    expect(await worker().unlock(fresh, { kind: "device" })).toMatchObject({ unlocked: true });
  });

  it("approves a new device that shows the same code (specs/ygg1 §11.6)", async () => {
    const trusted = worker();
    const userId = uuidv7();
    const bundle = await trusted.setUp(userId);
    const fresh = worker();

    const { requestId, commitment } = await fresh.askApproval(userId);
    const nonce = await trusted.answerApproval(userId, requestId, commitment);
    const { publicKey, code } = await fresh.revealApproval(requestId, nonce);
    expect(code).toMatch(/^\d{6}$/);
    expect(await trusted.checkApproval(requestId, publicKey)).toBe(code);
    const wrapped = await trusted.approve(bundle, requestId);

    const next = await fresh.finishApproval(bundle, requestId, wrapped);
    // This test's workers share one IndexedDB, so the new device key replaced the old one here.
    const added = await fresh.deviceSlot(userId);
    expect(next.slots.find((s) => s.id === added)?.kind).toBe("device");
    expect(await fresh.status()).toMatchObject({ unlocked: true, userId });
    const signature = await fresh.signBundleChange(bundle, next);
    const asKeys = (b: StoredBundle) => ({
      userId: b.userId,
      x25519: b.x25519,
      ed25519: b.ed25519,
      bundle: b.sealed,
      slots: b.slots.map((slot) => ({ ...slot, credentialId: slot.credentialId ?? null })),
    });
    await verifyBundleUpdate(bundle.ed25519, asKeys(bundle), asKeys(next), signature);
    // The request is used up on both sides.
    expect((await rejection(fresh.finishApproval(bundle, requestId, wrapped))).code).toBe(
      "no-approval",
    );
    expect((await rejection(trusted.approve(bundle, requestId))).code).toBe("no-approval");
  });

  it("refuses a substituted key and steps out of order", async () => {
    const trusted = worker();
    const userId = uuidv7();
    const bundle = await trusted.setUp(userId);
    const fresh = worker();
    const server = worker();
    const { requestId, commitment } = await fresh.askApproval(userId);
    // A server answering with a key of its own cannot match the commitment the trusted device read.
    const forged = await server.askApproval(userId);
    const nonce = await trusted.answerApproval(userId, requestId, commitment);
    const { publicKey: theirs } = await server.revealApproval(forged.requestId, nonce);
    expect((await rejection(trusted.checkApproval(requestId, theirs))).code).toBe(
      "authentication-failed",
    );
    expect((await rejection(trusted.approve(bundle, requestId))).code).toBe("no-approval");
    expect((await rejection(fresh.finishApproval(bundle, requestId, nonce))).code).toBe(
      "no-approval",
    );
    expect((await rejection(trusted.answerApproval(uuidv7(), requestId, commitment))).code).toBe(
      "wrong-bundle",
    );
    await trusted.lock();
    expect((await rejection(trusted.answerApproval(userId, requestId, commitment))).code).toBe(
      "locked",
    );
  });

  describe("with a bundle", () => {
    let userId: string;
    let bundle: StoredBundle;

    beforeAll(async () => {
      const keys = worker();
      userId = uuidv7();
      bundle = await keys.setUp(userId);
      await keys.lock();
    });

    it("unlocks a fresh worker with the device key", async () => {
      const keys = worker();
      expect(await keys.status()).toEqual({ unlocked: false });
      expect(await keys.unlock(bundle, { kind: "device" })).toMatchObject({ unlocked: true });
    });

    it("keeps the device key when its slot fails to open", async () => {
      // M1: a replaced bundle must not make the browser delete its own device key.
      const record = await getDeviceKey(userId);
      const tampered: StoredBundle = {
        ...bundle,
        slots: bundle.slots.map((slot) =>
          slot.id === record?.slotId
            ? { ...slot, wrapped: slot.wrapped.map((byte, i) => (i === 20 ? byte ^ 1 : byte)) }
            : slot,
        ),
      };
      const keys = worker();
      expect((await rejection(keys.unlock(tampered, { kind: "device" }))).code).toBe(
        "authentication-failed",
      );
      expect((await getDeviceKey(userId))?.slotId).toBe(record?.slotId);
      expect(await keys.unlock(bundle, { kind: "device" })).toMatchObject({ unlocked: true });
    });

    it("sets, opens with and changes a data password, keeping the identity (specs/ygg1 §11.3)", async () => {
      const keys = worker();
      expect((await rejection(keys.unlock(bundle, { kind: "password", password: "x" }))).code).toBe(
        "no-matching-slot",
      );
      await keys.unlock(bundle, { kind: "device" });
      const first = await keys.setPassword(bundle, "first data password");
      expect(first.slots.filter((s) => s.kind === "password")).toHaveLength(1);
      expect(first.sealed).toEqual(bundle.sealed);

      const fresh = worker();
      expect(
        (await rejection(fresh.unlock(first, { kind: "password", password: "wrong password" })))
          .code,
      ).toBe("authentication-failed");
      expect(
        await fresh.unlock(first, { kind: "password", password: "first data password" }),
      ).toMatchObject({ unlocked: true, x25519: bundle.x25519 });

      // A change replaces the slot: the old password no longer opens the keys.
      const second = await fresh.setPassword(first, "second data password");
      const passwords = second.slots.filter((s) => s.kind === "password");
      expect(passwords).toHaveLength(1);
      expect(passwords[0]?.id).not.toBe(first.slots.find((s) => s.kind === "password")?.id);
      expect(
        (
          await rejection(
            worker().unlock(second, { kind: "password", password: "first data password" }),
          )
        ).code,
      ).toBe("authentication-failed");
      expect(
        await worker().unlock(second, { kind: "password", password: "second data password" }),
      ).toMatchObject({ unlocked: true });
      await keys.lock();
      expect((await rejection(keys.setPassword(bundle, "locked out"))).code).toBe("locked");
    }, 30_000); // Five Argon2id stretches (64 MiB each): slow on purpose, slower on a busy runner.

    it("refuses key operations after lock", async () => {
      const keys = worker();
      await keys.unlock(bundle, { kind: "device" });
      await keys.lock();
      expect(await keys.status()).toEqual({ unlocked: false });
      expect((await rejection(keys.trustDevice(bundle))).code).toBe("locked");
      expect((await rejection(keys.approve(bundle, uuidv7()))).code).toBe("locked");
    });

    it("refuses another identity's bundle", async () => {
      const other = await worker().setUp(uuidv7());
      const keys = worker();
      await keys.unlock(bundle, { kind: "device" });
      expect((await rejection(keys.trustDevice(other))).code).toBe("wrong-bundle");
    });

    it("replaces the device key", async () => {
      const keys = worker();
      await keys.unlock(bundle, { kind: "device" });
      const trusted = await keys.trustDevice(bundle);
      const devices = trusted.slots.filter((s) => s.kind === "device");
      expect(devices).toHaveLength(1);
      expect(await keys.deviceSlot(userId)).toBe(devices[0]?.id);

      // The old bundle's device slot no longer matches this browser's key.
      const fresh = worker();
      expect((await rejection(fresh.unlock(bundle, { kind: "device" }))).code).toBe(
        "no-device-key",
      );
      expect(await worker().unlock(trusted, { kind: "device" })).toMatchObject({ unlocked: true });
      bundle = trusted;
    });

    it("signs bundle changes of its own identity only (specs/ygg1 §11.5)", async () => {
      const keys = worker();
      await keys.unlock(bundle, { kind: "device" });
      const next = await keys.trustDevice(bundle);
      const asKeys = (b: StoredBundle) => ({
        userId: b.userId,
        x25519: b.x25519,
        ed25519: b.ed25519,
        bundle: b.sealed,
        slots: b.slots.map((slot) => ({ ...slot, credentialId: slot.credentialId ?? null })),
      });
      const signature = await keys.signBundleChange(bundle, next);
      await verifyBundleUpdate(bundle.ed25519, asKeys(bundle), asKeys(next), signature);

      // Junk under the same public keys, or another identity's bundle, is never signed.
      const junk = { ...next, sealed: crypto.getRandomValues(new Uint8Array(next.sealed.length)) };
      expect((await rejection(keys.signBundleChange(bundle, junk))).code).toMatch(
        /^(malformed|authentication-failed)$/,
      );
      const stranger = await worker().setUp(uuidv7());
      expect((await rejection(keys.signBundleChange(stranger, next))).code).toBe("wrong-bundle");
      expect((await rejection(keys.signBundleChange(bundle, stranger))).code).toBe("wrong-bundle");
      await keys.lock();
      expect((await rejection(keys.signBundleChange(bundle, next))).code).toBe("locked");
      bundle = next;
    });

    it("forgets this browser's device key", async () => {
      const keys = worker();
      await keys.forgetDevice(userId);
      expect(await keys.deviceSlot(userId)).toBeNull();
      expect((await rejection(keys.unlock(bundle, { kind: "device" }))).code).toBe("no-device-key");
    });
  });
});
