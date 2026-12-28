import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Manifest, PipelineStep, ProcessorDescriptor } from "@yggdrasil/specs";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { StepPanel } from "./PipelineEditor.tsx";
import type { Naming } from "./pipelineText.ts";

// A processor with a fixed label set writes into a task that calls its labels otherwise: the
// output's LABELS section maps each of its labels onto one of the task's, or leaves it out.

afterEach(() => {
  cleanup();
});

const DESCRIPTOR = {
  id: "org.example.atlas",
  version: "1.0.0",
  name: "Surgical anatomy",
  inputs: { level: "asset", modalities: ["ygg.video@1"] },
  outputs: [
    {
      id: "anatomy",
      type: "ygg.segmentation.labelmap@1",
      labels: ["tools-camera", "liver", "fat"],
      labelNames: { "tools-camera": "Camera", liver: "Liver", fat: "Fat" },
    },
  ],
  triggers: ["manual"],
  access: "per-job",
} as unknown as ProcessorDescriptor;

const MANIFEST = {
  manifestVersion: 1,
  modalities: [{ id: "video", plugin: "ygg.video@1" }],
  tasks: [
    {
      id: "tools",
      name: "Tools",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "video",
      config: {
        labels: [
          { id: "grabber", name: "Grabber", color: "#30A46C" },
          { id: "liver", name: "Liver", color: "#E5484D" },
        ],
      },
    },
    {
      id: "atlas-anatomy",
      name: "Atlas anatomy",
      type: "ygg.segmentation.labelmap@1",
      level: "asset",
      modality: "video",
      config: {
        labels: [
          { id: "tools-camera", name: "Camera", color: "#30A46C" },
          { id: "liver", name: "Liver", color: "#E5484D" },
          { id: "fat", name: "Fat", color: "#FFC53D" },
        ],
      },
    },
  ],
} as unknown as Manifest;

const NAMING: Naming = { manifest: MANIFEST, verified: new Map(), states: true };

function step(labels?: Record<string, string | null>): PipelineStep {
  return {
    id: "atlas",
    trigger: "manual",
    access: "per-job",
    outputs: [{ output: "anatomy", task: "tools", ...(labels && { labels }) }],
  } as PipelineStep;
}

function renderPanel(current: PipelineStep, editable = true) {
  const onChange = vi.fn<(next: PipelineStep) => void>();
  render(
    <IntlProvider locale="en" messages={messages}>
      <StepPanel
        step={current}
        descriptor={DESCRIPTOR}
        manifest={MANIFEST}
        naming={NAMING}
        editable={editable}
        anonymize={false}
        onChange={onChange}
        onRemove={() => {}}
      />
    </IntlProvider>,
  );
  const section = screen.getByText("Labels").closest("details");
  if (!section) throw new Error("no LABELS section");
  return { onChange, section };
}

/** The select of one output label, by its name (`labelNames`): named "<value> <label>". */
const selectOf = (section: HTMLElement, name: string) =>
  within(section).getByRole("button", { name: new RegExp(` ${name}$`) });

describe("output label mapping", () => {
  test("shows each output label onto the task's, by default the same ID", () => {
    const { section } = renderPanel(step({ "tools-camera": "grabber", fat: null }));
    expect(section.open).toBe(true);
    expect(selectOf(section, "Camera").textContent).toContain("Grabber");
    // Unmapped, a label the task has passes under its own ID.
    expect(selectOf(section, "Liver").textContent).toContain("Liver");
    expect(selectOf(section, "Fat").textContent).toContain("Ignore");
  });

  test("maps a label onto a task label, and back to its own ID", async () => {
    const user = userEvent.setup();
    const { onChange, section } = renderPanel(step({ fat: null }));
    await user.click(selectOf(section, "Camera"));
    await user.click(await screen.findByRole("option", { name: "Grabber" }));
    expect(onChange).toHaveBeenLastCalledWith(step({ fat: null, "tools-camera": "grabber" }));

    cleanup();
    const again = renderPanel(step({ "tools-camera": "grabber", liver: "grabber", fat: null }));
    await user.click(selectOf(again.section, "Liver"));
    await user.click(await screen.findByRole("option", { name: "Liver" }));
    // Its own ID again: the mapping no longer names it.
    expect(again.onChange).toHaveBeenLastCalledWith(step({ "tools-camera": "grabber", fat: null }));
  });

  test("leaves a label out with Ignore (null), and drops an empty mapping", async () => {
    const user = userEvent.setup();
    const { onChange, section } = renderPanel(step({ "tools-camera": "grabber", fat: null }));
    await user.click(selectOf(section, "Liver"));
    await user.click(await screen.findByRole("option", { name: "Ignore" }));
    expect(onChange).toHaveBeenLastCalledWith(
      step({ "tools-camera": "grabber", fat: null, liver: null }),
    );

    cleanup();
    const only = renderPanel(step({ liver: "grabber" }));
    await user.click(selectOf(only.section, "Liver"));
    await user.click(await screen.findByRole("option", { name: "Liver" }));
    // Nothing left to map: the binding has no `labels` (the schema's minProperties 1).
    expect(only.onChange).toHaveBeenLastCalledWith(step());
  });

  test("a task with every label takes the output without a mapping", async () => {
    const user = userEvent.setup();
    const { onChange } = renderPanel(step({ "tools-camera": "grabber", fat: null }));
    await user.click(screen.getByRole("button", { name: /Writes into/ }));
    await user.click(await screen.findByRole("option", { name: "Atlas anatomy" }));
    const [next] = onChange.mock.lastCall ?? [];
    expect(next?.outputs).toEqual([{ output: "anatomy", task: "atlas-anatomy" }]);
  });

  test("a reader of the pipeline changes nothing", async () => {
    const user = userEvent.setup();
    const { onChange, section } = renderPanel(
      step({ "tools-camera": "grabber", fat: null }),
      false,
    );
    await user.click(selectOf(section, "Camera"));
    const option = screen.queryByRole("option", { name: "Liver" });
    if (option) await user.click(option);
    expect(onChange).not.toHaveBeenCalled();
  });
});
