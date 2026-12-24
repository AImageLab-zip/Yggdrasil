import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredBundle } from "../crypto/keys.ts";

const worker = {
  deviceSlot: vi.fn(async () => "slot-1" as string | null),
  unlock: vi.fn(async () => ({ unlocked: true })),
};
vi.mock("../crypto/keys.ts", () => ({ keyWorker: () => worker }));

const { tryAutoUnlock } = await import("./autoUnlock.ts");

const bundle = {
  userId: "u",
  slots: [{ id: "slot-1", kind: "device" }],
} as unknown as StoredBundle;

describe("tryAutoUnlock", () => {
  beforeEach(() => vi.clearAllMocks());

  it("unlocks with this browser's device key", async () => {
    expect(await tryAutoUnlock(bundle)).toEqual({ unlocked: true });
    expect(worker.unlock).toHaveBeenCalledWith(bundle, { kind: "device" });
  });

  it("unlocks once when the unlock screen and an account page ask together", async () => {
    await Promise.all([tryAutoUnlock(bundle), tryAutoUnlock(bundle)]);
    expect(worker.unlock).toHaveBeenCalledTimes(1);
  });

  it("answers null without a device key", async () => {
    worker.deviceSlot.mockResolvedValueOnce(null);
    expect(await tryAutoUnlock(bundle)).toBeNull();
    expect(worker.unlock).not.toHaveBeenCalled();
  });
});
