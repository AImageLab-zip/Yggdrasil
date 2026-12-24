import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client.ts";
import { ProjectIndex } from "../data/projectIndex.ts";
import { bulkJobs, runBulk } from "./bulk.ts";
import { seriesTaken } from "./descriptor.ts";
import { type JobTarget, MissingAnnotation } from "./inputs.ts";

const base = { createdAt: "", updatedAt: "", revision: 1 };

function index(): ProjectIndex {
  const built = new ProjectIndex();
  const patients: [string, string, string][] = [
    ["p2", "CASE-2", "site-a"],
    ["p1", "CASE-1", "site-a"],
    ["p3", "CASE-3", "site-b"],
    ["p4", "CASE-4", "site-a"],
  ];
  for (const [id, pseudonym, siteId] of patients) {
    built.patients.set(id, {
      ...base,
      id,
      siteId,
      completion: {},
      meta: { kind: "patient", pseudonym },
    });
    built.studies.set(`${id}-t`, {
      ...base,
      id: `${id}-t`,
      siteId,
      patientId: id,
      ordinal: 0,
      meta: { kind: "study" },
    });
  }
  const series: [string, string, string][] = [
    ["s1a", "p1-t", "ygg.volume@1"],
    ["s1b", "p1-t", "ygg.volume@1"],
    ["s2", "p2-t", "ygg.volume@1"],
    ["s3", "p3-t", "ygg.volume@1"],
    // CASE-4 holds only a picture: a volume processor has nothing to run on there.
    ["s4", "p4-t", "ygg.image2d@1"],
  ];
  for (const [id, studyId, plugin] of series) {
    const study = built.studies.get(studyId);
    built.series.set(id, {
      ...base,
      id,
      siteId: study?.siteId ?? "",
      studyId,
      modality: "ct",
      plugin,
      assetCount: 1,
      totalBytes: 1,
      deidReceipt: {} as never,
      meta: { kind: "series" },
    });
  }
  return built;
}

const level = (value: "patient" | "study" | "series") => ({
  inputs: { level: value, modalities: ["ygg.volume@1"] as [string, ...string[]] },
});

/** A step whose results no task ties to a modality entry. */
const any = seriesTaken(level("series"), undefined, undefined);

describe("bulkJobs", () => {
  it("lists each patient with a series of the processor's modalities once, by site", () => {
    expect(bulkJobs(index(), level("patient"), any)).toEqual([
      [
        { kind: "patient", id: "p1" },
        { kind: "patient", id: "p2" },
      ],
      [{ kind: "patient", id: "p3" }],
    ]);
  });

  it("lists series at the series level and splits jobs at the size given", () => {
    expect(bulkJobs(index(), level("series"), any, 2)).toEqual([
      [
        { kind: "series", id: "s1a" },
        { kind: "series", id: "s1b" },
      ],
      [{ kind: "series", id: "s2" }],
      [{ kind: "series", id: "s3" }],
    ]);
    expect(bulkJobs(index(), level("study"), any).flat()).toHaveLength(3);
  });

  it("keeps to the modality entry of the task the step writes", () => {
    const built = index();
    for (const id of ["s1b", "s2"]) {
      const series = built.series.get(id);
      if (series) built.series.set(id, { ...series, modality: "mri" });
    }
    const step = { outputs: [{ output: "mask", task: "teeth" }] } as never;
    const manifest = { tasks: [{ id: "teeth", modality: "ct" }] } as never;
    const ids = (value: "patient" | "study" | "series") =>
      bulkJobs(built, level(value), seriesTaken(level(value), step, manifest))
        .flat()
        .map((target) => target.id);
    expect(ids("series")).toEqual(["s1a", "s3"]);
    expect(ids("study")).toEqual(["p1-t", "p3-t"]);
    expect(ids("patient")).toEqual(["p1", "p3"]);
  });
});

describe("runBulk", () => {
  const items = (...ids: string[]): JobTarget[] => ids.map((id) => ({ kind: "series", id }));
  const problem = (status: number, slug: string, pointers: string[] = []) =>
    new ApiError(new Response(null, { status }), {
      type: `urn:ygg:problem:${slug}`,
      title: slug,
      status,
      errors: pointers.map((pointer) => ({ pointer, detail: slug, code: slug })),
    });
  /** Runs `jobs` against `refuse`; the created jobs' items, and the report. */
  async function run(
    jobs: JobTarget[][],
    refuse: (targets: readonly JobTarget[]) => unknown,
    stopAfter = Number.POSITIVE_INFINITY,
  ) {
    const created: string[][] = [];
    const report = await runBulk(
      jobs,
      async (targets) => {
        const error = refuse(targets);
        if (error) throw error;
        created.push(targets.map((t) => t.id));
      },
      { onJob: () => {}, stopped: () => created.length >= stopAfter },
    );
    return { created, report };
  }

  it("leaves out the items without a required annotation, and goes on", async () => {
    const without = new Set(["b", "d", "e"]);
    const { created, report } = await run(
      [items("a", "b", "c"), items("d", "e"), items("f")],
      (targets) => {
        const lacking = targets.filter((t) => without.has(t.id));
        return lacking.length > 0
          ? new MissingAnnotation("ygg.geometry.box@1", "boxes", ["submitted"], lacking)
          : undefined;
      },
    );
    expect(created).toEqual([["a", "c"], ["f"]]);
    expect(report.queued).toBe(2);
    expect(report.skipped.map((s) => s.count)).toEqual([1, 2]);
    expect(report.failed).toBeUndefined();
  });

  it("leaves out the items the server names", async () => {
    const { created, report } = await run([items("a", "gone", "c")], (targets) => {
      const at = targets.findIndex((t) => t.id === "gone");
      return at >= 0 ? problem(422, "unknown-target", [`/body/targets/${at}`]) : undefined;
    });
    expect(created).toEqual([["a", "c"]]);
    expect(report.skipped).toMatchObject([{ count: 1, reason: { slug: "unknown-target" } }]);
  });

  it("finds the one item a refusal does not name", async () => {
    const { created, report } = await run([items("a", "b", "bad", "d"), items("e")], (targets) =>
      targets.some((t) => t.id === "bad") ? problem(422, "grants-missing", ["/body/grants"]) : null,
    );
    expect(created).toEqual([["a", "b"], ["d"], ["e"]]);
    expect(report.skipped).toMatchObject([{ count: 1, reason: { slug: "grants-missing" } }]);
  });

  it("stops at a failure that is no item's, and when asked", async () => {
    const offline = await run([items("a"), items("b"), items("c")], (targets) =>
      targets[0]?.id === "b" ? problem(403, "forbidden") : undefined,
    );
    expect(offline.created).toEqual([["a"]]);
    expect(offline.report).toMatchObject({ queued: 1, failed: { at: 2 } });

    const stopped = await run([items("a"), items("b")], () => undefined, 1);
    expect(stopped.report).toEqual({ queued: 1, skipped: [] });
  });
});
