// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { NextItem } from "./api.ts";
import {
  type AskNext,
  nextStep,
  placed,
  placeOf,
  type QueuePlace,
  type QueuePlaces,
  screenKey,
} from "./queue.ts";

/** A queue as the server walks it: unfinished required items by ID, then the optional ones. */
const server =
  (required: () => readonly string[], optional: readonly string[] = []): AskNext =>
  async (after, withOptional) => {
    const [at = "", optionalAt = ""] = (after ?? "").split("#");
    const item = (id: string, place: string, isOptional = false) =>
      ({
        target: { kind: "patient", id },
        after: place,
        ...(isOptional && { optional: true }),
      }) as unknown as NextItem;
    const next = required().find((id) => id > at);
    if (next) return item(next, next);
    const more = withOptional && optional.find((id) => id > (optionalAt || at));
    return more ? item(more, `${at}#${more}`, true) : null;
  };

/** Presses "Next item" `times` times from `start`, leaving everything undone. */
async function walk(ask: AskNext, start: string | undefined, times: number) {
  let places: QueuePlaces = new Map();
  let screen = start;
  const seen: (string | null)[] = [];
  for (let i = 0; i < times; i++) {
    const { item, onlyHere } = await nextStep(
      ask,
      placeOf(places, screenKey(screen)),
      (next) => next.target.id === screen,
    );
    seen.push(item?.target.id ?? (onlyHere ? "only here" : null));
    if (!item) continue;
    screen = item.target.id;
    places = placed(places, screenKey(screen), item);
  }
  return seen;
}

describe("the walk through the queue", () => {
  it("visits each unfinished item in turn, then starts over", async () => {
    const ask = server(() => ["p2", "p3", "p4"]);
    expect(await walk(ask, "p2", 5)).toEqual(["p3", "p4", "p2", "p3", "p4"]);
    // From an item the worklist opened, or none.
    expect(await walk(ask, "p7", 4)).toEqual(["p2", "p3", "p4", "p2"]);
    expect(await walk(ask, undefined, 4)).toEqual(["p2", "p3", "p4", "p2"]);
  });

  it("says when only the item on screen is left, or nothing", async () => {
    expect(
      await walk(
        server(() => ["p2"]),
        "p2",
        2,
      ),
    ).toEqual(["only here", "only here"]);
    expect(
      await walk(
        server(() => []),
        "p2",
        1,
      ),
    ).toEqual([null]);
  });

  it("goes to optional work once nothing required is left, and through it once", async () => {
    const optional = ["p1", "p2", "p3"];
    expect(
      await walk(
        server(() => ["p2"], optional),
        "p1",
        3,
      ),
    ).toEqual(["p2", "only here", "only here"]);
    let left = ["p3"];
    const ask = server(() => left, optional);
    const place: QueuePlace = { after: "p3", optional: false };
    left = [];
    const first = await nextStep(ask, place, ({ target }) => target.id === "p3");
    expect(first.item?.target.id).toBe("p1");
    expect(await walk(ask, "p3", 4)).toEqual(["p1", "p2", "p3", null]);
  });

  it("goes on from the item on screen when the reader went back to it", () => {
    const at = (id: string) => ({ target: { id }, after: id }) as unknown as NextItem;
    let places: QueuePlaces = new Map();
    for (const id of ["p2", "p3"]) places = placed(places, screenKey(id), at(id));
    expect(placeOf(places, screenKey("p2"))?.after).toBe("p2");
    // Opened another way (another series of the patient): on from the latest.
    expect(placeOf(places, screenKey("p9"))?.after).toBe("p3");
  });
});
