/**
 * "Your devices" (spec §9): the account's signed-in sessions and the ways its key bundle opens,
 * merged so each browser is listed once.
 */
import type { Schemas } from "../api/client.ts";
import type { BundleSlot } from "../crypto/service.ts";

type DeviceSession = Schemas["DeviceSession"];

/** One line of the list: a browser, signed in, remembered, or both. */
export interface DeviceRow {
  readonly id: string;
  readonly session?: DeviceSession;
  readonly slot?: BundleSlot;
  readonly current: boolean;
}

/**
 * The list's rows: each signed-in browser once, with the device slot it holds (this browser's
 * from its own key, others' as they told the server), then browsers remembered but signed out.
 */
export function deviceRows(
  sessions: readonly DeviceSession[],
  slots: readonly BundleSlot[],
  ownSlot: string | null,
): DeviceRow[] {
  const byId = new Map(slots.map((slot) => [slot.id, slot] as const));
  const linked = new Set<string>();
  const rows: DeviceRow[] = sessions.map((session) => {
    const slotId = session.current ? ownSlot : session.deviceSlotId;
    const slot = slotId ? byId.get(slotId) : undefined;
    const held = slot && slot.kind === "device" && !linked.has(slot.id) ? slot : undefined;
    if (held) linked.add(held.id);
    return {
      id: session.id,
      session,
      current: session.current,
      ...(held && { slot: held }),
    };
  });
  for (const slot of slots) {
    if (slot.kind !== "device" || linked.has(slot.id)) continue;
    rows.push({ id: slot.id, slot, current: false });
  }
  return rows;
}
