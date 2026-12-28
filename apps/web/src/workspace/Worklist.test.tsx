import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { WorkspaceShell } from "@yggdrasil/viewer-shell";
import { useState } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { OpenedRow } from "../crypto/service.ts";
import { type ListedRow, type PatientEntry, ProjectIndex } from "../data/projectIndex.ts";
import type { Folder } from "../folders/model.ts";
import { messages } from "../i18n/index.ts";
import { registry } from "../plugins.ts";
import {
  fieldTypes,
  formFilterControls,
  formPredicates,
  parseUrlFormFilters,
  type UrlFormFilters,
} from "./formFilters.ts";
import {
  Worklist,
  type WorklistFolders,
  type WorklistProps,
  type WorklistView,
} from "./Worklist.tsx";
import { matches, rowWork } from "./work.ts";
import {
  ancestorKeys,
  firstSeriesOf,
  groupId,
  itemsInOrder,
  locate,
  studyRowKey,
  studyToOpen,
  worklistTree,
} from "./worklist.ts";

const MODENA = "01928c4e-0000-7000-8000-00000000000a";
const BOLOGNA = "01928c4e-0000-7000-8000-00000000000b";
const sites = [
  { id: MODENA, name: "Modena", createdAt: "", updatedAt: "" },
  { id: BOLOGNA, name: "Bologna", createdAt: "", updatedAt: "" },
];
const at = "2026-10-04T10:00:00Z";
const encMeta = { enc: "", epoch: 1, keyMode: "derived" as const, revision: 0 };
const row = { encMeta, createdAt: at, updatedAt: at, deletedAt: null };

/** Two patients at two sites: MO-001 (done, a CT study), BO-002 (started), and one unreadable. */
function seedIndex(): ProjectIndex {
  const index = new ProjectIndex();
  index.apply(
    "patient",
    [
      { ...row, id: "p1", siteId: MODENA, completion: { finding: true } },
      { ...row, id: "p2", siteId: BOLOGNA, completion: { finding: true, other: false } },
      { ...row, id: "p3", siteId: BOLOGNA, completion: {} },
    ] satisfies ListedRow[],
    [
      { id: "p1", meta: { kind: "patient", pseudonym: "MO-001" }, revision: 0 },
      { id: "p2", meta: { kind: "patient", pseudonym: "BO-002" }, revision: 0 },
      { id: "p3", error: "authentication-failed" },
    ] satisfies OpenedRow[],
  );
  index.apply(
    "study",
    [{ ...row, id: "st1", siteId: MODENA, patientId: "p1", ordinal: 0 }],
    [{ id: "st1", meta: { kind: "study", label: "Baseline", date: "2019-03-02" }, revision: 0 }],
  );
  const series = { ...row, siteId: MODENA, studyId: "st1", plugin: "ygg.volume@1" };
  index.apply(
    "series",
    [
      { ...series, id: "se1", modality: "ct", assetCount: 12, totalBytes: 1, deidReceipt: null },
      {
        ...series,
        id: "se2",
        modality: "mri",
        assetCount: 0,
        // An upload that stopped before its first image.
        expectedAssets: 3,
        totalBytes: 0,
        deidReceipt: null,
      },
    ] as ListedRow[],
    [
      { id: "se1", meta: { kind: "series", description: "CT chest" }, revision: 0 },
      { id: "se2", meta: { kind: "series", description: "MR T1" }, revision: 0 },
    ],
  );
  return index;
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A clinical form of each filter kind. */
const FORM_MANIFEST = {
  manifestVersion: 1,
  modalities: [],
  structure: {
    clinicalForm: [
      {
        id: "sex",
        name: "Sex",
        type: "ygg.classification.single@1",
        config: {
          options: [
            { id: "female", name: "Female" },
            { id: "male", name: "Male" },
          ],
        },
      },
      { id: "age", name: "Age", type: "ygg.value.number@1", config: {} },
      { id: "smoker", name: "Smoker", type: "ygg.classification.boolean@1", config: {} },
      { id: "notes", name: "Notes", type: "ygg.value.text@1", config: {} },
      { id: "outline", name: "Outline", type: "ygg.geometry.box@1", config: { labels: [] } },
    ],
  },
  tasks: [],
} as unknown as Parameters<typeof formFilterControls>[0];

/** Three patients with clinical form answers (BO-003 answered nothing). */
function formIndex(): ProjectIndex {
  const index = new ProjectIndex();
  index.apply(
    "patient",
    [
      { ...row, id: "p1", siteId: MODENA, completion: {} },
      { ...row, id: "p2", siteId: MODENA, completion: {} },
      { ...row, id: "p3", siteId: MODENA, completion: {} },
    ] satisfies ListedRow[],
    [
      {
        id: "p1",
        meta: {
          kind: "patient",
          pseudonym: "MO-001",
          form: {
            sex: { choice: "female" },
            age: { value: 54 },
            smoker: { value: true },
            notes: { text: "Prior surgery" },
          },
        },
        revision: 0,
      },
      {
        id: "p2",
        meta: {
          kind: "patient",
          pseudonym: "MO-002",
          form: { sex: { choice: "male" }, age: { value: 61 }, smoker: { value: false } },
        },
        revision: 0,
      },
      { id: "p3", meta: { kind: "patient", pseudonym: "BO-003" }, revision: 0 },
    ] satisfies OpenedRow[],
  );
  return index;
}

/** Keeps the worklist's view as the workspace page does, and its URL filters as the route. */
function Host(props: Omit<WorklistProps, "view" | "onViewChange"> & { withForm?: boolean }) {
  const { withForm, ...rest } = props;
  const [view, setView] = useState<WorklistView | null>(null);
  const [filters, setFilters] = useState<UrlFormFilters | undefined>(undefined);
  const form = withForm
    ? {
        controls: FORM_CONTROLS,
        types: FORM_TYPES,
        filters,
        onFiltersChange: setFilters,
      }
    : undefined;
  return <Worklist {...rest} view={view} onViewChange={setView} {...(form && { form })} />;
}

const FORM_CONTROLS = formFilterControls(FORM_MANIFEST, registry);
const FORM_TYPES = fieldTypes(FORM_MANIFEST, registry);

function renderWorklist(props: Partial<WorklistProps> & { withForm?: boolean } = {}) {
  const onSelect = vi.fn();
  const onRefresh = vi.fn();
  const index = props.index ?? seedIndex();
  render(
    <IntlProvider locale="en" messages={messages}>
      <WorkspaceShell
        header={null}
        worklist={
          <Host
            index={index}
            sites={sites}
            scopedSiteId={null}
            selected={undefined}
            onSelect={onSelect}
            syncing={false}
            onRefresh={onRefresh}
            {...props}
          />
        }
        taskPanel={null}
      >
        {null}
      </WorkspaceShell>
    </IntlProvider>,
  );
  return { onSelect, onRefresh, tree: screen.getByRole("treegrid") };
}

const folder = (id: string, name: string, readers: [string, number, number][]): Folder => ({
  id,
  name,
  revision: 0,
  readers: readers.map(([userId, done, total]) => ({ userId, done, total })),
  patients: 40,
  done: 12,
  total: 40,
});

/** MO-001 in Marco's folder, BO-002 in the caller's own; both read by Marco. */
function withFolders(items: Folder[], placed: Record<string, string> = {}) {
  const index = seedIndex();
  for (const [id, folderId] of Object.entries(placed)) {
    const patient = index.patients.get(id);
    if (patient) index.patients.set(id, { ...patient, folderId });
  }
  const folders: WorklistFolders = {
    all: {
      items,
      none: { patients: 0, done: 0, total: 0 },
      people: new Map([["marco", "Marco Verdi"]]),
    },
    userId: "me",
    readBy: () => ["marco", "gone"],
  };
  return { index, folders };
}
const MARCO = folder("f1", "Batch 1", [["marco", 12, 40]]);
const MINE = folder("f2", "Batch 2", [["me", 31, 40]]);

describe("folders in the worklist", () => {
  const rows = (tree: HTMLElement) =>
    within(tree)
      .getAllByRole("row")
      .map((element) => element.textContent);

  test("one's own come first and open, then the open ones, the others' and no folder", () => {
    const { index, folders } = withFolders([MARCO, folder("f3", "Extra", []), MINE], {
      p1: "f1",
    });
    const loose = index.patients.get("p2");
    index.patients.set("p4", { ...(loose as PatientEntry), id: "p4", folderId: "f2" });
    const { tree } = renderWorklist({ index, folders });
    expect(rows(tree)).toEqual([
      expect.stringContaining("Your folders"),
      expect.stringMatching(/Batch 2.*31 of 40/),
      expect.stringMatching(/BO-002.*Read by Marco Verdi and another reader/),
      expect.stringContaining("Open to every reader"),
      expect.stringMatching(/Extra.*12 of 40/),
      expect.stringContaining("Other folders"),
      expect.stringMatching(/Batch 1.*Marco Verdi.*12 of 40/),
      expect.stringContaining("No folder"),
      expect.stringContaining("BO-002"),
    ]);
  });

  test("a folder opens and closes by keyboard and opens nothing else", async () => {
    const { index, folders } = withFolders([MARCO, MINE], { p1: "f1", p2: "f2" });
    const { tree, onSelect } = renderWorklist({ index, folders });
    const user = userEvent.setup();
    expect(within(tree).queryByText("MO-001")).toBeNull();
    await user.click(within(tree).getByText("Batch 1"));
    expect(within(tree).getByText("MO-001")).toBeTruthy();
    await user.keyboard("{ArrowLeft}");
    expect(within(tree).queryByText("MO-001")).toBeNull();
    expect(onSelect).not.toHaveBeenCalled();
    await user.keyboard("{ArrowRight}{ArrowDown}{Enter}");
    expect(onSelect).toHaveBeenCalledWith("p1");
    await expectNoAxeViolations();
  });

  test("a search shows what it finds in closed folders, and closes them again after", async () => {
    const { index, folders } = withFolders([MARCO, MINE], { p1: "f1", p2: "f2" });
    const { tree } = renderWorklist({ index, folders });
    const user = userEvent.setup();
    const search = screen.getByRole("searchbox");
    await user.type(search, "mo-");
    expect(within(tree).getByText("MO-001")).toBeTruthy();
    expect(within(tree).queryByText("Batch 2")).toBeNull();
    await user.clear(search);
    expect(within(tree).queryByText("MO-001")).toBeNull();
    expect(within(tree).getByText("Batch 2")).toBeTruthy();
  });

  test("a member no folder names has them under one heading", () => {
    const { index, folders } = withFolders([MARCO], { p1: "f1", p2: "f1" });
    const { tree } = renderWorklist({ index, folders });
    expect(rows(tree)).toEqual(["Folders", expect.stringContaining("Batch 1")]);
  });

  test("without folders nothing changes: no heading, no reader", () => {
    const { index, folders } = withFolders([]);
    const { tree } = renderWorklist({ index, folders });
    expect(rows(tree)).toHaveLength(2);
    expect(within(tree).queryByText(/Read by/)).toBeNull();
  });
});

describe("worklist model", () => {
  test("locates items with their ancestors", () => {
    const index = seedIndex();
    const series = locate(index, "se1");
    expect([series.patient?.id, series.study?.id, series.series?.id]).toEqual(["p1", "st1", "se1"]);
    expect(ancestorKeys(series)).toEqual(["p1", "st1"]);
    expect(ancestorKeys(locate(index, "st1"))).toEqual(["p1"]);
    expect(ancestorKeys(locate(index, "p1"))).toEqual([]);
    expect(locate(index, "missing")).toEqual({});
    expect(locate(index, undefined)).toEqual({});
    const tree = worklistTree(index, { siteId: MODENA });
    expect(tree.map((n) => n.id)).toEqual(["p1"]);
  });

  test("a patient- or study-level item opens its first series", () => {
    const index = seedIndex();
    expect(firstSeriesOf(index, { patientId: "p1" })).toBe("se1");
    expect(firstSeriesOf(index, { patientId: "p1", studyId: "st1" })).toBe("se1");
    expect(firstSeriesOf(index, { patientId: "p2" })).toBeUndefined();
  });

  test("the member's work per row: a draft wins, then open work; counts on the patient", () => {
    const at = (seriesId: string | null, status: "todo" | "draft" | "submitted" | null) => ({
      patientId: "p1",
      studyId: seriesId ? "st1" : null,
      seriesId,
      status,
    });
    const work = rowWork([
      at(null, "submitted"),
      at("se1", "submitted"),
      at("se1", "todo"),
      at("se2", "draft"),
    ]);
    expect(work.get("se1")).toMatchObject({ own: "todo", status: "todo" });
    expect(work.get("se2")).toMatchObject({ own: "draft" });
    expect(work.get("st1")).toMatchObject({ own: undefined, status: "draft", total: 2, done: 0 });
    expect(work.get("p1")).toMatchObject({
      own: "done",
      status: "draft",
      total: 3,
      done: 1,
    });
    // Filters match a row's own item; the tree keeps the rows above a match.
    const keep = (id: string) => matches("todo", work.get(id), undefined);
    expect(keep("se1") && keep("se2") && !keep("p1")).toBe(true);
    const tree = worklistTree(seedIndex(), {}, (id) => matches("done", work.get(id), undefined));
    expect(tree.map((node) => node.id)).toEqual(["p1"]);
    expect(tree[0]?.kind === "patient" && tree[0].children).toEqual([]);
    expect(itemsInOrder(seedIndex(), (id) => id === "se2" || id === "p2")).toEqual(["p2", "se2"]);
  });

  test("others' work on an item: the most members of any target, the latest save", () => {
    const work = rowWork([
      {
        patientId: "p1",
        studyId: "st1",
        seriesId: "se1",
        status: null,
        others: 1,
        othersSavedAt: "2026-12-01T10:00:00Z",
      },
      {
        patientId: "p1",
        studyId: "st1",
        seriesId: "se1",
        status: "todo",
        others: 2,
        othersSavedAt: "2026-12-02T10:00:00Z",
      },
      { patientId: "p1", studyId: "st1", seriesId: "se2", status: "todo" },
      { patientId: "p1", studyId: "st1", seriesId: "se3", status: "submitted" },
    ]);
    expect(work.get("se1")).toMatchObject({ others: 2, othersSavedAt: "2026-12-02T10:00:00Z" });
    // A study row tells of its own item only.
    expect(work.get("st1")).toMatchObject({ others: 0 });
    const keep = (filter: "others" | "nobody") => (id: string) =>
      matches(filter, work.get(id), undefined);
    expect(["se1", "se2", "se3"].filter(keep("others"))).toEqual(["se1"]);
    // Nobody's: no other member's work and none of the caller's own.
    expect(["se1", "se2", "se3"].filter(keep("nobody"))).toEqual(["se2"]);
  });
});

describe("Worklist", () => {
  test("lists patients and their series (a single study is no level), and selects", async () => {
    const { onSelect, tree } = renderWorklist();
    const patients = within(tree).getAllByRole("row");
    expect(patients.map((r) => r.textContent)).toEqual(["BO-002Bologna", "MO-001Modena"]);
    expect(screen.getByText("2 patients")).toBeDefined();
    expect(screen.getByText("1 record hidden (unverified).")).toBeDefined();

    // Pressing a patient opens it, as its arrow does.
    await userEvent.click(patients[1] as HTMLElement);
    expect(onSelect).toHaveBeenCalledWith("p1");
    expect(within(tree).queryByRole("row", { name: /Baseline/ })).toBeNull();
    // Written names stay; the modality is no longer repeated; the count only above one.
    expect(within(tree).getByRole("row", { name: /CT chest/ }).textContent).toBe(
      "CT chest1212 images",
    );
    const empty = within(tree).getByRole("row", { name: /MR T1/ });
    expect(empty.textContent).toBe("MR T1Incomplete: 0 of 3 images uploadedNo images");
    await userEvent.click(empty);
    expect(onSelect).toHaveBeenCalledWith("se2");
    await expectNoAxeViolations();
  });

  test("searches pseudonyms and filters by site", async () => {
    const { tree } = renderWorklist();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search pseudonyms" }), "mo");
    expect(
      within(tree)
        .getAllByRole("row")
        .map((r) => r.textContent),
    ).toEqual(["MO-001Modena"]);
    expect(screen.getByText("1 of 2 patients")).toBeDefined();
    await userEvent.type(screen.getByRole("searchbox"), "x");
    expect(within(tree).getByText("No patient matches.")).toBeDefined();
    await userEvent.clear(screen.getByRole("searchbox"));

    await userEvent.click(screen.getByRole("button", { name: /Site/ }));
    await userEvent.click(screen.getByRole("option", { name: "Bologna" }));
    expect(
      within(tree)
        .getAllByRole("row")
        .map((r) => r.textContent),
    ).toEqual(["BO-002Bologna"]);
  });

  test("a site-scoped member sees the scope and no site filter", () => {
    const index = new ProjectIndex();
    renderWorklist({ index, scopedSiteId: BOLOGNA });
    expect(screen.getByText("Site: Bologna")).toBeDefined();
    expect(screen.queryByRole("button", { name: /Site/ })).toBeNull();
    expect(screen.getByText("No patients yet.")).toBeDefined();
  });

  test("opens with the selected item's ancestors expanded; refreshes on request", async () => {
    const { tree, onRefresh } = renderWorklist({ selected: "se1" });
    const selected = within(tree).getByRole("row", { name: /CT chest/ });
    expect(selected.getAttribute("aria-selected")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Refresh the worklist" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  test("marks each row's status and filters by it", async () => {
    const work = rowWork([
      { patientId: "p1", studyId: "st1", seriesId: "se1", status: "draft" },
      { patientId: "p1", studyId: "st1", seriesId: "se2", status: "submitted" },
    ]);
    const onFilterChange = vi.fn();
    const { tree } = renderWorklist({
      selected: "se1",
      status: {
        work: (id) => work.get(id),
        consensus: (id) => (id === "se2" ? "waiting" : undefined),
        filter: undefined,
        filters: ["todo", "draft", "done", "consensus"],
        onFilterChange,
        keep: () => true,
      },
    });
    expect(within(tree).getByRole("row", { name: /MO-001/ }).textContent).toContain(
      "1 of 2 items done",
    );
    expect(within(tree).getByRole("row", { name: /CT chest/ }).textContent).toContain("Draft");
    expect(within(tree).getByRole("row", { name: /MR T1/ }).textContent).toContain(
      "Needs consensus",
    );
    await userEvent.click(screen.getByRole("button", { name: /Status/ }));
    await userEvent.click(screen.getByRole("option", { name: "Drafts" }));
    expect(onFilterChange).toHaveBeenCalledWith("draft");
    await expectNoAxeViolations();
  });

  test("says nothing on untouched rows; a correction project's say Edited and Reviewed", () => {
    const work = rowWork([
      { patientId: "p1", studyId: "st1", seriesId: "se1", status: "draft" },
      { patientId: "p1", studyId: "st1", seriesId: "se2", status: "submitted" },
    ]);
    const { tree } = renderWorklist({
      selected: "se1",
      status: {
        work: (id) => work.get(id),
        consensus: () => undefined,
        filter: undefined,
        filters: ["todo", "draft", "done"],
        onFilterChange: vi.fn(),
        keep: () => true,
        review: true,
      },
    });
    expect(within(tree).getByRole("row", { name: /CT chest/ }).textContent).toContain("Edited");
    expect(within(tree).getByRole("row", { name: /MR T1/ }).textContent).toContain("Reviewed");
    cleanup();
    const untouched = rowWork([
      { patientId: "p1", studyId: "st1", seriesId: "se1", status: "todo" },
    ]);
    const plain = renderWorklist({
      selected: "se1",
      status: {
        work: (id) => untouched.get(id),
        consensus: () => undefined,
        filter: undefined,
        filters: ["todo", "draft", "done"],
        onFilterChange: vi.fn(),
        keep: () => true,
      },
    });
    const row = within(plain.tree).getByRole("row", { name: /CT chest/ });
    expect(row.querySelector('[data-guide="worklist-status"]')).toBeNull();
  });

  test("folders by modality: several series of one modality are one folder", async () => {
    const index = seedIndex();
    const series = { ...row, siteId: MODENA, studyId: "st1", plugin: "ygg.image2d@1" };
    index.apply(
      "series",
      [1, 2, 3].map((n) => ({
        ...series,
        id: `ph${n}`,
        modality: "intraoral-photo",
        assetCount: 1,
        totalBytes: 1,
        deidReceipt: null,
      })) as ListedRow[],
      [1, 2, 3].map((n) => ({
        id: `ph${n}`,
        meta: { kind: "series" as const, description: `intraoral_${n}_MO-001` },
        revision: 0,
      })),
    );
    const { tree, onSelect } = renderWorklist({ index, selected: "p1" });
    const folder = within(tree).getByRole("row", { name: /intraoral-photo/ });
    expect(folder.textContent).toBe("intraoral-photo3");
    // The folder opens, and opens its study laid out by its entry (the photographs together).
    await userEvent.click(folder);
    expect(onSelect).not.toHaveBeenCalledWith(expect.stringMatching(/^group:/));
    expect(onSelect).toHaveBeenCalledWith("st1", "intraoral-photo");
    expect(
      ["1", "2", "3"].map((n) => within(tree).getByRole("row", { name: new RegExp(`^${n}`) })),
    ).toHaveLength(3);
  });

  test("a study opened by its folder shows that folder selected", () => {
    const index = seedIndex();
    const series = { ...row, siteId: MODENA, studyId: "st1", plugin: "ygg.image2d@1" };
    index.apply(
      "series",
      [1, 2].map((n) => ({
        ...series,
        id: `ph${n}`,
        modality: "photo",
        assetCount: 1,
        totalBytes: 1,
        deidReceipt: null,
      })) as ListedRow[],
      [1, 2].map((n) => ({ id: `ph${n}`, meta: { kind: "series" as const }, revision: 0 })),
    );
    const { tree } = renderWorklist({ index, selected: "st1", selectedEntry: "photo" });
    const folder = tree.querySelector('[data-guide="worklist-group"]');
    expect(folder?.getAttribute("aria-selected")).toBe("true");
    expect(folder?.getAttribute("aria-expanded")).toBe("true");
  });

  test("draws each series' thumbnail before its name", () => {
    const { tree } = renderWorklist({
      selected: "se1",
      thumbnail: (seriesId) => <span data-testid={`thumbnail-${seriesId}`} />,
    });
    const row = within(tree).getByRole("row", { name: /CT chest/ });
    expect(within(row).getByTestId("thumbnail-se1")).toBeTruthy();
  });
});

describe("clinical form filters", () => {
  test("controls follow the field types; fields without a comparable value have none", () => {
    expect(FORM_CONTROLS.map((c) => [c.field, c.kind])).toEqual([
      ["sex", "choice"],
      ["age", "range"],
      ["smoker", "choice"],
      ["notes", "text"],
    ]);
  });

  test("predicates match answers; unanswered fields match no filter", () => {
    const index = formIndex();
    const names = (url: UrlFormFilters, texts: Record<string, string> = {}) =>
      index
        .searchPatients({ form: formPredicates(FORM_CONTROLS, FORM_TYPES, url, texts) })
        .map((p) => p.meta.pseudonym);
    expect(names({})).toEqual(["BO-003", "MO-001", "MO-002"]);
    expect(names({ sex: { choice: "male" } })).toEqual(["MO-002"]);
    expect(names({ age: { min: 50, max: 60 } })).toEqual(["MO-001"]);
    expect(names({ age: { min: 55 } })).toEqual(["MO-002"]);
    expect(names({ smoker: { choice: "no" } })).toEqual(["MO-002"]);
    expect(names({ sex: { choice: "female" }, smoker: { choice: "yes" } })).toEqual(["MO-001"]);
    expect(names({}, { notes: "SURG" })).toEqual(["MO-001"]);
    // A filter of a field the manifest no longer has is ignored.
    expect(names({ gone: { choice: "x" } })).toEqual(["BO-003", "MO-001", "MO-002"]);
  });

  test("the URL parameter keeps only well-formed filters", () => {
    expect(parseUrlFormFilters(undefined)).toBeUndefined();
    expect(parseUrlFormFilters("sex")).toBeUndefined();
    expect(
      parseUrlFormFilters({
        sex: { choice: "male" },
        age: { min: 10, max: "x" },
        bad: { choice: "../x" },
        "../x": { choice: "a" },
        empty: {},
      }),
    ).toEqual({ sex: { choice: "male" }, age: { min: 10 } });
  });

  test("the worklist filters by a choice, a range and text", async () => {
    const { tree } = renderWorklist({ index: formIndex(), withForm: true });
    const rows = () =>
      within(tree)
        .queryAllByRole("row")
        .map((r) => r.textContent);
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(toggle);
    await userEvent.click(screen.getByRole("button", { name: /Sex/ }));
    await userEvent.click(screen.getByRole("option", { name: "Female" }));
    expect(rows()).toEqual(["MO-001Modena"]);
    expect(screen.getByRole("button", { name: "Filters (1)" })).toBeDefined();
    await userEvent.click(screen.getByRole("button", { name: /Sex/ }));
    await userEvent.click(screen.getByRole("option", { name: "Any" }));

    const from = screen.getByRole("textbox", { name: "Age from" });
    await userEvent.type(from, "60");
    await userEvent.tab();
    expect(rows()).toEqual(["MO-002Modena"]);
    await userEvent.type(screen.getByRole("searchbox", { name: "Notes contains" }), "surgery");
    expect(within(tree).getByText("No patient matches.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Filters (2)" })).toBeDefined();
    await expectNoAxeViolations();
    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(rows()).toHaveLength(3);
  });
});

describe("what a row or button opens", () => {
  /** MO-001 with a second study (st2) holding two photographs and nothing else. */
  function twoStudies() {
    const index = seedIndex();
    index.apply(
      "study",
      [{ ...row, id: "st2", siteId: MODENA, patientId: "p1", ordinal: 1 }],
      [{ id: "st2", meta: { kind: "study" }, revision: 0 }],
    );
    const series = { ...row, siteId: MODENA, studyId: "st2", plugin: "ygg.image2d@1" };
    index.apply(
      "series",
      [1, 2].map((n) => ({
        ...series,
        id: `ph${n}`,
        modality: "photo",
        assetCount: 1,
        totalBytes: 1,
        deidReceipt: null,
      })) as ListedRow[],
      [1, 2].map((n) => ({ id: `ph${n}`, meta: { kind: "series" as const }, revision: 0 })),
    );
    return index;
  }

  test("a modality folder stands for its study laid out by that entry", () => {
    const index = twoStudies();
    // Several studies: the folder sits under the study's row.
    expect(studyRowKey(index, "st2", "photo", ["photo"])).toBe(groupId("st2", "photo"));
    expect(studyRowKey(index, "st2", undefined, ["ct", "photo"])).toBe(groupId("st2", "photo"));
    // An entry of one series has no folder: the study's own row stands for it.
    expect(studyRowKey(index, "st1", "ct", ["ct", "mri"])).toBeUndefined();
    expect(studyRowKey(index, "nope", undefined, [])).toBeUndefined();
    const tree = worklistTree(index, {}, undefined, ["ct", "mri", "photo"]);
    const patient = tree.find((node) => node.id === "p1");
    const folder = patient?.kind === "patient" ? patient.children[1] : undefined;
    expect(folder).toMatchObject({ kind: "study", id: "st2" });
    expect(folder?.kind === "study" && folder.children[0]).toMatchObject({
      kind: "group",
      study: "st2",
      modality: "photo",
    });
  });

  test("Open in the workspace opens a patient's study with work left, else one with series", () => {
    const index = twoStudies();
    expect(studyToOpen(index, "p1")).toBe("st1");
    const work = new Map([
      ["st1", { status: "done" as const }],
      ["st2", { status: "todo" as const }],
    ]);
    expect(studyToOpen(index, "p1", (id) => work.get(id))).toBe("st2");
    expect(studyToOpen(index, "p2")).toBeUndefined();
  });
});
