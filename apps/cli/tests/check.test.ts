import { createHash } from "node:crypto";
import { encryptAsset, ready, uuidv7 } from "@yggdrasil/crypto";
import type { Task } from "@yggdrasil/specs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Answer, Held } from "../src/answers.ts";
import {
  checkAnswers,
  checkFiles,
  type FileRecord,
  ListError,
  plaintextDigest,
  readFileList,
} from "../src/check.ts";
import { type Project, ProjectIndex } from "../src/project.ts";

beforeAll(ready);
afterEach(() => vi.unstubAllGlobals());

const KEY = new Uint8Array(32).fill(7);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytes = (length: number, seed: number) =>
  Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);

async function sealed(id: string, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  const params = {
    key: KEY,
    assetId: id,
    epoch: 1,
    keyMode: "derived",
    plaintextLength: plaintext.length,
  } as const;
  for await (const part of encryptAsset(params, [plaintext])) parts.push(part);
  return new Uint8Array(Buffer.concat(parts));
}

/** `whole` in pieces of `size` bytes, as a download arrives. */
async function* pieces(whole: Uint8Array, size: number) {
  for (let at = 0; at < whole.length; at += size) yield whole.subarray(at, at + size);
}

describe("reading a stored file back", () => {
  it.each([0, 1, 65_536, 200_001])("hashes %i bytes, however they arrive", async (length) => {
    const id = uuidv7();
    const plaintext = bytes(length, 3);
    const container = await sealed(id, plaintext);
    for (const size of [17, 65_000, 1_000_000]) {
      expect(await plaintextDigest(() => KEY, id, pieces(container, size))).toBe(sha(plaintext));
    }
  });

  it("refuses a file cut short, changed, or another's", async () => {
    const id = uuidv7();
    const container = await sealed(id, bytes(100_000, 1));
    const digest = (of: Uint8Array, name = id) =>
      plaintextDigest(() => KEY, name, pieces(of, 9000));
    await expect(digest(container.subarray(0, 70_000))).rejects.toThrow(/length/);
    await expect(digest(container, uuidv7())).rejects.toThrow();
    const changed = container.slice();
    changed[90_000] = (changed[90_000] ?? 0) ^ 1;
    await expect(digest(changed)).rejects.toThrow();
  });
});

describe("the list of files", () => {
  it("is read line by line, and its first bad line is named", async () => {
    const a = "A".repeat(64);
    expect(await readFileList([`{"patient":"P-1","sha256":"${a}","file":"x.stl"}`, ""])).toEqual([
      { patient: "P-1", sha256: "a".repeat(64), file: "x.stl" },
    ]);
    await expect(readFileList(["", "{"])).rejects.toThrow(new ListError("line 2 is not JSON"));
    await expect(readFileList([`{"sha256":"${a}"}`])).rejects.toThrow(/line 1: no patient/);
    await expect(readFileList(['{"patient":"P","sha256":"12"}'])).rejects.toThrow(
      /line 1.*SHA-256/,
    );
  });
});

/** Two patients of one study: P-1 with two scans, P-2 with one. */
async function stored() {
  const index = new ProjectIndex();
  const files = new Map<string, { id: string; plaintext: Uint8Array; container: Uint8Array }>();
  const series: [string, string, string][] = [
    ["up", "p1", "upper"],
    ["lo", "p1", "lower"],
    ["other", "p2", "upper"],
  ];
  for (const [p, pseudonym] of [
    ["p1", "P-1"],
    ["p2", "P-2"],
  ] as const) {
    index.patients.set(p, { id: p, meta: { kind: "patient", pseudonym } } as never);
    index.studies.set(`s-${p}`, { id: `s-${p}`, patientId: p } as never);
  }
  for (const [n, [id, patient, description]] of series.entries()) {
    index.series.set(id, {
      id,
      studyId: `s-${patient}`,
      assetCount: 1,
      meta: { kind: "series", description },
    } as never);
    const asset = uuidv7();
    const plaintext = bytes(70_000, n);
    files.set(id, { id: asset, plaintext, container: await sealed(asset, plaintext) });
  }
  const fetched: string[] = [];
  let dropped = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    const file = [...files.values()].find(({ id }) => url.endsWith(id));
    return new Response(file?.container.slice());
  });
  const project = {
    id: "project",
    assetKey: () => KEY,
    storedAssets: async (seriesId: string) => [
      { id: files.get(seriesId)?.id ?? "", meta: { kind: "asset", format: "stl" } },
    ],
    session: {
      api: {
        POST: async (_: string, { body }: { body: { ids: string[] } }) => {
          // The connection drops once: a check of hours goes on.
          if (dropped++ === 0) throw new TypeError("connection lost");
          return {
            response: new Response(),
            data: { downloads: body.ids.map((id) => ({ id, url: `https://storage/${id}` })) },
          };
        },
      },
    },
  } as unknown as Project;
  const line = (id: string, patient: string, series: string): FileRecord => ({
    patient,
    series,
    file: `${series}.stl`,
    sha256: sha(files.get(id)?.plaintext ?? new Uint8Array()),
  });
  return { index, files, project, fetched, line };
}

describe("checking the stored files", () => {
  it("finds every file as listed, and reads only the listed patients'", async () => {
    const { index, project, fetched, line } = await stored();
    const list = [line("up", "P-1", "upper"), line("lo", "P-1", "lower")];
    expect(await checkFiles(project, index, list)).toEqual({ same: 2, problems: [], unlisted: 1 });
    expect(fetched).toHaveLength(2);
  });

  it("says what differs: swapped, missing and extra files, and unknown patients", async () => {
    const { index, project, line } = await stored();
    const { problems, same } = await checkFiles(project, index, [
      line("up", "P-1", "lower"),
      line("lo", "P-1", "lower"),
      line("other", "P-9", "upper"),
    ]);
    expect(same).toBe(1);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toBe("P-9: not in the project");
    expect(problems[1]).toBe("P-1: lower.stl is not stored as listed");
    expect(problems[2]).toMatch(/^P-1: upper is stored but not as listed/);
  });

  it("reports a file the storage changed, and goes on", async () => {
    const { index, files, project, line } = await stored();
    const container = files.get("up")?.container;
    if (container) container[500] = (container[500] ?? 0) ^ 1;
    const { same, problems } = await checkFiles(project, index, [
      line("up", "P-1", "upper"),
      line("lo", "P-1", "lower"),
    ]);
    expect(same).toBe(1);
    expect(problems[0]).toMatch(/^P-1 \/ upper: a stored file cannot be read back/);
  });

  it("compares files an import attached when the list has them, and wants none it has not", async () => {
    const { index, files, project, line } = await stored();
    const record = { id: uuidv7(), name: "record.json" };
    const plaintext = bytes(900, 9);
    files.set("record", {
      id: record.id,
      plaintext,
      container: await sealed(record.id, plaintext),
    });
    const attached = new Map([["up", [record]]]);
    const list = [line("up", "P-1", "upper"), line("lo", "P-1", "lower")];
    expect(await checkFiles(project, index, list, { attached })).toMatchObject({
      same: 2,
      problems: [],
    });
    const listed = { patient: "P-1", file: "record.json", sha256: sha(plaintext) };
    expect(await checkFiles(project, index, [...list, listed], { attached })).toMatchObject({
      same: 3,
      problems: [],
    });
    const other = { ...listed, sha256: "0".repeat(64) };
    expect((await checkFiles(project, index, [...list, other], { attached })).problems).toEqual([
      "P-1: record.json is not stored as listed",
    ]);
  });

  it("writes what it read, and does not read it again", async () => {
    const { index, project, fetched, line } = await stored();
    const written: FileRecord[] = [];
    await checkFiles(project, index, undefined, { onRead: (record) => void written.push(record) });
    expect(written.map(({ patient, series }) => `${patient} ${series}`).sort()).toEqual([
      "P-1 lower",
      "P-1 upper",
      "P-2 upper",
    ]);
    fetched.length = 0;
    const list = [line("up", "P-1", "upper"), line("lo", "P-1", "lower")];
    const checked = await checkFiles(project, index, list, { before: written });
    expect(checked).toMatchObject({ same: 2, problems: [] });
    expect(fetched).toEqual([]);
  });
});

describe("checking the imported answers", () => {
  const answer = (line: number, content: string): Answer => ({
    line,
    task: { id: "report", type: "ygg.value.text@1" } as Task,
    target: { kind: "study", id: `s${line}` },
    dataset: "D",
    payload: "{}",
    content,
    origin: "o",
  });
  const held = (content: string | undefined, extra: Partial<Held> = {}): Held => ({
    id: "a",
    content,
    origin: "o",
    signed: true,
    ...extra,
  });

  it("compares both ways, and wants the importer's signature", () => {
    const answers = [1, 2, 3, 4].map((line) => answer(line, `c${line}`));
    const { same, problems } = checkAnswers(
      answers,
      new Map([
        ["report|s1|D", [held("c1")]],
        ["report|s2|D", [held("changed")]],
        ["report|s4|D", [held("c4", { signed: false })]],
        ["report|s9|D", [held("c1")]],
        ["report|s8|D", [held(undefined)]],
      ]),
    );
    expect(same).toBe(2);
    expect(problems).toEqual([
      "line 3 (report, D): not in the project",
      "line 2 (report, D): another answer or origin is in the project",
      "annotation a (report, D): not in the file",
      "annotation a (report, D): its importer's signature does not verify",
      "annotation a (report, D): not in the file",
      "annotation a (report, D): cannot be opened",
    ]);
  });
});
