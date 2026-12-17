import { describe, expect, it } from "vitest";
import { maskBits, packBits, parseReplay, ReplayFormatError, type ReplayMask } from "./document.ts";
import { boxMask, syntheticReplay } from "./fixture.ts";

type Raw = Record<string, unknown> & { steps: Record<string, unknown>[] };

const raw = () => syntheticReplay() as Raw;

describe("parseReplay", () => {
  it("reads the synthetic replay", () => {
    const doc = parseReplay(raw());
    expect(doc.agent).toEqual({
      harness: "claude-code",
      model: "synthetic-model",
      effort: "high",
      mode: null,
    });
    expect(doc.grid).toEqual({ kind: "volume", shape: [4, 6, 8] });
    expect(doc.steps.map(({ kind }) => kind)).toEqual([
      "say",
      "view",
      "look",
      "new-object",
      "prompt",
      "prompt",
      "undo",
      "commit",
      "new-object",
      "prompt",
      "discard",
      "new-object",
      "prompt",
      "error",
      "commit",
    ]);
    const view = doc.steps[1];
    expect(view).toMatchObject({ center: [2, 3, 4], axes: [0], size: 6, window: [-50, 250] });
  });

  it("refuses another format", () => {
    expect(() => parseReplay({ ...raw(), format: "ygg.agent-replay@2" })).toThrow(
      ReplayFormatError,
    );
    expect(() => parseReplay(null)).toThrow(ReplayFormatError);
    expect(() => parseReplay({ ...raw(), grid: { kind: "slide", shape: [1, 1, 1] } })).toThrow(
      ReplayFormatError,
    );
  });

  it("refuses a mask whose box or bits do not add up", () => {
    const withMask = (mask: unknown) => {
      const doc = raw();
      doc.steps[4] = { ...doc.steps[4], mask };
      return doc;
    };
    const good = boxMask([
      [0, 1],
      [0, 2],
      [0, 3],
    ]);
    expect(() => parseReplay(withMask(good))).not.toThrow();
    // Two ranges for a 3D grid.
    expect(() =>
      parseReplay(
        withMask({
          ...good,
          bbox: [
            [0, 1],
            [0, 2],
          ],
        }),
      ),
    ).toThrow(ReplayFormatError);
    // Outside the grid (a2 has 8 voxels).
    expect(() =>
      parseReplay(
        withMask({
          ...good,
          bbox: [
            [0, 1],
            [0, 2],
            [0, 9],
          ],
        }),
      ),
    ).toThrow(/outside the grid/);
    // An empty range.
    expect(() =>
      parseReplay(
        withMask({
          ...good,
          bbox: [
            [1, 1],
            [0, 2],
            [0, 3],
          ],
        }),
      ),
    ).toThrow(/outside the grid/);
    // One byte too many for a 6-voxel crop.
    expect(() => parseReplay(withMask({ ...good, bits: packBits(new Array(9).fill(1)) }))).toThrow(
      /length/,
    );
    expect(() => parseReplay(withMask({ ...good, bits: "not base64!" }))).toThrow(/bits/);
    // Voxels with no box.
    expect(() => parseReplay(withMask({ voxels: 3, bbox: null, bits: "" }))).toThrow(
      ReplayFormatError,
    );
  });

  it("refuses bad fields and object references", () => {
    const doc = raw();
    doc.steps[3] = { t: 20, kind: "new-object", object: 7 };
    expect(() => parseReplay(doc)).toThrow(/no such object/);
    // Objects are named by index, never by name.
    const named = raw();
    named.steps[3] = { t: 20, kind: "new-object", object: "liver" };
    expect(() => parseReplay(named)).toThrow(ReplayFormatError);
    // The k-th new-object starts object k.
    const order = raw();
    order.steps[3] = { t: 20, kind: "new-object", object: 1 };
    expect(() => parseReplay(order)).toThrow(/not the next object/);
    const confident = raw();
    confident.steps[7] = { ...confident.steps[7], confidence: 6 };
    expect(() => parseReplay(confident)).toThrow(ReplayFormatError);
    const id = raw();
    id.steps[7] = { ...id.steps[7], id: 2 };
    expect(() => parseReplay(id)).toThrow(/not its object's/);
    const centre = raw();
    centre.steps[1] = { ...centre.steps[1], center: [1, 2] };
    expect(() => parseReplay(centre)).toThrow(ReplayFormatError);
    const time = raw();
    time.steps[0] = { ...time.steps[0], t: "soon" };
    expect(() => parseReplay(time)).toThrow(ReplayFormatError);
  });

  it("refuses times that go back and a duration that is not the last step's time", () => {
    const back = raw();
    back.steps[2] = { ...back.steps[2], t: 0.5 };
    expect(() => parseReplay(back)).toThrow(/goes back/);
    expect(() => parseReplay({ ...raw(), duration: 40 })).toThrow(/duration/);
  });

  it("refuses a step kind it does not know", () => {
    const doc = raw();
    doc.steps.splice(2, 0, { t: 1, kind: "think", text: "…" });
    expect(() => parseReplay(doc)).toThrow(ReplayFormatError);
  });

  it("reads edit and delete steps", () => {
    const doc = raw();
    const liver = (doc.steps[7] as { mask: unknown }).mask;
    doc.steps.push({ t: 44, kind: "edit", object: 0, id: 1, mask: liver });
    doc.steps.push({ t: 45, kind: "delete", object: 0, id: 1 });
    const parsed = parseReplay({ ...doc, duration: 45 });
    expect(parsed.steps.at(-2)).toMatchObject({ kind: "edit", object: 0, id: 1 });
    expect(parsed.steps.at(-1)).toEqual({ t: 45, kind: "delete", object: 0, id: 1 });
  });
});

describe("mask bits", () => {
  it("packs most significant bit first, as numpy's packbits", () => {
    const bits = packBits([1, 0, 0, 0, 0, 0, 0, 1, 1]);
    const mask = {
      voxels: 3,
      bbox: [
        [0, 1],
        [0, 1],
        [0, 9],
      ],
      bits,
    } satisfies ReplayMask;
    expect([...maskBits(mask)]).toEqual([0b10000001, 0b10000000]);
    // Decoded once.
    expect(maskBits(mask)).toBe(maskBits(mask));
  });
});
