import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task } from "@yggdrasil/specs";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { Annotation, OpenedAnnotation } from "./api.ts";
import { setOthersShown, shownKey, useOthersShown } from "./othersShown.ts";
import { Proposals } from "./Proposals.tsx";

// The reader's dismissals: none, kept by the server.
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const reply = () =>
    Promise.resolve({ data: { annotations: [] }, response: new Response(null, { status: 200 }) });
  return { ...actual, api: { GET: reply, PUT: reply, DELETE: reply } };
});

// The jobs' parameters, as their runs were started: one does not open.
const PARAMETERS: Record<string, string> = { "job-1": "{}", "job-2": '{"level":3}' };
vi.mock("../processors/api.ts", async (original) => ({
  ...(await original<typeof import("../processors/api.ts")>()),
  jobIdParametersQuery: (_: string, job: string) => ({
    queryKey: ["parameters", job],
    queryFn: async () => {
      const text = PARAMETERS[job];
      if (text === undefined) throw new Error("authentication-failed");
      return { text, bound: true, mismatched: 0 };
    },
  }),
}));

afterEach(cleanup);

const task = {
  id: "teeth",
  name: "Teeth (FDI)",
  type: "ygg.geometry.polygon@1",
  level: "asset",
  modality: "iop",
  config: { labels: [] },
} as unknown as Task;

const COLOURS: Record<string, string> = { "11": "#9C1616", "16": "#C4341C", "21": "#16A34A" };

function shape(id: string, label: string, actor: { kind: string; id: string }): OpenedAnnotation {
  const row = {
    id,
    task: "teeth@1",
    type: "ygg.geometry.polygon@1",
    target: { kind: "asset", id: "photo" },
    status: "submitted",
    revision: 1,
    deletedAt: null,
    consensus: null,
    correction: false,
    reference: false,
    published: false,
    provenance: { actor: { ...actor, version: "1.0.0" }, method: "automatic" },
  } as unknown as Annotation;
  return { row, body: { label }, payload: { body: { label } } } as unknown as OpenedAnnotation;
}

/** `item`, written by `job`. */
function by(job: string, item: OpenedAnnotation): OpenedAnnotation {
  const provenance = { ...item.row.provenance, job, parametersHash: "0123456789abcdef" };
  return { ...item, row: { ...item.row, provenance } as Annotation };
}

const importer = { kind: "processor", id: "importer" };
/** The task's label order (FDI quadrant by quadrant). */
const ORDER = ["11", "12", "16", "17", "21"];

function renderRows(
  sources: OpenedAnnotation[],
  props: { correcting?: boolean; task?: Task } = {},
) {
  const onAdopt = vi.fn();
  const onAdoptAll = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <Proposals
          projectId="p"
          task={props.task ?? task}
          proposals={sources}
          registry={new PluginRegistry()}
          withBodies
          canWrite
          compact
          onAdopt={onAdopt}
          onAdoptAll={onAdoptAll}
          taken={new Set(["b"])}
          shapeLabel={(item) => {
            const label = (item.body as { label: string }).label;
            return { name: `Tooth ${label}`, color: COLOURS[label], order: ORDER.indexOf(label) };
          }}
          {...(props.correcting !== undefined && { correcting: props.correcting })}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { onAdopt, onAdoptAll };
}

describe("shape proposals as rows", () => {
  it("keeps a processor's runs apart, each named by its parameters", async () => {
    const { onAdoptAll } = renderRows([
      by("job-3", shape("e", "11", importer)),
      by("job-2", shape("c", "11", importer)),
      by("job-2", shape("d", "16", importer)),
      by("job-1", shape("a", "11", importer)),
    ]);
    await screen.findByText("level: 3");
    await screen.findByText("Default parameters");
    // Parameters that do not open: the hash the results state.
    await screen.findByText("01234567");
    const groups = [...document.querySelectorAll('[data-guide="proposal-group"]')];
    expect(groups.map((group) => group.querySelectorAll("li").length)).toEqual([1, 2, 1]);
    // One run's shapes are taken at once, not every run's.
    const all = screen.getByRole("button", { name: /^Use all from .* · level: 3 \(2\)$/ });
    await userEvent.click(all);
    expect(onAdoptAll.mock.calls[0]?.[0].map(({ row }: OpenedAnnotation) => row.id)).toEqual([
      "c",
      "d",
    ]);
  });

  it("does not name the only run", async () => {
    renderRows([by("job-1", shape("a", "11", importer)), by("job-1", shape("c", "16", importer))]);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(document.querySelector('[data-guide="proposal-run"]')).toBeNull();
  });

  it("lists one row per shape with its label, under its author with Use all", async () => {
    const sources = [
      shape("a", "11", importer),
      shape("b", "16", importer),
      shape("c", "21", importer),
    ];
    const { onAdopt, onAdoptAll } = renderRows(sources);
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Tooth 11"),
      expect.stringContaining("Tooth 16"),
      expect.stringContaining("Tooth 21"),
    ]);
    // No label picker: a shape's body is only its label.
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    // The taken one says so and its Use is disabled.
    const taken = rows[1] as HTMLElement;
    expect(within(taken).getByRole("img", { name: "Added to your shapes." })).toBeTruthy();
    expect(within(taken).getByRole("button", { name: "Use" }).hasAttribute("disabled")).toBe(true);
    const user = userEvent.setup();
    await user.click(within(rows[0] as HTMLElement).getByRole("button", { name: "Use" }));
    expect(onAdopt).toHaveBeenCalledWith(sources[0]);
    // Use all, in the author's header, takes the two not yet taken.
    const group = document.querySelector('[data-guide="proposal-group"]') as HTMLElement;
    const all = within(group).getByRole("button", { name: /^Use all from .* \(2\)$/ });
    await user.click(all);
    expect(onAdoptAll).toHaveBeenCalledWith([sources[0], sources[2]]);
  });

  it("lists each author's rows in the task's label order, not the write order", () => {
    renderRows([
      shape("x", "17", importer),
      shape("y", "16", importer),
      shape("z", "11", importer),
    ]);
    expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Tooth 11"),
      expect.stringContaining("Tooth 16"),
      expect.stringContaining("Tooth 17"),
    ]);
  });

  it("groups others' work per member, readers numbered per member", () => {
    const u1 = { kind: "user", id: "u1" };
    const u2 = { kind: "user", id: "u2" };
    renderRows(
      [shape("a", "11", u1), shape("d", "21", u2), shape("e", "16", u1), shape("f", "11", u2)],
      { correcting: true },
    );
    const sections = document.querySelectorAll('[data-guide="proposal-group"]');
    expect(
      [...sections].map((el) => el.querySelector('[data-guide="proposal-author"]')?.textContent),
    ).toEqual(["Reader 1", "Reader 2"]);
    expect(
      [...sections].map((el) => el.querySelectorAll('[data-guide="proposal"]').length),
    ).toEqual([2, 2]);
  });

  it("shows others' work of a derive-any task as one line per reader: view and Use all", async () => {
    const u1 = { kind: "user", id: "u1" };
    const u2 = { kind: "user", id: "u2" };
    const sources = [shape("a", "11", u1), shape("d", "21", u2), shape("e", "16", u1)];
    const community = { ...task, independent: false, derive: "any" } as unknown as Task;
    let shown: ReadonlySet<string> = new Set();
    function Probe() {
      shown = useOthersShown();
      return null;
    }
    render(<Probe />);
    const { onAdoptAll } = renderRows(sources, { correcting: true, task: community });
    const lines = [...document.querySelectorAll('[data-guide="others-reader"]')] as HTMLElement[];
    expect(lines.map((line) => line.textContent)).toEqual([
      expect.stringContaining("Reader 1"),
      expect.stringContaining("Reader 2"),
    ]);
    // No list of shapes, no per-shape Use.
    expect(document.querySelector('[data-guide="proposal"]')).toBeNull();
    expect(screen.queryByRole("button", { name: "Use" })).toBeNull();
    const user = userEvent.setup();
    // The eye shows the reader's work on the image, and hides it again.
    const eye = within(lines[0] as HTMLElement).getByRole("button", { name: "Show on the image" });
    await user.click(eye);
    expect(shown.has(shownKey("photo", "u1"))).toBe(true);
    await user.click(
      within(lines[0] as HTMLElement).getByRole("button", { name: "Hide from the image" }),
    );
    expect(shown.has(shownKey("photo", "u1"))).toBe(false);
    // Use all takes what is not taken yet, a single shape too.
    await user.click(
      within(lines[1] as HTMLElement).getByRole("button", {
        name: /^Use all from Reader 2 \(1\)$/,
      }),
    );
    expect(onAdoptAll).toHaveBeenCalledWith([sources[1]]);
    setOthersShown("photo", "u1", false);
  });
});
