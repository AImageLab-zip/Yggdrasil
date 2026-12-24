/**
 * Moving a dataset in with the command line, checked and undone, in a server-encrypted project:
 * `ygg upload --record` writes what it stored, `ygg check` reads every file back and finds it as
 * listed (or says what is not), the imported answers are compared with their file, and `ygg
 * annotate --remove` deletes one dataset's annotations, once its name is typed.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ctSeries, newUid } from "../../../scripts/seed/synthetic.ts";
import { FreshProject } from "./fresh.ts";
import { signInWithDevice } from "./helpers.ts";
import { loginYgg, Ygg } from "./ygg.ts";

const MANIFEST = JSON.stringify({
  manifestVersion: 1,
  modalities: [
    {
      id: "ct",
      plugin: "ygg.volume@1",
      name: "CT",
      formats: ["dicom"],
      deid: { profile: "ps3.15-basic", options: ["clean-descriptors"] },
      layout: "mpr",
    },
  ],
  structure: { timepoints: [{ id: "baseline", name: "Baseline" }] },
  tasks: [
    { id: "report", name: "Report", type: "ygg.value.text@1", level: "patient", config: {} },
    {
      id: "grade",
      name: "Grade",
      type: "ygg.classification.single@1",
      level: "series",
      modality: "ct",
      config: {
        options: [
          { id: "low", name: "Low" },
          { id: "high", name: "High" },
        ],
      },
    },
    {
      id: "record",
      name: "Record",
      type: "ygg.attachment.file@1",
      level: "series",
      modality: "ct",
      config: {},
    },
  ],
});

test("ygg check reads everything back, and an import is removed by its name", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const { project } = await FreshProject.createActive("cli-check", MANIFEST, ["Modena"], {
    open: true,
  });
  const configDir = testInfo.outputPath("config");
  const folder = testInfo.outputPath("dataset");
  mkdirSync(folder, { recursive: true });
  const ct = ctSeries("Rossi^Maria", {
    slices: 6,
    size: 32,
    description: "CHEST CT",
    patientId: "MRN-9",
    studyUid: newUid(),
    studyDate: "20240301",
  });
  for (const [i, bytes] of ct.files.entries()) writeFileSync(join(folder, `${i}.dcm`), bytes);
  const mapping = testInfo.outputPath("mapping.csv");
  writeFileSync(mapping, "real_id,pseudonym\r\nMRN-9,V3-0009\r\n");
  await signInWithDevice(page, project.admin.email, project.admin.device);
  await loginYgg(project.admin.email, configDir);
  const run = async (...args: string[]) => {
    const ygg = new Ygg([...args, "--project", project.id], configDir);
    return { code: await ygg.code(), text: ygg.text };
  };

  // The upload writes a line for each file it stored: the hash of the de-identified bytes.
  const list = testInfo.outputPath("stored.jsonl");
  const uploaded = await run("upload", folder, "--mapping", mapping, "--record", list);
  expect(uploaded.code).toBe(0);
  const lines = readFileSync(list, "utf8").trim().split("\n");
  expect(lines).toHaveLength(6);
  expect(JSON.parse(lines[0] ?? "")).toMatchObject({
    patient: "V3-0009",
    sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(lines.join()).not.toContain("MRN-9");

  // A record attached to the series, and two datasets' answers.
  const extra = testInfo.outputPath("extra");
  mkdirSync(extra, { recursive: true });
  writeFileSync(join(extra, "V3-0009.json"), '{"rows":[1,2,3]}');
  const plan = testInfo.outputPath("plan.json");
  writeFileSync(
    plan,
    JSON.stringify({
      dataset: "Yggdrasil 3",
      outputs: [
        {
          task: "record",
          files: "{patient}.json",
          authorship: { system: "Yggdrasil 3", authorKind: "import-script" },
        },
      ],
    }),
  );
  const attached = await run("annotate", extra, "--plan", plan);
  expect(attached.text).toContain("Imported 1 file of Yggdrasil 3.");
  const answers = testInfo.outputPath("answers.jsonl");
  const origin = { system: "Yggdrasil 3", authorKind: "person", author: "Elena Vergine" };
  const answer = (dataset: string, choice: string) => [
    { task: "report", patient: "V3-0009", dataset, body: { text: `Read by ${dataset}` }, origin },
    { task: "grade", patient: "V3-0009", dataset, body: { choice }, origin },
  ];
  const write = (...rows: object[]) =>
    writeFileSync(answers, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  write(...answer("Yggdrasil 3: EV", "low"), ...answer("Yggdrasil 3: FR", "high"));
  expect((await run("annotate", "--answers", answers)).text).toContain("Imported 4 annotations.");
  const [record] = await project.annotationsOf({ task: "record" });
  expect(record?.payload).toMatchObject({ origin: { authorKind: "import-script" } });

  // Every file as listed; what was read back is kept, and not read twice.
  const back = testInfo.outputPath("back.jsonl");
  const checked = await run("check", "--files", list, "--record", back, "--verbose");
  expect(checked.text).toContain("6 files as listed, no problem.");
  expect(checked.code).toBe(0);
  expect(readFileSync(back, "utf8").trim().split("\n")).toHaveLength(7);
  const twice = await run("check", "--files", list, "--record", back, "--verbose");
  expect(twice.text).toContain("6 files as listed, no problem.");
  expect(twice.text).not.toContain("read back");

  // One hash changed in the list, one file not in it: both are told, and nothing passes.
  const [first = "", second = "", ...rest] = lines;
  const wrong = JSON.stringify({ ...JSON.parse(first), sha256: "0".repeat(64) });
  writeFileSync(list, [wrong, second, ...rest].join("\n"));
  const bad = await run("check", "--files", list);
  expect(bad.code).toBe(1);
  expect(bad.text).toContain("is not stored as listed");
  expect(bad.text).toContain("5 files as listed, 2 problems.");

  // The answers, both ways.
  const same = await run("check", "--answers", answers);
  expect(same.text).toContain("4 annotations as listed, no problem.");
  write(...answer("Yggdrasil 3: EV", "high"), ...answer("Yggdrasil 3: FR", "high").slice(0, 1));
  const differ = await run("check", "--answers", answers);
  expect(differ.code).toBe(1);
  expect(differ.text).toMatch(/line 2 \(grade, Yggdrasil 3: EV\): another answer or origin/);
  expect(differ.text).toMatch(/annotation \S+ \(grade, Yggdrasil 3: FR\): not in the file/);

  // Removing one dataset's: counted, refused under another name, then done.
  const remove = ["annotate", "--remove", "Yggdrasil 3: EV"];
  const dry = await run(...remove, "--dry-run");
  expect(dry.text).toContain("2 annotations of Yggdrasil 3: EV, by task:");
  expect(dry.text).toContain("Dry run: nothing was removed.");
  const asked = async (name: string) => {
    const ygg = new Ygg([...remove, "--project", project.id], configDir);
    await ygg.waitFor(/type the dataset's name: /);
    ygg.write(name);
    return { code: await ygg.code(), text: ygg.text };
  };
  expect((await asked("yes")).text).toContain("Not the same name: nothing was removed.");
  expect(await project.annotationsOf({ task: "grade" })).toHaveLength(2);
  const removed = await asked("Yggdrasil 3: EV");
  expect(removed.text).toContain("Removed 2 annotations of Yggdrasil 3: EV.");
  expect(removed.code).toBe(0);
  expect((await project.annotationsOf({ task: "grade" })).map(({ row }) => row.dataset)).toEqual([
    "Yggdrasil 3: FR",
  ]);
  expect((await run(...remove, "--yes")).text).toContain("holds no annotations of");
});
