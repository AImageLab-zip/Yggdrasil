import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { messages } from "../i18n/index.ts";
import { runOutcome, stepAction, stepText, toolWords } from "./describe.ts";
import { parseReplay, type ReplayDocument } from "./document.ts";
import { syntheticReplay } from "./fixture.ts";

const intl = createIntl({ locale: "en", messages });
const doc = parseReplay(syntheticReplay());

describe("stepAction", () => {
  it("says what each step does in a few words", () => {
    expect(doc.steps.map((step) => stepAction(intl, doc, step))).toEqual([
      "Comments",
      "Looks at slice 3",
      "Uses montage",
      "Starts liver",
      "Adds to liver with a scribble",
      "Takes from liver with a point",
      "Undoes a prompt on liver",
      "Commits liver",
      "Starts kidney",
      "Adds to kidney with a point",
      "Discards kidney",
      "Starts spleen",
      "Adds to spleen with a box",
      "view failed",
      "Commits spleen",
    ]);
  });

  it("names a video's frame, a view of several planes and a previewed prompt", () => {
    const video = { ...doc, grid: { kind: "video", shape: [80, 480, 854] } } as ReplayDocument;
    const view = { t: 0, kind: "view", center: [41, 2, 3], axes: null, size: null, window: null };
    expect(stepAction(intl, video, view as ReplayDocument["steps"][number])).toBe(
      "Looks at frame 42",
    );
    expect(stepAction(intl, doc, view as ReplayDocument["steps"][number])).toBe(
      "Looks around slice 42",
    );
    const preview = { t: 0, kind: "look", tool: "scribble", args: { preview: true }, text: "" };
    expect(stepAction(intl, doc, preview as ReplayDocument["steps"][number])).toBe(
      "Previews a scribble",
    );
    expect(toolWords("load_image")).toBe("load image");
  });

  it("keeps the step's own text apart", () => {
    expect(stepText(doc.steps[0] as ReplayDocument["steps"][number])).toBe("Looking at the scan.");
    expect(stepText(doc.steps[7] as ReplayDocument["steps"][number])).toBe("Good.");
    expect(stepText(doc.steps[3] as ReplayDocument["steps"][number])).toBeNull();
  });
});

describe("runOutcome", () => {
  it("counts the run and lists what it ended with committed", () => {
    expect(runOutcome(doc)).toEqual({
      steps: 15,
      prompts: 4,
      takenBack: 2,
      objects: 3,
      committed: [
        { instance: 0, name: "liver", confidence: 4, step: 7 },
        { instance: 2, name: "spleen", confidence: null, step: 14 },
      ],
    });
  });

  it("drops an object deleted after its commit", () => {
    const deleted = {
      ...doc,
      steps: [...doc.steps, { t: 44, kind: "delete", object: 0, id: 1 }],
    } as ReplayDocument;
    expect(runOutcome(deleted).committed.map(({ name }) => name)).toEqual(["spleen"]);
  });
});
