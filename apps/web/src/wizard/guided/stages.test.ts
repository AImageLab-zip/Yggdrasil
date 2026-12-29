// @vitest-environment node
// The rows the screen lists at each stage: every registered plugin that fits the images and no
// other, ticked when in the draft, a plugin without a card by its own words, and each row's act
// accepted by the typed operations.
import { PluginRegistry } from "@yggdrasil/plugin-api";
import { pluginRef } from "@yggdrasil/plugin-api/refs";
import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { registry } from "../../plugins.ts";
import { inventedModel } from "../../processors/inventedModels.ts";
import { serialize } from "../canonical.ts";
import { readDraft } from "../model.ts";
import type { DecisionId, Memory, ProposedOperation } from "./driver.ts";
import { applyOperations } from "./engine.ts";
import { modelSteps } from "./models.ts";
import { plannedFolders } from "./plannedFolders.ts";
import {
  type Act,
  allRows,
  type FormValues,
  type StageInput,
  type StageRow,
  stageRows,
  unusedRows,
} from "./stages.ts";

const intl = createIntl({ locale: "en-GB", messages: {}, onError: () => {} });
const EMPTY = serialize({ manifestVersion: 1, modalities: [], tasks: [] });

const input = (text: string, more: Partial<StageInput> = {}): StageInput => ({
  text,
  registry,
  memory: {},
  offered: [],
  intl,
  ...more,
});
const op = (name: ProposedOperation["name"], given: unknown): ProposedOperation => ({
  name,
  input: given,
});
const draft = (...operations: ProposedOperation[]) => {
  const result = applyOperations(EMPTY, operations, { registry });
  if (!result.applied) throw new Error(JSON.stringify(result.problems));
  return result.text;
};
const images = (...plugins: string[]) =>
  draft(...plugins.map((plugin) => op("add_modality", { plugin })));
const row = (rows: readonly StageRow[], id: string): StageRow => {
  const found = rows.find((candidate) => candidate.id === id);
  if (!found) throw new Error(`no row ${id}`);
  return found;
};
const run = (text: string, act: Act | undefined) => {
  if (!act) throw new Error("nothing to do");
  const result = applyOperations(text, act.operations ?? [], { registry });
  if (!result.applied) throw new Error(JSON.stringify(result.problems));
  return result.text;
};
const refsOf = (stage: DecisionId, text: string) =>
  stageRows(stage, input(text)).flatMap(({ id }) => (id.includes("@") ? [id] : []));

/** Values that fill a row's form, whatever it asks. */
const filling = (found: StageRow): FormValues =>
  Object.fromEntries(
    (found.form?.fields ?? []).map((field) => [
      field.key,
      field.kind === "select"
        ? (field.initial ?? field.options?.({})[0]?.id ?? "")
        : field.kind === "count"
          ? "3"
          : field.kind === "long"
            ? "Liver, SNOMED CT, 10200004"
            : field.kind === "names"
              ? "One\nTwo"
              : "Something",
    ]),
  );

describe("the images stage", () => {
  it("lists every registered modality, forms apart", () => {
    const rows = stageRows("images", input(EMPTY));
    expect(rows.filter((r) => r.id.includes("@")).map((r) => r.id)).toEqual(
      registry.modalities().map((plugin) => pluginRef(plugin.descriptor)),
    );
    expect(row(rows, "ygg.forms@1").group).toBe("Or no images");
    // With images there is no "no images", and with forms only no images.
    expect(refsOf("images", images("ygg.volume@1"))).not.toContain("ygg.forms@1");
    expect(refsOf("images", images("ygg.forms@1"))).toEqual(["ygg.forms@1"]);
  });

  it("ticks what is in the draft and lists sequences only where they apply", () => {
    const volume = images("ygg.volume@1");
    const rows = stageRows("images", input(volume));
    expect(row(rows, "ygg.volume@1").on).toBe(true);
    expect(row(rows, "ygg.video@1").on).toBe(false);
    const set = run(volume, row(rows, "sequences").form?.act({ names: "T1\nFLAIR" }));
    expect(readDraft(set).modalities[0]?.sequences?.map(({ name }) => name)).toEqual([
      "T1",
      "FLAIR",
    ]);
    const after = row(stageRows("images", input(set)), "sequences");
    expect([after.on, after.used[0]?.name]).toEqual([true, "T1, FLAIR"]);
    expect(run(set, after.used[0]?.remove)).toBe(run(volume, { operations: [] }));
    expect(
      stageRows("images", input(images("ygg.video@1"))).some((r) => r.id === "sequences"),
    ).toBe(false);
    const visits = run(volume, row(rows, "visits").form?.act({ names: "Baseline, 1 year" }));
    expect(readDraft(visits).structure?.timepoints).toHaveLength(2);
  });
});

describe("the marks stage", () => {
  it("lists every annotation type that fits the images, and no other", () => {
    for (const { descriptor } of registry.modalities()) {
      const listed = refsOf("marks", images(pluginRef(descriptor)));
      const expected = registry
        .annotationTypes()
        .filter(
          (type) =>
            !type.supersededBy &&
            (descriptor.annotationTypes.includes(pluginRef(type)) ||
              type.levels.includes("patient")),
        )
        .map(pluginRef);
      expect([...listed].sort(), descriptor.id).toEqual([...expected].sort());
    }
  });

  it("lists every type before any images are chosen, to be read about", () => {
    const rows = stageRows("marks", input(EMPTY));
    const types = registry.annotationTypes().filter((type) => !type.supersededBy);
    expect(rows.filter((r) => r.id.includes("@"))).toHaveLength(types.length);
    const diameters = row(rows, "ygg.geometry.bidirectional@1");
    expect([diameters.form, diameters.note]).toEqual([undefined, "Choose the images first."]);
    expect(diameters.card?.how).toContain("longest line");
  });

  it("gives every built-in type a card, and a drawing to what is drawn or in time", () => {
    for (const type of registry.annotationTypes()) {
      if (type.supersededBy) continue;
      expect(type.card?.title, type.id).toBeDefined();
      expect(type.card?.data, type.id).toBeDefined();
      const drawn = /^ygg\.(geometry|segmentation|temporal|signal)\./.test(type.id);
      expect(type.card?.drawing !== undefined, type.id).toBe(drawn);
    }
  });

  it("adds a task the checks accept from every row, on every kind of image", () => {
    for (const { descriptor } of registry.modalities()) {
      const text = images(pluginRef(descriptor));
      for (const found of stageRows("marks", input(text))) {
        if (!found.form || found.id === "show-if") continue;
        const after = run(text, found.form.act(filling(found)));
        expect(row(stageRows("marks", input(after)), found.id).on, found.id).toBe(true);
      }
    }
  });

  it("asks which images when several take the type", () => {
    const text = images("ygg.volume@1", "ygg.image2d@1");
    const box = row(stageRows("marks", input(text)), "ygg.geometry.box@1");
    expect(box.form?.fields[0]).toMatchObject({ key: "modality", initial: "volume" });
    const after = run(text, box.form?.act({ modality: "image2d", names: "Mass" }));
    expect(readDraft(after).tasks[0]?.modality).toBe("image2d");
    // On volumes and videos no part of the image can be limited; on 2D images it can.
    const has = (text: string) => stageRows("marks", input(text)).some((r) => r.id === "area");
    expect([has(images("ygg.volume@1")), has(text)]).toEqual([false, true]);
  });

  it("shows a question only after an answer, and records facts of the patient", () => {
    const text = draft(
      op("add_modality", { plugin: "ygg.image2d@1" }),
      op("add_task", {
        type: "ygg.classification.boolean@1",
        name: "Tumour present",
        modality: "image2d",
      }),
      op("add_task", {
        type: "ygg.classification.ordinal@1",
        name: "Grade",
        modality: "image2d",
        items: ["Low", "High"],
      }),
    );
    const showIf = row(stageRows("marks", input(text)), "show-if");
    const after = run(
      text,
      showIf.form?.act({ task: "grade", after: "tumour-present", answer: "yes" }),
    );
    expect(readDraft(after).tasks[1]?.showIf).toEqual({
      op: "eq",
      ref: "tumour-present",
      value: true,
    });
    const form = row(stageRows("marks", input(text)), "patient-form").form;
    const type = "ygg.value.number@1";
    const aged = run(text, form?.act({ name: "Age", type, [`unit:${type}`]: "a" }));
    expect(readDraft(aged).structure?.clinicalForm).toMatchObject([
      { name: "Age", type, config: { unit: "a" } },
    ]);
  });

  it("lists a third-party type by its own words, without a card", () => {
    const own = new PluginRegistry();
    for (const plugin of registry.modalities()) own.registerModality(plugin);
    for (const type of registry.annotationTypes()) own.registerAnnotationType(type);
    const like = registry.annotationType("ygg.value.text@1");
    if (!like) throw new Error("no type");
    const { card: _card, helpIds: _ids, nameId: _nameId, ...plain } = like;
    own.registerAnnotationType({
      ...plain,
      id: "org.example.rating",
      name: "Star rating",
      description: "A rating from one star up.",
      example: "Image quality.",
      modalities: ["ygg.volume@1"],
    });
    const rows = stageRows("marks", input(images("ygg.volume@1"), { registry: own }));
    expect(row(rows, "org.example.rating@1")).toMatchObject({
      label: "Star rating",
      group: "Questions",
      card: { how: "A rating from one star up.", data: "Image quality." },
    });
  });
});

describe("the readers stage", () => {
  const text = draft(
    op("add_modality", { plugin: "ygg.volume@1" }),
    op("add_task", { type: "ygg.segmentation.labelmap@1", name: "Liver", items: ["Liver"] }),
    op("add_task", { type: "ygg.geometry.point@1", name: "Marks", items: ["Nodule"] }),
  );

  it("plans folders outside the manifest", () => {
    const rows = stageRows("readers", input(text));
    expect(row(rows, "open-list").on).toBe(true);
    const act = row(rows, "folders-readers").form?.act({ count: "3" });
    expect(act).toEqual({ plan: { folders: { divide: "readers", count: 3, twice: false } } });
    const memory: Memory = { folders: { divide: "readers", count: 3, twice: false } };
    const after = stageRows("readers", input(text, { memory }));
    expect(row(after, "folders-readers").on).toBe(true);
    expect(row(after, "readers-one").group).toBe("How many people read each folder?");
    const twice = row(after, "twice").apply?.plan?.folders;
    expect(twice).toEqual({ divide: "readers", count: 3, twice: true });
    expect(plannedFolders(twice, intl)).toEqual([
      "Reader 1",
      "Reader 2",
      "Reader 3",
      "Read by two",
    ]);
    // A published project's folders have their own page.
    expect(
      stageRows("readers", input(text, { changing: true })).some((r) => r.id.startsWith("folders")),
    ).toBe(false);
  });

  it("sets readers for every task, a correction stage where it fits, and the study options", () => {
    const rows = stageRows("readers", input(text));
    expect(
      readDraft(run(text, row(rows, "readers-two").apply)).tasks.map((t) => t.readers),
    ).toEqual([2, 2]);
    // Shapes take no correction: one task fits, so pressing the row does it.
    expect(readDraft(run(text, row(rows, "correction").apply)).tasks[0]?.correction).toBe(true);
    const [liver, marks] = row(rows, "confidence").tasks ?? [];
    const sure = readDraft(run(run(text, liver?.toggle), marks?.toggle)).tasks;
    expect(sure.map((t) => [t.id, t.confidenceOf, t.level])).toEqual([
      ["liver", undefined, "series"],
      ["liver-confidence", "liver", "series"],
      ["marks", undefined, "series"],
      ["marks-confidence", "marks", "region"],
    ]);
    expect(
      readDraft(run(text, row(rows, "known-answers").tasks?.[0]?.toggle)).tasks[0]?.knownAnswers,
    ).toBe(true);
    const repeated = run(text, row(rows, "repeats").tasks?.[0]?.toggle);
    expect(readDraft(repeated).tasks[0]).toMatchObject({ required: true, repeat: { percent: 10 } });
    const off = row(stageRows("readers", input(repeated)), "repeats").tasks?.[0]?.toggle;
    expect(readDraft(run(repeated, off)).tasks[0]?.repeat).toBeUndefined();
  });
});

describe("the models stage", () => {
  const text = draft(
    op("add_modality", { plugin: "ygg.volume@1" }),
    op("add_task", { type: "ygg.segmentation.labelmap@1", name: "Organs", items: ["Liver"] }),
    op("add_task", { type: "ygg.segmentation.labelmap@1", name: "Lesions", items: ["Tumour"] }),
  );
  const tool = inventedModel({
    name: "Click helper",
    description: "Outlines whatever you click in.",
    triggers: ["interactive"],
  });
  const liver = inventedModel(
    { name: "Liver first", labels: ["liver"] },
    { lastSeenAt: new Date().toISOString() },
  );
  const teeth = inventedModel({ name: "Teeth", labels: ["lower-canine"] });
  const dictation = inventedModel({
    name: "Dictation",
    triggers: ["interactive"],
    outputs: [{ id: "text", type: "ygg.value.text@1" }],
    interaction: { mode: "transcribe", retainsAudio: false },
  });
  const film = inventedModel({
    name: "Film",
    inputs: { level: "series", modalities: ["ygg.video@1"] },
  });
  const offered = [teeth, tool, liver, dictation, film];
  const rows = (memory: Memory = {}, given = text) =>
    stageRows("models", input(given, { offered, memory }));

  it("lists what fits the tasks, folds what only reads the images, leaves out the rest", () => {
    expect(rows().map((r) => [r.label, r.folded === true])).toEqual([
      ["Click helper", false],
      ["Liver first", false],
      ["Teeth", true],
    ]);
    const [first, second, third] = rows();
    expect(first?.card).toEqual({
      how: "Outlines whatever you click in.",
      data: "It helps readers with “Organs” and “Lesions” while they mark, when they ask for it.",
    });
    expect([first?.warning, second?.warning]).toEqual(["Not running now", undefined]);
    expect(second?.card?.how).toContain("It fills in “Organs” by itself");
    expect(third?.hint).toBe("Adds a task for its results: “Mask”.");
  });

  it("chooses one, for the tasks it fits or those picked, and takes it off", () => {
    const chosen = rows()[0]?.apply?.plan;
    expect(chosen).toEqual({ models: [{ id: tool.id }] });
    const on = rows(chosen)[0];
    expect(on).toMatchObject({ on: true, used: [{ name: "Organs, Lesions" }] });
    // Off for one of the two.
    const picked = on?.tasks?.[1]?.toggle.plan;
    expect(picked).toEqual({ models: [{ id: tool.id, tasks: ["organs"] }] });
    expect(rows(picked)[0]?.used[0]?.name).toBe("Organs");
    expect(modelSteps(offered, text, picked ?? {}).steps).toMatchObject([
      {
        catalogEntry: tool.id,
        trigger: "interactive",
        outputs: [{ output: "mask", task: "organs" }],
      },
    ]);
    expect(rows(picked)[0]?.used[0]?.remove).toEqual({ plan: { models: "none" } });
  });

  it("adds the task a model needs with it, which then fits", () => {
    const add = rows()[2]?.apply;
    const after = run(text, add);
    expect(readDraft(after).tasks.at(-1)).toMatchObject({
      name: "Mask",
      config: { labels: [{ name: "Lower canine" }] },
    });
    const teethRow = rows(add?.plan, after).find((r) => r.label === "Teeth");
    expect(teethRow).toMatchObject({ on: true, used: [{ name: "Mask" }] });
    expect(teethRow?.folded).toBeUndefined();
    const { steps, left } = modelSteps(offered, after, add?.plan ?? {});
    expect([steps.length, left]).toEqual([1, []]);
    // Without that task it fits no more: it is not connected, and that can be said.
    expect(modelSteps(offered, text, add?.plan ?? {})).toEqual({ steps: [], left: [teeth.id] });
  });

  it("gives each of several a step of its own", () => {
    const twin = inventedModel({ id: "com.example.other-helper" });
    const again = inventedModel({ id: "org.example.other-helper" });
    const memory = { models: [{ id: twin.id }, { id: again.id }] };
    const { steps } = modelSteps([twin, again], text, memory);
    expect(steps.map(({ id }) => id)).toEqual(["other-helper", "other-helper-2"]);
  });

  it("is not listed for a published project, nor among what it did not use when apart", () => {
    expect(stageRows("models", input(text, { offered, changing: true }))).toEqual([]);
    const unused = unusedRows(input(text, { offered })).find(({ stage }) => stage === "models");
    expect(unused?.rows.map(({ label }) => label)).toEqual(["Click helper", "Liver first"]);
  });
});

it("lists what the project does not use, stage by stage, without the choices made", () => {
  const text = draft(
    op("add_modality", { plugin: "ygg.volume@1" }),
    op("add_task", { type: "ygg.segmentation.labelmap@1", name: "Liver", items: ["Liver"] }),
  );
  const unused = new Map(unusedRows(input(text)).map(({ stage, rows }) => [stage, rows]));
  const ids = (stage: DecisionId) => unused.get(stage)?.map(({ id }) => id) ?? [];
  // Another kind of image is not something a CT study lacks.
  expect(ids("images")).toEqual(["sequences", "visits"]);
  expect(ids("marks")).toContain("ygg.geometry.bidirectional@1");
  expect(ids("marks")).not.toContain("ygg.segmentation.labelmap@1");
  expect(ids("readers")).toEqual(
    expect.arrayContaining(["folders-readers", "twice", "correction", "confidence"]),
  );
  expect(ids("readers")).not.toContain("readers-two");
  // Every row has an ID of its own.
  const all = allRows(input(text)).map(({ id }) => id);
  expect(new Set(all).size).toBe(all.length);
});
