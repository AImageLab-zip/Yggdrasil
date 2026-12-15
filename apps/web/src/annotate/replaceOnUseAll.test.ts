import { describe, expect, it } from "vitest";
import { type OwnShape, replaceOnUseAll, type Source } from "./replaceOnUseAll.ts";

const on = { taskId: "teeth", targetId: "photo" };
const truth = (id: string, label: string): Source => ({
  ...on,
  id,
  label,
  derivedFrom: [],
  groundTruth: true,
});
const work = (id: string, label: string, derivedFrom: string[] = []): Source => ({
  ...on,
  id,
  label,
  derivedFrom,
  groundTruth: false,
});
const mine = (key: string, label: string, derivedFrom: string[] = []): OwnShape => ({
  ...on,
  key,
  ids: [key],
  label,
  derivedFrom,
});

describe("Use all on another reader's work", () => {
  // The image's ground truth: teeth 11, 16 and 21.
  const g11 = truth("g11", "11");
  const g16 = truth("g16", "16");
  const g21 = truth("g21", "21");

  it("replaces the ground truth and the reader's own copy behind a chain of copies", () => {
    // The reader corrected 11 and 16 (copies of the ground truth) and submitted; the other
    // reader started from those ("Use all"), changed 16 and submitted. Taking the other's 16
    // over must not leave the reader's own 16, nor the ground truth's, under it.
    const own16 = mine("own16", "16", ["g16"]);
    const own11 = mine("own11", "11", ["g11"]);
    const theirs16 = work("r16", "16", ["own16"]);
    const known = [g11, g16, g21, work("own16", "16", ["g16"]), work("own11", "11", ["g11"])];
    const plan = replaceOnUseAll([theirs16], [...known, theirs16], new Set(["r16"]), [
      own16,
      own11,
    ]);
    expect(plan.removed).toEqual(["own16"]);
    expect(plan.derivedFrom.get("r16")).toEqual(["r16", "g16"]);
  });

  it("replaces by label what the author drew anew, and the reader's own shapes of it", () => {
    const fresh21 = mine("mine21", "21");
    const theirs21 = work("r21", "21");
    const plan = replaceOnUseAll([theirs21], [g11, g16, g21, theirs21], new Set(["r21"]), [
      fresh21,
    ]);
    expect(plan.removed).toEqual(["mine21"]);
    expect(plan.derivedFrom.get("r21")).toEqual(["r21", "g21"]);
  });

  it("keeps the rest: other teeth, other images, other tasks, copies of the same author", () => {
    const theirs16 = work("r16", "16", ["g16"]);
    const kept = [
      mine("own11", "11", ["g11"]),
      { ...mine("other-photo", "16", ["g16x"]), targetId: "photo-2" },
      { ...mine("other-task", "16"), taskId: "caries" },
      mine("from-them", "16", ["r15"]),
    ];
    const plan = replaceOnUseAll(
      [theirs16],
      [g11, g16, g21, theirs16],
      new Set(["r15", "r16"]),
      kept,
    );
    expect(plan.removed).toEqual([]);
    expect(plan.derivedFrom.get("r16")).toEqual(["r16", "g16"]);
  });

  it("keeps the ground truth an own shape stood for out of sight when that shape goes", () => {
    // The reader relabelled the ground truth's 16 as 17; the author's 16 is built on it too.
    const own17 = mine("own17", "17", ["g16"]);
    const theirs16 = work("r16", "16", ["g16"]);
    const plan = replaceOnUseAll([theirs16], [g16, theirs16], new Set(["r16"]), [own17]);
    expect(plan.removed).toEqual(["own17"]);
    expect(plan.derivedFrom.get("r16")).toEqual(["r16", "g16"]);
  });
});
