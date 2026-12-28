import { readFileSync } from "node:fs";
import { validate } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import type { Annotation } from "../annotate/api.ts";
import { ProjectIndex } from "../data/projectIndex.ts";
import { exportTexts } from "../wizard/text.ts";
import {
  BUNDLED_DESCRIPTORS,
  bundledRegistration,
  checkWorker,
  type ExportRow,
  type ExportStatus,
  type ExportWorker,
  newLinkCode,
  operatorRuns,
  ownWorkerPlan,
  parseSealedLink,
  sealedLinkText,
} from "./api.ts";
import { checkedParameters, DraftMismatch, InvalidParameters, resumeExport } from "./create.ts";
import { decodeForm, EMPTY_FORM, parametersOf } from "./form.ts";
import {
  applyConsensus,
  labelsIn,
  matchAnnotations,
  type ScopeWorker,
  taskIdOf,
} from "./inputs.ts";
import { curlCommand } from "./LinkFields.tsx";
import { usableWorkers } from "./NewExport.tsx";
import {
  choose,
  countOf,
  NO_FILTERS,
  patientStatus,
  resolve,
  selectionTree,
  unchoose,
} from "./selection.ts";

const SITE_A = "site-a";
const SITE_B = "site-b";

/** Two patients at two sites: P1 with a CT and an MR study, P2 with one CT study. */
function index(): ProjectIndex {
  const at = "2026-10-08T10:00:00Z";
  const base = { createdAt: at, updatedAt: at, revision: 1 };
  const series = (id: string, studyId: string, modality: string, bytes: number) => ({
    ...base,
    id,
    siteId: SITE_A,
    studyId,
    modality,
    plugin: "ygg.volume@1",
    assetCount: 2,
    totalBytes: bytes,
    deidReceipt: null,
    meta: { kind: "series", description: id },
  });
  const snapshot = {
    version: 2,
    newest: {},
    revisions: [],
    patients: [
      {
        ...base,
        id: "p1",
        siteId: SITE_A,
        completion: { grade: true },
        meta: { kind: "patient", pseudonym: "EXP-001", form: { sex: "F" } },
      },
      {
        ...base,
        id: "p2",
        siteId: SITE_B,
        completion: { grade: false },
        meta: { kind: "patient", pseudonym: "EXP-002", form: { sex: "M" } },
      },
    ],
    studies: [
      { ...base, id: "s1", siteId: SITE_A, patientId: "p1", ordinal: 0, meta: { kind: "study" } },
      { ...base, id: "s2", siteId: SITE_A, patientId: "p1", ordinal: 1, meta: { kind: "study" } },
      { ...base, id: "s3", siteId: SITE_B, patientId: "p2", ordinal: 0, meta: { kind: "study" } },
    ],
    series: [
      series("ct1", "s1", "ct", 100),
      series("mr1", "s2", "mr", 200),
      series("ct3", "s3", "ct", 400),
    ],
    unreadable: [],
  };
  const built = ProjectIndex.deserialize(new TextEncoder().encode(JSON.stringify(snapshot)));
  if (!built) throw new Error("bad snapshot");
  return built;
}

describe("selection", () => {
  it("reads whether the required series are uploaded from the completion flags", () => {
    expect(patientStatus({})).toBe("todo");
    expect(patientStatus({ a: false })).toBe("todo");
    expect(patientStatus({ a: true, b: false })).toBe("started");
    expect(patientStatus({ a: true, b: true })).toBe("done");
  });

  it("filters by site, modality, uploaded series and a clinical field", () => {
    const idx = index();
    const ids = (filters = NO_FILTERS) => selectionTree(idx, filters).map((node) => node.id);
    expect(ids()).toEqual(["p1", "p2"]);
    expect(ids({ ...NO_FILTERS, siteId: SITE_B })).toEqual(["p2"]);
    expect(ids({ ...NO_FILTERS, completion: "done" })).toEqual(["p1"]);
    expect(ids({ ...NO_FILTERS, field: "sex", value: "m" })).toEqual(["p2"]);
    expect(ids({ ...NO_FILTERS, text: "002" })).toEqual(["p2"]);
    const mr = selectionTree(idx, { ...NO_FILTERS, modality: "mr" });
    expect(mr.map((node) => node.id)).toEqual(["p1"]);
    expect(mr[0]?.kind === "patient" && mr[0].children.map((s) => s.id)).toEqual(["s2"]);
  });

  it("takes a row with its ancestors and the descendants the filters show", () => {
    const idx = index();
    const ctOnly = selectionTree(idx, { ...NO_FILTERS, modality: "ct" });
    const chosen = choose(idx, ctOnly, new Set(), ["p1"]);
    expect([...chosen].sort()).toEqual(["ct1", "p1", "s1"]);
    // A series alone takes its study and patient.
    const all = selectionTree(idx, NO_FILTERS);
    expect([...choose(idx, all, new Set(), ["ct3"])].sort()).toEqual(["ct3", "p2", "s3"]);
    const both = choose(idx, all, chosen, ["mr1"]);
    expect(countOf(resolve(idx, both))).toEqual({
      patients: 1,
      studies: 2,
      series: 2,
      images: 4,
      bytes: 300,
    });
    // Dropping the last series of a study drops the study, and the patient with its last study.
    const less = unchoose(idx, both, ["mr1"]);
    expect([...less].sort()).toEqual(["ct1", "p1", "s1"]);
    expect([...unchoose(idx, less, ["ct1"])]).toEqual([]);
  });

  it("counts only rows the index holds, with their parents chosen", () => {
    const idx = index();
    const resolved = resolve(idx, new Set(["ct1", "s1", "unknown"]));
    expect(resolved.series).toEqual([]);
    expect(resolved.studies).toEqual([]);
  });
});

describe("labels and annotations", () => {
  it("reads the labels a payload uses", () => {
    expect([...labelsIn({ label: "lesion", segments: [{ value: 1, label: "edema" }] })]).toEqual([
      "lesion",
      "edema",
    ]);
    expect([...labelsIn({ choice: "high" })]).toEqual([]);
    expect(taskIdOf("mask@3")).toBe("mask");
  });

  it("matches by task, status, label and target, from opened payloads only", async () => {
    const idx = index();
    const resolved = resolve(idx, choose(idx, selectionTree(idx, NO_FILTERS), new Set(), ["p1"]));
    const row = (id: string, status: string, target: string, patientId = "p1") =>
      ({
        id,
        status,
        task: "mask@1",
        type: "ygg.labelmap@1",
        patientId,
        seriesId: target,
        target: { kind: "series", id: target },
        revision: 1,
        provenance: { actor: { kind: "user", id: "u" } },
        payload: { epoch: 1, keyMode: "derived", sealedKey: null, ciphertext: "" },
      }) as unknown as Annotation;
    const rows = [
      row("a1", "submitted", "ct1"),
      row("a2", "submitted", "mr1"),
      row("a3", "draft", "ct1"),
      row("a4", "submitted", "ct3", "p2"),
      row("a5", "submitted", "ct1"),
    ];
    const bodies: Record<string, unknown> = {
      a1: { segments: [{ label: "tumour" }] },
      a2: { segments: [{ label: "edema" }] },
      a3: { segments: [{ label: "tumour" }] },
      a5: null,
    };
    const worker = {
      openRows: async () => [],
      openAnnotations: async (_: string, items: readonly { id: string }[]) =>
        items.map((item) =>
          bodies[item.id] === null
            ? { id: item.id, revision: 1, error: "authentication-failed" }
            : { id: item.id, revision: 1, payload: { body: bodies[item.id] } },
        ),
    } as unknown as ScopeWorker;
    const { matched, leftOut } = await matchAnnotations(
      "project",
      resolved,
      { tasks: [{ task: "mask", labels: ["tumour"] }], statuses: ["submitted"] },
      new Map([["mask", "ygg.labelmap@1"]]),
      async () => rows,
      worker,
    );
    expect(matched.map((m) => m.row.id)).toEqual(["a1"]);
    expect(leftOut).toEqual([{ kind: "annotation", id: "a5", reason: "authentication-failed" }]);
  });
});

describe("the form", () => {
  it("makes valid parameters and drops what is empty", () => {
    const parameters = parametersOf(
      {
        ...EMPTY_FORM,
        title: " Lesions ",
        licenceName: "CC BY 4.0",
        licenceSpdx: "CC-BY-4.0",
        tasks: { mask: ["tumour"], lesion: null },
        statuses: ["submitted"],
        includeProtocol: true,
      },
      "The protocol.",
      { "0192f0c4-0040-7a51-9b3e-5c2a1f0e0040": "Tumour" },
    );
    expect(parameters).toEqual({
      formats: ["ygg-native", "tables-csv", "nifti-labelmaps"],
      names: "ids",
      tasks: [{ task: "mask", labels: ["tumour"] }, { task: "lesion" }],
      statuses: ["submitted"],
      licence: { name: "CC BY 4.0", spdx: "CC-BY-4.0" },
      card: { title: "Lesions", protocol: "The protocol." },
      texts: { "0192f0c4-0040-7a51-9b3e-5c2a1f0e0040": "Tumour" },
    });
    expect(validate("urn:ygg:schema:export:parameters:1", parameters).ok).toBe(true);
    expect(parametersOf(EMPTY_FORM, null)).toEqual({
      formats: ["ygg-native", "tables-csv", "nifti-labelmaps"],
      names: "ids",
    });
    expect(() =>
      checkedParameters({ ...parametersOf(EMPTY_FORM, null), formats: [] as never }),
    ).toThrow(InvalidParameters);
    // Tracked shapes frame by frame: only when asked, and only with tables.
    expect(parametersOf({ ...EMPTY_FORM, trackFrames: true }, null).trackFrames).toBe(true);
    expect(
      parametersOf({ ...EMPTY_FORM, trackFrames: true, formats: ["ygg-native"] }, null),
    ).not.toHaveProperty("trackFrames");
    expect(parametersOf({ ...EMPTY_FORM, trackFrames: false }, null)).not.toHaveProperty(
      "trackFrames",
    );
  });

  it("gives the worker the opened texts of the selected tasks and the form", () => {
    const sealed = (id: string) => ({ enc: "AAAA", id, epoch: 1 });
    const ids = (n: number) => `0192f0c4-00${n}0-7a51-9b3e-5c2a1f0e0040`;
    const raw = {
      manifestVersion: 1,
      structure: {
        clinicalForm: [{ id: "age", name: sealed(ids(1)), type: "ygg.value.number@1" }],
      },
      tasks: [
        {
          id: "mask",
          name: "Mask",
          type: "ygg.segmentation.labelmap@1",
          level: "series",
          config: {
            labels: [
              { id: "tumour", name: sealed(ids(2)), color: "#000000", guideline: sealed(ids(3)) },
              { id: "organ", name: sealed(ids(4)), color: "#000000" },
            ],
          },
        },
        { id: "other", name: sealed(ids(5)), type: "ygg.value.text@1", level: "patient" },
      ],
    };
    const opened = JSON.parse(
      JSON.stringify(raw)
        .replace(JSON.stringify(sealed(ids(1))), '"Age"')
        .replace(JSON.stringify(sealed(ids(2))), '"Tumour"')
        .replace(JSON.stringify(sealed(ids(3))), '"Enhancing."')
        .replace(JSON.stringify(sealed(ids(5))), '"Other"'),
    );
    const text = JSON.stringify(raw);
    // The organ's name stayed encrypted (no key): left out. The other task is not selected.
    expect(exportTexts(text, opened, new Set(["mask"]), false)).toEqual({
      [ids(1)]: "Age",
      [ids(2)]: "Tumour",
    });
    expect(exportTexts(text, opened, new Set(["mask"]), true)).toEqual({
      [ids(1)]: "Age",
      [ids(2)]: "Tumour",
      [ids(3)]: "Enhancing.",
    });
  });

  it("reads a stored draft leniently and keys it apart from the project", () => {
    expect(decodeForm(null)).toBeNull();
    expect(decodeForm("{")).toBeNull();
    expect(decodeForm(JSON.stringify({ v: 1, days: 3, filters: { text: "x" } }))).toEqual({
      ...EMPTY_FORM,
      days: 3,
      filters: { ...NO_FILTERS, text: "x" },
    });
    // A new release takes everything; a form kept with rows chosen, before the choice, its rows.
    expect(EMPTY_FORM.scope).toBe("everything");
    expect(decodeForm(JSON.stringify({ v: 1, chosen: ["p1"] }))?.scope).toBe("selection");
    expect(decodeForm(JSON.stringify({ v: 1, scope: "selection" }))?.scope).toBe("selection");
    // An interrupted export keeps what the admin confirmed; a bare ID (an older draft) is dropped.
    const pending = {
      id: "01928c4e-1234-7000-8000-0000000000cd",
      worker: "01928c4e-1234-7000-8000-0000000000ef",
      destination: "worker",
      protect: false,
    };
    expect(decodeForm(JSON.stringify({ v: 1, pending }))?.pending).toEqual(pending);
    expect(decodeForm(JSON.stringify({ v: 1, pending: pending.id }))?.pending).toBeNull();
    expect(
      decodeForm(JSON.stringify({ v: 1, pending: { ...pending, destination: "elsewhere" } }))
        ?.pending,
    ).toBeNull();
  });

  it("resumes nothing on a draft whose worker or destination the server changed (G2-M5)", async () => {
    const started = {
      id: "01928c4e-1234-7000-8000-0000000000cd",
      worker: "01928c4e-1234-7000-8000-0000000000ef",
      destination: "worker" as const,
      protect: false,
    };
    const row = { id: started.id, worker: started.worker, destination: "worker", status: "draft" };
    const changes = [
      { destination: "host" },
      { worker: "01928c4e-1234-7000-8000-000000000001" },
      { id: "01928c4e-1234-7000-8000-000000000002" },
    ];
    for (const change of changes) {
      const draft = { ...row, ...change } as unknown as ExportRow;
      // Refused before anything is read, granted or posted (no client is needed).
      await expect(
        resumeExport(
          undefined as never,
          "01928c4e-1234-7000-8000-0000000000ab",
          draft,
          started,
          undefined as never,
          undefined as never,
          () => undefined,
        ),
      ).rejects.toBeInstanceOf(DraftMismatch);
    }
  });

  it("gives the curl command for one part and for several", () => {
    expect(curlCommand("https://app/x/t", 1)).toBe("curl -L -C - -o export.zip 'https://app/x/t'");
    expect(curlCommand("https://app/x/t", 3)).toBe(
      "curl -L --remote-name-all $(curl -fsS 'https://app/x/t?format=txt')",
    );
    // An unknown number of parts (before the export is ready): the URL list works for any.
    expect(curlCommand("https://app/x/t")).toBe(curlCommand("https://app/x/t", 3));
  });

  it("sends a protected link's code in a header on every request", () => {
    const code = "ABCDE-FGHJK-MNPQR-STVWX";
    expect(curlCommand("https://app/x/t", 1, code)).toBe(
      `curl -H 'X-Ygg-Link-Code: ${code}' -L -C - -o export.zip 'https://app/x/t'`,
    );
    expect(curlCommand("https://app/x/t", 2, code)).toBe(
      `curl -H 'X-Ygg-Link-Code: ${code}' -L --remote-name-all $(curl -fsS -H 'X-Ygg-Link-Code: ${code}' 'https://app/x/t?format=txt')`,
    );
  });

  it("makes link codes of 100 random bits in Crockford's base32", () => {
    const codes = new Set(Array.from({ length: 200 }, () => newLinkCode()));
    expect(codes.size).toBe(200);
    for (const code of codes)
      expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){3}[0-9A-HJKMNP-TV-Z]{5}$/);
    const seen = new Set([...codes].join("").replace(/-/g, ""));
    expect(seen.size).toBe(32);
  });

  it("seals the token and the code together, and reads older copies", () => {
    const token = `ygx_${"A".repeat(43)}`;
    expect(parseSealedLink(sealedLinkText(token, null))).toEqual({ token, code: null });
    expect(parseSealedLink(sealedLinkText(token, "ABCDE-FGHJK-MNPQR-STVWX"))).toEqual({
      token,
      code: "ABCDE-FGHJK-MNPQR-STVWX",
    });
  });
});

describe("who runs a worker (R1-L1)", () => {
  // The SDK's files, from the web app's directory (where the tests run).
  const sdk = (name: string) =>
    new Uint8Array(
      readFileSync(`../../sdk/python-processor/src/yggdrasil_processor/export/${name}`),
    );
  const hex = async (bytes: Uint8Array<ArrayBuffer>) =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
  const keys = { x25519: "x", ed25519: "e" };

  it("knows the descriptor the hosting server's worker ships with, and only that one", async () => {
    const bundled = sdk("export-worker-bundled.json");
    expect(BUNDLED_DESCRIPTORS.has(await hex(bundled))).toBe(true);
    expect(BUNDLED_DESCRIPTORS.has(await hex(sdk("export-worker.json")))).toBe(false);
    // The bundled dialog registers only a known descriptor: the signed hash then says whose it is.
    const known = await bundledRegistration({
      descriptorBytes: base64(bundled),
      publicKeys: keys,
    } as never);
    expect(known).toHaveProperty("descriptor");
    const institution = await bundledRegistration({
      descriptorBytes: base64(sdk("export-worker.json")),
      publicKeys: keys,
    } as never);
    expect(institution).toEqual({ code: "not-bundled" });
  });

  it("shows the operator's worker as such whatever the server labels it", async () => {
    const bytes = sdk("export-worker-bundled.json");
    const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const served = {
      access: "per-job",
      descriptorBytes: base64(bytes),
      descriptorDocument: JSON.parse(new TextDecoder().decode(bytes)),
      deployment: "external",
    } as unknown as ExportWorker;
    const record = { entryId: "export", access: "per-job", descriptorSha256: sha };
    const check = await checkWorker(served, record);
    expect(check).toMatchObject({ status: "verified", bundled: true });
    // Relabelled `external` by the server: still the operator's.
    expect(operatorRuns(served, check)).toBe(true);
    // An institution's descriptor: the label alone may only make it the operator's.
    const other = sdk("export-worker.json");
    const institution = {
      ...served,
      descriptorBytes: base64(other),
      descriptorDocument: JSON.parse(new TextDecoder().decode(other)),
    } as unknown as ExportWorker;
    const theirs = await checkWorker(institution, {
      ...record,
      descriptorSha256: new Uint8Array(await crypto.subtle.digest("SHA-256", other)),
    });
    expect(operatorRuns(institution, theirs)).toBe(false);
    expect(operatorRuns({ ...institution, deployment: "bundled" }, theirs)).toBe(true);
  });
});

describe("the hosting server's worker in an open project", () => {
  const worker = (id: string, over: Partial<ExportWorker> = {}) =>
    ({
      id,
      deployment: "bundled",
      status: "active",
      stale: false,
      descriptorBytes: "new",
      ...over,
    }) as ExportWorker;
  const plan = (
    workers: ExportWorker[],
    exports: { worker: string; status: ExportStatus }[] = [],
  ) => ownWorkerPlan({ descriptorBytes: "new" }, workers, exports);

  it("registers itself, once", () => {
    expect(plan([])).toEqual({ register: true, revoke: [] });
    expect(plan([worker("a", { deployment: "external" })])).toEqual({ register: true, revoke: [] });
    expect(plan([worker("a")])).toEqual({ register: false, revoke: [] });
  });

  it("registers again after an upgrade or new keys, and ends what it replaces", () => {
    for (const over of [{ descriptorBytes: "old" }, { stale: true }]) {
      expect(plan([worker("a", over)])).toEqual({ register: true, revoke: ["a"] });
      expect(plan([worker("a", over), worker("b")])).toEqual({ register: false, revoke: ["a"] });
    }
  });

  it("leaves a registration whose release is under way", () => {
    const old = worker("a", { descriptorBytes: "old" });
    for (const status of ["draft", "queued", "uploading"] as const) {
      expect(plan([old, worker("b")], [{ worker: "a", status }]).revoke).toEqual([]);
    }
    expect(plan([old, worker("b")], [{ worker: "a", status: "ready" }]).revoke).toEqual(["a"]);
  });

  it("registers again where someone revoked it before", () => {
    const revoked = worker("a", { status: "revoked" });
    expect(plan([revoked])).toEqual({ register: true, revoke: [] });
    const old = worker("b", { descriptorBytes: "old" });
    expect(plan([revoked, old])).toEqual({ register: true, revoke: ["b"] });
  });

  it("makes new releases with its latest registration, never an institution's worker", () => {
    const outside = worker("x", { deployment: "external" });
    const workers = [worker("a", { descriptorBytes: "old" }), outside, worker("b")];
    expect(usableWorkers(workers, "server").map((w) => w.id)).toEqual(["b"]);
    expect(usableWorkers([outside, worker("c", { stale: true })], "server")).toEqual([]);
    // End-to-end encrypted projects choose.
    expect(usableWorkers(workers, "e2e").map((w) => w.id)).toEqual(["x", "b"]);
  });
});

describe("drafts being created", () => {
  it("tells a draft another tab is filling from an interrupted one", async () => {
    const { draftInProgress, DRAFT_ACTIVE_MS } = await import("./api.ts");
    const now = Date.parse("2026-10-14T12:00:00Z");
    const at = (ms: number) => new Date(now - ms).toISOString();
    expect(draftInProgress({ status: "draft", updated: at(10_000) }, now)).toBe(true);
    expect(draftInProgress({ status: "draft", updated: at(DRAFT_ACTIVE_MS + 1) }, now)).toBe(false);
    expect(draftInProgress({ status: "queued", updated: at(10_000) }, now)).toBe(false);
  });
});

describe("final values", () => {
  const at = (id: string, extra: Partial<Annotation>, target = "s1"): Annotation =>
    ({
      id,
      task: "grade@1",
      target: { kind: "series", id: target },
      frame: null,
      consensus: null,
      correction: false,
      modified: "2026-10-25T10:00:00Z",
      ...extra,
    }) as unknown as Annotation;

  it("keep a consensus, else the latest correction, else the readings", () => {
    const rows = [
      at("r1", {}),
      at("r2", {}),
      at("c1", { correction: true, modified: "2026-10-25T11:00:00Z" }),
      at("c2", { correction: true, modified: "2026-10-25T12:00:00Z" }),
      at("r3", {}, "s2"),
      at("k3", { consensus: "majority-vote" }, "s2"),
      at("c3", { correction: true }, "s2"),
      at("r4", {}, "s3"),
    ];
    expect(applyConsensus(rows).map((row) => row.id)).toEqual(["c2", "k3", "r4"]);
  });
});
