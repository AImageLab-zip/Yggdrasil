import { describe, expect, it } from "vitest";
import type { Annotation, OpenedAnnotation } from "./api.ts";
import { groundTruthLeft } from "./shapes.ts";

function annotation(
  id: string,
  extra: { dataset?: string; actor?: "user" | "processor"; status?: string; task?: string } = {},
  target = "photo",
): OpenedAnnotation {
  const row = {
    id,
    task: `${extra.task ?? "teeth"}@1`,
    target: { kind: "asset", id: target },
    status: extra.status ?? "submitted",
    deletedAt: null,
    dataset: extra.dataset ?? null,
    provenance: { actor: { kind: extra.actor ?? "user", id: "someone", version: "1" } },
  } as unknown as Annotation;
  return { row, payload: { body: { label: "11" } } } as unknown as OpenedAnnotation;
}

describe("the ground truth a reader leaves as it is", () => {
  const truth11 = annotation("g11", { dataset: "IOP" });
  const truth16 = annotation("g16", { dataset: "IOP" });
  const accepted = annotation("p21", { actor: "processor" });

  it("is every ground-truth shape of the task on the image that no shape of theirs stands for", () => {
    const all = [
      truth11,
      truth16,
      accepted,
      annotation("other-reader"),
      annotation("proposal", { actor: "processor", status: "proposal" }),
      annotation("other-photo", { dataset: "IOP" }, "photo-2"),
      annotation("other-task", { dataset: "IOP", task: "caries" }),
    ];
    const left = groundTruthLeft(all, ["teeth"], "photo", new Set(["g16"]));
    expect(left.map(({ row }) => row.id)).toEqual(["g11", "p21"]);
  });

  it("is nothing once the reader has taken every one over", () => {
    expect(groundTruthLeft([truth11], ["teeth"], "photo", new Set(["g11"]))).toEqual([]);
  });
});
