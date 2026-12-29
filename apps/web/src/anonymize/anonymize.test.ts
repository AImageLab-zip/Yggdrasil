import type { VolumeGeometry } from "@yggdrasil/specs";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client.ts";
import { thumbnailParts } from "../data/coveredThumbnail.ts";
import type { SeriesEntry } from "../data/projectIndex.ts";
import { type CoverInput, collectCovers, coversDigest, coversParameter } from "../export/covers.ts";
import { derivedUnchecked, limitsOf } from "../export/ReleasePictures.tsx";
import { boxOf, drawnBox, payloadOf, reachOf, scopeOf, withReach } from "./boxes.ts";
import type { Cover, CoverRow, PictureRow } from "./data.ts";
import { nextToCheck, patientBeside, within } from "./order.ts";
import { type CoverIo, CoverStore, merged } from "./store.ts";

const ID = "0190a000-0000-7000-8000-000000000001";
const ASSET = { kind: "asset", id: "file" } as const;
const SERIES = { kind: "series", id: "series" } as const;
const VOLUME = {
  dimensions: [100, 80, 40],
  spacing: [1, 1, 2],
  origin: [0, 0, 0],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
} as unknown as VolumeGeometry;

describe("a cover's payload", () => {
  it("comes back as the box it was made of, for one frame, some and all", () => {
    const base = { id: ID, asset: "file", min: [1, 2], max: [30, 40] };
    for (const [first, last] of [
      [0, 0],
      [4, 4],
      [3, 9],
      [0, null],
    ] as const) {
      const box = { ...base, first, last };
      expect(boxOf(ID, ASSET, payloadOf(box))).toEqual(box);
    }
  });

  it("says no last frame when it holds to the end", () => {
    const payload = payloadOf({
      id: ID,
      asset: "f",
      min: [0, 0],
      max: [1, 1],
      first: 0,
      last: null,
    });
    expect(payload.frames).toEqual({ first: 0 });
  });

  it("is refused on a target its selector does not fit", () => {
    const flat = payloadOf({ id: ID, asset: "f", min: [0, 0], max: [1, 1], first: 0, last: 0 });
    expect(boxOf(ID, SERIES, flat)).toBeUndefined();
  });
});

describe("what a box holds for", () => {
  const slice = { id: ID, asset: null, min: [5, 5, 12], max: [20, 20, 12], first: 0, last: 0 };

  it("widens a slice's box to a range and to all, and back", () => {
    const reach = reachOf(slice, VOLUME, 1);
    expect(reach).toEqual({ first: 12, last: 12, count: 40 });
    if (!reach) throw new Error("no reach");
    expect(scopeOf(reach)).toBe("one");
    const all = withReach(slice, { ...reach, first: 0, last: 39 }, VOLUME);
    expect(all.min[2]).toBe(0);
    expect(all.max[2]).toBe(39);
    const whole = reachOf(all, VOLUME, 1);
    expect(whole && scopeOf(whole)).toBe("all");
    expect(withReach(all, { first: 12, last: 12, count: 40 }, VOLUME)).toEqual(slice);
  });

  it("covers every voxel of what was drawn on a plane of the volume", () => {
    const drawn = drawnBox(
      ID,
      SERIES,
      {
        space: "patient-LPS",
        geometry: { type: "Box", min: [5, 6, 24], max: [20, 30, 24] },
      } as never,
      VOLUME,
    );
    expect(drawn?.asset).toBeNull();
    expect(drawn?.min[2]).toBeCloseTo(12);
    expect(drawn?.max[2]).toBeCloseTo(12);
    expect(drawn?.min[0]).toBeCloseTo(5);
    expect(drawn?.max[1]).toBeCloseTo(30);
  });
});

const picture = (seriesId: string, patientId: string, folderId: string | null, checked = false) =>
  ({
    seriesId,
    patientId,
    folderId,
    studyId: "s",
    covers: 0,
    checked: checked ? { by: "u", at: "2026-12-28T10:00:00Z" } : null,
  }) as unknown as PictureRow;

describe("which picture comes next", () => {
  const list = [
    picture("a", "p1", "f1", true),
    picture("b", "p1", "f1"),
    picture("c", "p2", "f2"),
    picture("d", "p3", "f1"),
  ];

  it("stays in the folder first, then goes on anywhere, and ends", () => {
    expect(nextToCheck(list, "b")?.seriesId).toBe("d");
    expect(nextToCheck(list, "d")?.seriesId).toBe("b");
    expect(nextToCheck(list, "c")?.seriesId).toBe("d");
    expect(nextToCheck(list, undefined)?.seriesId).toBe("b");
    expect(nextToCheck([picture("a", "p", null, true)], "a")).toBeUndefined();
  });

  it("steps by patient and stops at the ends", () => {
    const of = (id: string) => list.find(({ seriesId }) => seriesId === id)?.patientId;
    expect(patientBeside(list, of("a"), 1)?.seriesId).toBe("c");
    expect(patientBeside(list, of("d"), -1)?.seriesId).toBe("c");
    expect(patientBeside(list, of("d"), 1)).toBeUndefined();
    expect(patientBeside(list, of("a"), -1)).toBeUndefined();
  });

  it("goes on from an item that is no picture, by its patient's place", () => {
    const pictures = [picture("a", "p1", "f"), picture("b", "p3", null), picture("c", "p4", "f")];
    const video = { id: "p2" };
    expect(patientBeside(pictures, video.id, 1)?.seriesId).toBe("b");
    expect(patientBeside(pictures, video.id, -1)?.seriesId).toBe("a");
    expect(nextToCheck(pictures, "video", video)?.seriesId).toBe("b");
    // Its folder comes first.
    expect(nextToCheck(pictures, "video", { ...video, folderId: "f" })?.seriesId).toBe("c");
    // The patient's own pictures before it come round again.
    expect(nextToCheck([picture("a", "p2", null)], "video", video)?.seriesId).toBe("a");
  });

  it("goes through a release's pictures only", () => {
    expect(within(list, new Set(["c"])).map(({ seriesId }) => seriesId)).toEqual(["c"]);
  });
});

const row = (id: string, revision = 1, target: CoverRow["target"] = ASSET as never) =>
  ({
    id,
    revision,
    target,
    seriesId: "series",
    status: "submitted",
    payload: { epoch: 3, keyMode: "derived", enc: "", sealedKey: null },
  }) as unknown as CoverRow;

describe("the store of boxes on their way to the server", () => {
  const box = { id: ID, asset: "file", min: [0, 0], max: [1, 1], first: 0, last: 0 };
  const entry = {
    id: ID,
    seriesId: "series",
    target: ASSET as never,
    derivedFrom: [],
    want: payloadOf(box),
    box,
  };
  const io = (over: Partial<CoverIo> = {}): CoverIo => ({
    create: vi.fn(async () => row(ID)),
    revise: vi.fn(async (_p, before) => ({ ...before, revision: before.revision + 1 })),
    remove: vi.fn(async () => undefined),
    current: vi.fn(async () => undefined),
    save: vi.fn(async () => true),
    load: vi.fn(async () => null),
    ...over,
  });

  it("writes a box at once and lets go of it once the list has it", async () => {
    const saved = vi.fn();
    const fake = io();
    const store = new CoverStore("p", saved, fake);
    store.put(entry);
    expect(merged([], store.getSnapshot().pending, "series")).toHaveLength(1);
    await vi.waitFor(() => expect(store.getSnapshot().pending.size).toBe(0));
    expect(fake.create).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalled();
  });

  it("keeps a box on the device and tries again when there is no connection", async () => {
    vi.useFakeTimers();
    try {
      let down = true;
      const create = vi.fn(async () => {
        if (down) throw new TypeError("offline");
        return row(ID);
      });
      const fake = io({ create });
      const store = new CoverStore("p", vi.fn(), fake);
      store.put(entry);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getSnapshot().pending.get(ID)?.failed).toBe("retrying");
      expect(fake.save).toHaveBeenCalledWith(expect.stringContaining(ID));
      down = false;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(create).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().pending.size).toBe(0);
      store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps showing a box the server refused until the reader drops it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const refusal = new ApiError(new Response(null, { status: 409 }), undefined);
    const store = new CoverStore(
      "p",
      vi.fn(),
      io({ create: vi.fn(async () => Promise.reject(refusal)) }),
    );
    store.put(entry);
    await vi.waitFor(() => expect(store.getSnapshot().pending.get(ID)?.failed).toBe("refused"));
    expect(merged([], store.getSnapshot().pending, "series")).toHaveLength(1);
    store.forget(ID);
    expect(store.getSnapshot().pending.size).toBe(0);
  });

  it("knows a change that got there before the page closed", async () => {
    const conflict = () =>
      Promise.reject(
        new ApiError(new Response(null, { status: 409 }), {
          type: "urn:ygg:problem:revision-conflict",
          title: "Conflict",
          status: 409,
        }),
      );
    const there = { row: row(ID, 2), payload: payloadOf(box), box } as Cover;
    const same = io({ revise: vi.fn(conflict), current: vi.fn(async () => there) });
    const store = new CoverStore("p", vi.fn(), same);
    store.put({ ...entry, row: row(ID) });
    await vi.waitFor(() => expect(store.getSnapshot().pending.size).toBe(0));
    expect(same.revise).toHaveBeenCalledTimes(1);

    // Moved elsewhere meanwhile: this move is the later one, on the revision there is now.
    const revise = vi.fn<CoverIo["revise"]>(async (_p, before) => before);
    revise.mockImplementationOnce(conflict);
    const moved = { ...there, box: { ...box, max: [9, 9] } };
    const other = new CoverStore("p", vi.fn(), io({ revise, current: vi.fn(async () => moved) }));
    other.put({ ...entry, row: row(ID) });
    await vi.waitFor(() => expect(other.getSnapshot().pending.size).toBe(0));
    expect(revise.mock.calls[1]?.[1].revision).toBe(2);
  });

  it("does not let a picture pass for covered while a box is on this device alone", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let arrive = (_: CoverRow) => {};
    const slow = new CoverStore(
      "p",
      vi.fn(),
      io({ create: () => new Promise((resolve) => (arrive = resolve)) }),
    );
    slow.put(entry);
    let done = false;
    const waiting = slow.settled("series").then(() => {
      done = true;
    });
    await slow.settled("another");
    expect(done).toBe(false);
    arrive(row(ID));
    await waiting;

    const refusal = new ApiError(new Response(null, { status: 422 }), undefined);
    const refused = new CoverStore("p", vi.fn(), io({ create: () => Promise.reject(refusal) }));
    refused.put(entry);
    await expect(refused.settled("series")).rejects.toThrow("not on the server");
    await expect(refused.settled()).rejects.toThrow("not on the server");
  });

  it("hides a removed box at once", () => {
    const store = new CoverStore("p", vi.fn(), io({ remove: () => new Promise(() => {}) }));
    const cover = { row: row(ID), payload: payloadOf(box), box } as Cover;
    store.remove({ id: ID, seriesId: "series", target: ASSET as never }, cover.row);
    expect(merged([cover], store.getSnapshot().pending, "series")).toEqual([]);
  });
});

describe("a thumbnail of a covered picture", () => {
  const box = { id: ID, asset: "file", min: [9.5, 19.5], max: [19.5, 39.5], first: 0, last: 0 };
  const file = (meta: object) => [{ id: "file", meta: { kind: "asset", ...meta } as never }];

  it("is black where the box is, in fractions of the picture", () => {
    expect(thumbnailParts([box], file({ image: { width: 100, height: 200 } }))).toEqual([
      { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
    ]);
  });

  it("does not show when it cannot be told where the box falls", () => {
    expect(thumbnailParts([box], file({ image: { width: 9, height: 9, orientation: 6 } }))).toBe(
      "all",
    );
    expect(thumbnailParts([box], file({ dicom: { rows: 9, columns: 9, frames: 4 } }))).toBe("all");
    expect(
      thumbnailParts([{ ...box, asset: null }], file({ image: { width: 9, height: 9 } })),
    ).toBe("all");
    expect(thumbnailParts([box], [])).toBe("all");
  });
});

describe("the boxes a release applies", () => {
  const B = "0190a000-0000-7000-8000-000000000002";
  const scope = {
    inputs: [
      { kind: "asset", ref: { id: "file", epoch: 1, keyMode: "derived" } },
      { kind: "series", ref: { id: "series", epoch: 1, keyMode: "derived" } },
    ] as never,
  };

  it("are those on its files, with their revisions", async () => {
    const elsewhere = { ...row(B), target: { kind: "asset", id: "other" } } as CoverRow;
    const open = async () => ({ rows: [row(ID, 4), elsewhere], unread: new Set<string>() });
    const covers = await collectCovers("p", scope, open);
    expect(covers.map(({ kind, ref, revision }) => [kind, ref.id, revision])).toEqual([
      ["cover", ID, 4],
    ]);
  });

  it("stop it when one does not open", async () => {
    const open = async () => ({ rows: [row(ID)], unread: new Set([ID]) });
    await expect(collectCovers("p", scope, open)).rejects.toThrow("could not be read");
  });

  it("are stated by count and digest, in ID order", async () => {
    const input = (id: string, revision: number) =>
      ({ kind: "cover", ref: { id, epoch: 1, keyMode: "derived" }, revision }) as CoverInput;
    const [a, b] = [input(ID, 1), input(B, 258)];
    const bytes = Buffer.from(
      `${ID.replaceAll("-", "")}00000001${B.replaceAll("-", "")}00000102`,
      "hex",
    );
    const expected = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    expect(await coversDigest([b, a])).toBe(expected);
    expect(await coversParameter([b, a], true)).toEqual({
      covers: { apply: true, count: 2, sha256: expected },
    });
    expect(await coversParameter([a], false)).toEqual({ covers: { apply: false } });
    expect(await coversParameter([], false)).toEqual({});
  });
});

describe("what boxes do not solve", () => {
  const series = (plugin: string, header?: object, id = "s", derived?: string) =>
    ({
      id,
      plugin,
      meta: {
        kind: "series",
        ...(header && { header }),
        ...(derived && { derivedFrom: { series: derived } }),
      },
    }) as unknown as SeriesEntry;
  const none = {
    faces: false,
    photos: false,
    surfaces: false,
    text: false,
    sound: false,
    files: false,
  };

  it("lists only what the release holds", () => {
    expect(limitsOf([series("ygg.image2d@1", { Modality: "DX" })], [])).toEqual(none);
    expect(
      limitsOf([series("ygg.volume@1", { Modality: "MR", BodyPartExamined: "KNEE" })], []),
    ).toEqual(none);
    expect(
      limitsOf([series("ygg.volume@1", { Modality: "CT", BodyPartExamined: "HEAD" })], []).faces,
    ).toBe(true);
    expect(limitsOf([series("ygg.volume@1")], []).faces).toBe(true);
    expect(limitsOf([series("ygg.image2d@1")], []).photos).toBe(true);
    expect(limitsOf([series("ygg.video@1")], []).sound).toBe(true);
    expect(limitsOf([], [{ type: "ygg.value.text@1" }, { type: "ygg.attachment.file@1" }])).toEqual(
      { ...none, text: true, files: true },
    );
  });

  it("says so of 3D surfaces, which nobody looks through", () => {
    expect(limitsOf([series("ygg.mesh@1")], [])).toEqual({ ...none, surfaces: true });
  });

  it("finds the pictures made from a covered one that nobody looked at", () => {
    const pictures = new Map([
      ["source", { ...picture("source", "p", null), covers: 2 }],
      ["made", picture("made", "p", null)],
      ["seen", picture("seen", "p", null, true)],
    ]);
    expect(
      derivedUnchecked(
        [
          series("ygg.volume@1", {}, "source"),
          series("ygg.volume@1", {}, "made", "source"),
          series("ygg.volume@1", {}, "seen", "source"),
        ],
        pictures,
      ),
    ).toEqual(["made"]);
  });
});
