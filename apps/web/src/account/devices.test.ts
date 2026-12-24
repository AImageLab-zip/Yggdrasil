import { describe, expect, it } from "vitest";
import type { Schemas } from "../api/client.ts";
import type { BundleSlot } from "../crypto/service.ts";
import { deviceRows } from "./devices.ts";

const session = (id: string, extra: Partial<Schemas["DeviceSession"]> = {}) =>
  ({
    id,
    userAgent: null,
    ipPrefix: null,
    createdAt: "2026-11-21T10:00:00Z",
    lastSeenAt: "2026-11-21T10:00:00Z",
    current: false,
    deviceSlotId: null,
    ...extra,
  }) satisfies Schemas["DeviceSession"];

const slot = (id: string, kind: BundleSlot["kind"] = "device"): BundleSlot => ({
  id,
  kind,
  wrapped: new Uint8Array(),
});

describe("deviceRows", () => {
  it("lists each browser once, with the slot it holds, then remembered browsers", () => {
    const rows = deviceRows(
      [
        session("s-here", { current: true, deviceSlotId: "stale" }),
        session("s-phone", { deviceSlotId: "d-phone" }),
        session("s-new"),
      ],
      [slot("d-here"), slot("d-phone"), slot("d-old"), slot("p", "password")],
      "d-here",
    );
    expect(rows.map((row) => [row.id, row.slot?.id ?? null, row.current])).toEqual([
      ["s-here", "d-here", true],
      ["s-phone", "d-phone", false],
      ["s-new", null, false],
      ["d-old", "d-old", false],
    ]);
  });

  it("never gives one slot to two sessions, nor a password's slot to a browser", () => {
    const rows = deviceRows(
      [
        session("a", { deviceSlotId: "d" }),
        session("b", { deviceSlotId: "d" }),
        session("c", { deviceSlotId: "p" }),
      ],
      [slot("d"), slot("p", "password")],
      null,
    );
    expect(rows.map((row) => [row.id, row.slot?.id ?? null])).toEqual([
      ["a", "d"],
      ["b", null],
      ["c", null],
    ]);
  });
});
