/**
 * `ygg`: the Yggdrasil command line for bulk uploads (Phase 2 item 3). It de-identifies and
 * encrypts on this machine with the same code as the browser (`@yggdrasil/ingest`,
 * `@yggdrasil/deid`, `@yggdrasil/crypto`); the server receives what a browser upload sends. It is
 * compiled to a standalone binary with Deno (`deno task compile`), and runs with Node too.
 */
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Identity, ready } from "@yggdrasil/crypto";
import type { Manifest } from "@yggdrasil/specs";
import {
  type Mapping,
  MappingError,
  parseMapping,
  serializeMapping,
} from "@yggdrasil/upload/mapping";
import { seriesName } from "@yggdrasil/upload/naming";
import { withRetry } from "@yggdrasil/upload/retry";
import {
  type Candidate,
  filesUnder,
  ImportPlanError,
  type ImportTargets,
  loadPlan,
  type Matched,
  match,
} from "./annotate.ts";
import {
  compareAnswers,
  countLines,
  heldAnswers,
  linesOf,
  readAnswers,
  sendAnswers,
} from "./answers.ts";
import { ApiError, type Schemas, Session, serverOrigin, unwrap, VERSION } from "./api.ts";
import { toBase64 } from "./bytes.ts";
import {
  appendRecord,
  attachedFiles,
  checkAnswers,
  checkFiles,
  type FileRecord,
  ListError,
  readFileList,
} from "./check.ts";
import {
  type Account,
  findAccount,
  readOptional,
  removeAccount,
  saveAccount,
  writePrivate,
} from "./config.ts";
import { listFiles } from "./files.ts";
import { fileCount, ImportState, runImport } from "./importRun.ts";
import { BUILT_IN, IngestHost } from "./ingest.ts";
import {
  approveThisDevice,
  checkSecondStep,
  KeysError,
  passSecondStep,
  signIn,
  unlockWithDevice,
  unlockWithPassword,
} from "./keys.ts";
import { Terminal } from "./output.ts";
import { buildPlan, mergeMapping, type PlanPatient } from "./plan.ts";
import { type FolderEntry, Project, ProjectError } from "./project.ts";
import { runUpload, UploadRun } from "./run.ts";
import { UploadState } from "./state.ts";

const USAGE = `ygg ${VERSION}: bulk uploads to Yggdrasil, de-identified and encrypted on this machine.

Usage:
  ygg login [--server <url>] [--email <address>]
  ygg logout [--forget]
  ygg whoami
  ygg projects
  ygg upload <folder> --project <slug> --mapping <file.csv> [options]
  ygg annotate <folder> --project <slug> --plan <plan.json> [--dry-run] [--restart]
  ygg annotate --answers <answers.jsonl> --project <slug> [--dry-run]
  ygg annotate --remove <dataset> --project <slug> [--dry-run] [--yes]
  ygg check --files <list.jsonl> --project <slug> [--record <file>]
  ygg check --answers <answers.jsonl> --project <slug>

Upload options:
  --site <name>        the site to upload to (needed when you may upload to several)
  --folder <name>      the folder new patients go into, made if missing (admins); patients
                       already in the project keep theirs. Every member sees its name
  --mapping <file>     the mapping file: real patient IDs and their pseudonyms (real_id,pseudonym)
  --assign <prefix>    give patients the mapping file lacks new pseudonyms (<prefix>0001, …)
                       and add them to the mapping file before uploading
  --skip-flagged       leave out series whose pixels may hold identifying text (they are
                       uploaded by default, their risk flags recorded)
  --dry-run            scan and plan only; nothing is sent
  --restart            forget what earlier uploads of this folder stored and start over
                       (DICOM instances the project holds are still not sent again)
  --batch <n>          assets sealed and sent per batch (default 32)
  --name-series        keep each file's name (without its extension) as its series' description,
                       encrypted like the rest (DICOM series keep their own)
  --annotations <plan> once the files are stored, import the dataset's masks the plan names
                       from the same folder, as \`ygg annotate\` does ({source} in its patterns is
                       the name of the file each series came from)

  --record <file>      add a line to this file for each file stored: its patient, its series and
                       the SHA-256 of what was stored, for \`ygg check --files\`

Annotate (a dataset's own annotations, its ground truth; needs annotations.import, admins):
  --plan <file>        the import plan (JSON, as the SDK importer's): "dataset", and "outputs"
                       each with "task", "file" (a pattern under the folder: {patient},
                       {study}, {series}, {seriesId}, {frame}, * and ?) and "labels" (file
                       value -> label); for an attachment task, "files" (the same pattern: each
                       series' files attached as they are, in one annotation) and "mediaType";
                       "authorship" says who made them, when and in which system
  --answers <file>     ready answers instead of a plan, one JSON object a line: "task",
                       "patient" (and "study", "timepoint", "series", "sequence" where there are
                       several), "dataset", "body", "selector" for shapes, and "origin"
                       (specs/annotation/imported-answer-v1.md). Every line is checked before
                       anything is sent; running it again sends only what is missing
  --remove <dataset>   delete every annotation that dataset's imports brought in, after asking
                       (--yes does not ask); what readers made from them stays theirs, and
                       processors' annotations it had superseded come back
  --dry-run            match and check every mask; nothing is sent (or removed: counts only)
  --restart            forget what earlier runs of this import stored and start over
  --supersede <entry>  once a target's files are imported, supersede that processor entry's
                       annotations on it: kept and exported, but out of sight, so an image shows
                       one set; reversible (--restore-superseded). Counted in --dry-run
  --restore-superseded bring back what --supersede <entry> superseded for this dataset

Check (reads back what the project holds; changes nothing):
  --files <list>       download and decrypt every stored file of the listed patients and compare
                       its SHA-256 with the list: a JSON object a line, "patient" and "sha256"
                       (and "series", "sequence", "file"), as --record writes it
  --answers <file>     open the imported answers and compare them with the file they came from
  --record <file>      write what is read back, a line for each file; a check run again with the
                       same file goes on where it stopped. Without --files, reads every patient

Common options:
  --server <url>       the Yggdrasil web address (default: the last one signed in to)
  --email <address>    the account (default: the last one signed in)
  --verbose            more detail

Run the same upload command again to resume an interrupted upload; after it finished,
it sends only files it has not stored (new ones).`;

class UsageError extends Error {}

const OPTIONS = {
  server: { type: "string" },
  email: { type: "string" },
  project: { type: "string" },
  site: { type: "string" },
  folder: { type: "string" },
  mapping: { type: "string" },
  assign: { type: "string" },
  // Accepted and ignored: flagged series upload by default since 27 Nov 2026 (scripts keep it).
  "include-flagged": { type: "boolean" },
  "skip-flagged": { type: "boolean" },
  "dry-run": { type: "boolean" },
  restart: { type: "boolean" },
  batch: { type: "string" },
  "name-series": { type: "boolean" },
  annotations: { type: "string" },
  supersede: { type: "string" },
  "restore-superseded": { type: "boolean" },
  plan: { type: "string" },
  answers: { type: "string" },
  remove: { type: "string" },
  yes: { type: "boolean" },
  files: { type: "string" },
  record: { type: "string" },
  forget: { type: "boolean" },
  verbose: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

type Values = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
>["values"];

/** A session of the account, the identity unlocked with this machine's device key. */
interface SignedIn {
  readonly account: Account;
  readonly session: Session;
  readonly identity: Identity;
}

async function login(values: Values, out: Terminal): Promise<void> {
  const known = await findAccount(
    values.server ? serverOrigin(values.server) : undefined,
    values.email,
  );
  const server = values.server ? serverOrigin(values.server) : known?.server;
  if (!server) throw new UsageError("Name the server: ygg login --server https://…");
  const email = (values.email ?? known?.email ?? (await out.prompt("Email: ")))
    .trim()
    .toLowerCase();
  const previous = await findAccount(server, email);
  let refresh = "";
  const session = new Session(
    server,
    "",
    (token) => {
      refresh = token;
    },
    previous?.browser,
  );
  session.onSecondStep = () => passSecondStep(session, out);
  const me = await signIn(session, email, out);
  checkSecondStep(session, me, out);
  const base = { server, email, userId: me.id, browser: session.browser };
  if (previous && previous.userId === me.id) {
    try {
      const account = { ...previous, refresh, browser: session.browser };
      await unlockWithDevice(session, account);
      await saveAccount({ ...account, refresh });
      out.info(`Signed in to ${server} as ${email}.`);
      return;
    } catch (error) {
      if (!(error instanceof KeysError && error.code === "no-device")) throw error;
    }
  }
  const keep = async ({ deviceSlot, deviceKey }: { deviceSlot: string; deviceKey: Uint8Array }) =>
    saveAccount({ ...base, deviceSlot, deviceKey: toBase64(deviceKey), refresh });
  const replacing = previous?.userId === me.id ? { replaces: previous.deviceSlot } : {};
  // The data password opens the keys here; keys without one need a trusted device's approval.
  const approved =
    (await unlockWithPassword(session, me.id, out, keep, replacing)) ??
    (await approveThisDevice(session, me.id, out, keep, replacing));
  await saveAccount({
    ...base,
    deviceSlot: approved.deviceSlot,
    deviceKey: toBase64(approved.deviceKey),
    refresh,
  });
  out.info(`Signed in to ${server} as ${email}. This machine can now open your data.`);
}

/** The current account's session and identity; signs in again when it ended. */
async function signedIn(values: Values, out: Terminal): Promise<SignedIn> {
  const found = await findAccount(
    values.server ? serverOrigin(values.server) : undefined,
    values.email,
  );
  if (!found) throw new UsageError("Not signed in: run `ygg login --server <url>` first.");
  let account = found;
  // Every refresh token the server rotates in is kept, so the next run continues the session.
  const session: Session = new Session(
    account.server,
    account.refresh,
    async (refresh) => {
      account = { ...account, refresh, browser: session.browser };
      await saveAccount(account);
    },
    account.browser,
  );
  session.onSecondStep = () => passSecondStep(session, out);
  const me = await session.api.GET("/v1/me");
  if (me.response.status === 401) {
    out.info(`Your session on ${account.server} ended.`);
    const user = await signIn(session, account.email, out);
    checkSecondStep(session, user);
    if (user.id !== account.userId) {
      throw new KeysError("no-device", "The account changed: run `ygg login` again.");
    }
  } else checkSecondStep(session, unwrap(me));
  const identity = await unlockWithDevice(session, account);
  return { account, session, identity };
}

async function logout(values: Values, out: Terminal): Promise<void> {
  const account = await findAccount(
    values.server ? serverOrigin(values.server) : undefined,
    values.email,
  );
  if (!account) {
    out.info("Not signed in.");
    return;
  }
  if (account.refresh) {
    const session = new Session(account.server, account.refresh);
    await session.api.POST("/v1/auth/logout").catch(() => undefined);
  }
  if (values.forget) {
    await removeAccount(account.server, account.email);
    out.info(
      "Signed out, and this machine is forgotten. It stays under Your devices on the " +
        "web app's Security page until you remove it there.",
    );
  } else {
    await saveAccount({ ...account, refresh: "" });
    out.info("Signed out. This machine is remembered: `ygg login` needs only a code.");
  }
}

async function projects(values: Values, out: Terminal): Promise<void> {
  const { session } = await signedIn(values, out);
  const list = unwrap(await session.api.GET("/v1/projects", { params: { query: { limit: 500 } } }));
  for (const project of list) {
    const role = project.membership?.role ?? "";
    const upload = project.membership?.permissions.includes("data.upload") ? "upload" : "";
    process.stdout.write(
      `${project.slug}\t${project.status}\t${role}\t${upload}\t${project.title}\n`,
    );
  }
}

/** Whether a manifest entry takes DICOM, whose pseudonyms must then be DICOM values. */
function takesDicom(manifest: Manifest): boolean {
  return manifest.modalities.some(
    (entry) =>
      (!entry.formats || entry.formats.includes("dicom")) &&
      (entry.deid?.profile ?? "ps3.15-basic") === "ps3.15-basic" &&
      !!BUILT_IN[entry.plugin]?.formats.includes("dicom"),
  );
}

async function readMapping(path: string): Promise<Mapping> {
  const bytes = await readOptional(path);
  if (!bytes) return new Map();
  try {
    return parseMapping(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof MappingError) {
      throw new UsageError(`The mapping file ${path}, line ${error.line}: ${error.code}.`);
    }
    throw error;
  }
}

function pickSite(
  membership: Schemas["MyMembership"] | null,
  sites: readonly Schemas["SiteOut"][],
  wanted: string | undefined,
): Schemas["SiteOut"] {
  if (membership?.siteId) {
    const own = sites.find((site) => site.id === membership.siteId);
    if (!own) throw new Error("Your site is not listed.");
    if (wanted && wanted !== own.name && wanted !== own.id) {
      throw new UsageError(`You upload to your site only: ${own.name}.`);
    }
    return own;
  }
  if (wanted) {
    const site = sites.find((s) => s.name === wanted || s.id === wanted);
    if (!site)
      throw new UsageError(`No site ${wanted}. Sites: ${sites.map((s) => s.name).join(", ")}.`);
    return site;
  }
  const [only, ...others] = sites;
  if (only && others.length === 0) return only;
  throw new UsageError(`Name the site with --site: ${sites.map((s) => s.name).join(", ")}.`);
}

/**
 * The folder called `wanted`: its ID, or none when it is to be made, which an admin may.
 */
export function pickFolder(
  wanted: string,
  folders: readonly FolderEntry[],
  mayCreate: boolean,
): { readonly name: string; readonly id?: string } {
  const name = wanted.trim();
  if (!name || name.length > 200) {
    throw new UsageError("--folder takes a name of 1 to 200 characters.");
  }
  const found = folders.find((folder) => folder.name === name);
  if (found) return { name, id: found.id };
  if (mayCreate) return { name };
  const names = folders.flatMap((folder) => folder.name ?? []);
  throw new UsageError(
    `No folder ${name}, and only the project's admins make folders. ` +
      (names.length > 0 ? `Folders: ${names.join(", ")}.` : "The project has none."),
  );
}

/** Why a file is left out, by its code (`RejectCode`, or the host's own; the web review says the same). */
const REJECT_REASONS: Readonly<Record<string, string>> = {
  format: "not of a format this project takes",
  "no-entry": "the project's settings take no files of its format",
  unreadable: "not a valid file of its format",
  "not-part10": "named as DICOM, but not a DICOM file",
  "too-large": "larger than 2 GiB, the most de-identification holds",
  "image-size": "an image too large for a browser to show: upload it in smaller parts",
  modality: "a DICOM Modality no modality of this project takes",
  truncated: "a DICOM file cut short (its image data is missing): copy it again",
  duplicate: "the same DICOM instance as another file",
  "nrrd-data": "an NRRD header or data file without its other half in the folder",
  "nrrd-bzip2": "an NRRD in bzip2, which is not read: save it raw or gzip",
  "nifti-pair": "a NIfTI .hdr or .img without its other half in the folder",
  avi: "an AVI video: convert it to MP4 or WebM",
  "slide-format": "a slide in a form not read: convert it to a pyramidal TIFF with JPEG tiles",
  "slide-label": "a slide's label, overview or thumbnail picture, left out on purpose",
  "mesh-format": "not a surface mesh this app reads",
  "signal-format": "a recording in a form not read: convert it to continuous EDF or WFDB format 16",
  "wfdb-data": "a WFDB header or signal file without its other half in the folder",
};

const rejectReason = (code: string) => REJECT_REASONS[code] ?? code;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

async function upload(folder: string | undefined, values: Values, out: Terminal): Promise<number> {
  if (!folder) throw new UsageError("Name the folder to upload: ygg upload <folder> …");
  if (!values.project) throw new UsageError("Name the project: --project <slug>.");
  if (!values.mapping) {
    throw new UsageError(
      "Name the mapping file (real_id,pseudonym): --mapping <file.csv>. With --assign it may " +
        "not exist yet.",
    );
  }
  const batch = values.batch === undefined ? undefined : Number(values.batch);
  if (batch !== undefined && !(Number.isInteger(batch) && batch >= 1 && batch <= 1000)) {
    throw new UsageError("--batch takes a number from 1 to 1000.");
  }
  const root = resolve(folder);
  const mappingPath = resolve(values.mapping);
  const mapping = await readMapping(mappingPath);
  if (mapping.size === 0 && !values.assign) {
    throw new UsageError(`The mapping file ${mappingPath} is missing or empty; or use --assign.`);
  }

  const { account, session, identity } = await signedIn(values, out);
  const project = await Project.open(
    session,
    account.server,
    account.userId,
    identity,
    values.project,
  );
  const manifest = await project.manifest();
  const host = new IngestHost(manifest.modalities);
  if (!host.acceptsFiles) throw new UsageError("This project's modalities take no files.");
  const site = pickSite(project.summary.membership, await project.sites(), values.site);
  const target =
    values.folder === undefined
      ? undefined
      : pickFolder(
          values.folder,
          await project.folders(),
          project.summary.membership?.permissions.includes("manifest.edit") === true,
        );

  out.info(`Reading ${root} …`);
  const files = await listFiles(root);
  let shown = 0;
  const scan = await host.scan(files, (done, total) => {
    if (done === total || done - shown >= 500) {
      shown = done;
      out.debug(`scanned ${done} of ${total} files`);
    }
  });
  if (scan.unrecognized.length > 0) {
    out.info(
      `${plural(scan.unrecognized.length, "file")} of no format this project takes, left out.`,
    );
    for (const { path } of scan.unrecognized) out.debug(`  not taken: ${path}`);
  }
  if (scan.rejected.length > 0) {
    out.info(`${plural(scan.rejected.length, "file")} left out:`);
    for (const { file, code, detail } of scan.rejected) {
      out.info(`  ${file.path}: ${rejectReason(code)}${detail ? ` (${detail})` : ""}`);
    }
    if (scan.rejected.some(({ detail }) => detail?.startsWith("unexpected "))) {
      out.info("Files marked unexpected failed for a reason that is not the file's: report them.");
    }
  }

  const index = await project.index();
  if (index.unreadable > 0) {
    out.info(`${plural(index.unreadable, "stored item")} could not be opened.`);
  }
  const timepoints = (manifest.structure?.timepoints ?? []).map(({ id }) => id);
  const plan = buildPlan(scan.series, index, {
    mapping,
    ...(values.assign ? { assign: values.assign } : {}),
    skipFlagged: values["skip-flagged"] === true,
    timepoints,
    dicom: takesDicom(manifest),
    siteId: site.id,
  });

  const state = await UploadState.of(identity, account.userId, account.server, project.id, root);
  if (values.restart) await state.discard();
  const kept = await state.load();
  // A resumed upload keeps the timepoints its studies were given when it started.
  const keptTimepoints = new Map(kept?.timepoints ?? []);
  const patients: PlanPatient[] = plan.patients.map((patient) => ({
    ...patient,
    studies: patient.studies.map((study) => {
      const timepoint = keptTimepoints.get(`${patient.key}/${study.key}`);
      if (timepoint === undefined) return study;
      const { timepoint: _, ...rest } = study;
      return timepoint ? { ...rest, timepoint } : rest;
    }),
  }));

  const series = patients.flatMap((p) => p.studies.flatMap((s) => s.series));
  const assets = series.reduce((sum, s) => sum + s.scanned.assets.length, 0);
  const bytes = series.reduce((sum, s) => sum + s.scanned.bytes, 0);
  out.info(
    `${project.summary.slug}, site ${site.name}: ${plural(patients.length, "patient")}, ` +
      `${plural(series.length, "series", "series")}, ${plural(assets, "file")} ` +
      `(${(bytes / 1024 / 1024).toFixed(1)} MiB).`,
  );
  out.info(
    "Names in file metadata are removed; text and faces in the pictures are not: cover them " +
      (project.summary.demo
        ? "first, visitors of this demo see the pictures at once."
        : "before a release."),
  );
  if (plan.skipped.length > 0) {
    out.info(`${plural(plan.skipped.length, "flagged series", "flagged series")} left out.`);
  }
  if (plan.problems.length > 0) {
    out.info("Nothing was uploaded:");
    for (const problem of plan.problems) {
      switch (problem.code) {
        case "pseudonym-missing":
          out.info(
            `  patient ${problem.sourceId || "(no ID)"} has no pseudonym in the mapping file` +
              (problem.sourceId ? "; add it, or use --assign <prefix>" : ""),
          );
          break;
        case "pseudonym-dicom":
          out.info(`  pseudonym "${problem.pseudonym}" cannot be a DICOM Patient ID`);
          break;
        case "pseudonym-duplicate":
          out.info(`  pseudonym "${problem.pseudonym}" is given to several patients`);
          break;
        case "pseudonym-other-site":
          out.info(`  pseudonym "${problem.pseudonym}" belongs to a patient of another site`);
          break;
      }
    }
    return 1;
  }
  if (series.length === 0) {
    out.info("Nothing to upload.");
    return 0;
  }
  const fresh = patients.filter((patient) => !index.byPseudonym(patient.pseudonym)).length;
  if (target) {
    const kept = patients.length - fresh;
    out.info(
      `Folder ${target.name}${target.id ? "" : " (new)"}: ${plural(fresh, "new patient")}.` +
        (kept > 0
          ? ` ${plural(kept, "patient")} already in the project ${kept === 1 ? "stays" : "stay"} where ${kept === 1 ? "it is" : "they are"}.`
          : ""),
    );
  }
  if (values["dry-run"]) {
    for (const patient of patients) {
      out.info(`  ${patient.pseudonym}: ${plural(patient.studies.length, "study", "studies")}`);
      for (const study of patient.studies) {
        for (const item of study.series) {
          out.info(
            `    ${study.timepoint ?? "-"} ${item.modality}${item.sequence ? `/${item.sequence}` : ""}: ` +
              `${item.scanned.label} (${plural(item.scanned.assets.length, "file")})`,
          );
        }
      }
    }
    out.info("Dry run: nothing was sent.");
    return 0;
  }

  const pseudonyms = patients.map((p) => [p.key, p.pseudonym] as const);
  if (kept) {
    const before = new Map(kept.pseudonyms);
    const changed = pseudonyms.some(([key, pseudonym]) => {
      const was = before.get(key);
      return was !== undefined && was !== pseudonym;
    });
    if (kept.siteId !== site.id || changed) {
      throw new UsageError(
        "An earlier upload of this folder used another site or other pseudonyms: " +
          "upload with those, or start over with --restart.",
      );
    }
    out.info("Continuing the earlier upload of this folder: what it stored is not sent again.");
  }
  if (plan.assigned.size > 0) {
    // The mapping file keeps new pseudonyms before any row is written under them.
    await writePrivate(mappingPath, serializeMapping(mergeMapping(mapping, plan.assigned)));
    out.info(`${plural(plan.assigned.size, "new pseudonym")} added to ${mappingPath}.`);
  }

  const uidSecret = await project.deidSecret();
  const folderId =
    target && fresh > 0 ? (target.id ?? (await project.createFolder(target.name))) : undefined;
  const run = kept ? UploadRun.restore(kept.run) : new UploadRun();
  const timepointsKept = patients.flatMap((patient) =>
    patient.studies.map((study) => [`${patient.key}/${study.key}`, study.timepoint ?? ""] as const),
  );
  const save = () =>
    state.save({
      server: account.server,
      projectId: project.id,
      folder: root,
      siteId: site.id,
      pseudonyms,
      timepoints: timepointsKept,
      run: run.snapshot(),
    });

  const controller = new AbortController();
  const interrupt = () => controller.abort(new DOMException("Interrupted", "AbortError"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  // For tests: stops after this many batches, as Ctrl+C would (the E2E suite's resume check).
  const stopAfter = Number(process.env.YGG_CLI_INTERRUPT_AFTER_BATCHES) || undefined;
  let batches = 0;
  let sent = 0;
  let stored = 0;
  try {
    const { failed } = await runUpload(
      patients,
      run,
      {
        project,
        siteId: site.id,
        ...(folderId && { folderId }),
        entries: new Map(manifest.modalities.map((entry) => [entry.id, entry])),
        ...(manifest.structure ? { structure: manifest.structure } : {}),
        index,
        host,
        uidSecret,
        save,
        ...(batch ? { batchAssets: batch } : {}),
        storedAssets: (seriesId) => project.storedAssets(seriesId),
        ...(values["name-series"] ? { nameSeries: true } : {}),
      },
      {
        progress: (item, complete, total) => {
          out.info(`${item.scanned.label}: ${complete} of ${total} files stored`);
          if (++batches === stopAfter) interrupt();
        },
        series: (item, state, detail) => {
          if (state === "done") {
            sent++;
            out.info(`${item.scanned.label}: done`);
          } else if (state === "stored") {
            stored++;
            out.debug(`${item.scanned.label}: already stored`);
          } else out.info(`${item.scanned.label}: failed: ${describe(detail)}`);
        },
        ...(values.record && {
          stored: (record) => appendRecord(resolve(values.record ?? ""), record),
        }),
        patientFailed: (patient, error) =>
          out.info(`patient ${patient.pseudonym}: failed: ${describe(error)}`),
      },
      controller.signal,
    );
    if (failed > 0) {
      out.info(`${plural(failed, "part")} failed. Run the same command again to retry them.`);
      return 1;
    }
    // Kept, so that running the command again sends only files it has not stored.
    await save();
    const already =
      stored > 0 ? ` ${plural(stored, "series", "series")} already stored, not sent again.` : "";
    out.info(
      sent > 0
        ? `Uploaded ${plural(sent, "series", "series")}.${already}`
        : `Nothing new to upload:${already}`,
    );
    if (values.annotations) {
      // `{source}`: the file each series of this upload came from, by its row.
      const sources = new Map<string, string>();
      for (const item of series) {
        const seriesId = run.uploaded.get(item.key)?.seriesId;
        const name = seriesName(item.scanned.label);
        if (seriesId && name) sources.set(seriesId, name);
      }
      return await annotate(folder, values.annotations, values, out, sources);
    }
    return 0;
  } catch (error) {
    if (controller.signal.aborted) {
      await save();
      out.info("Interrupted. Run the same command again to resume.");
      return 130;
    }
    await save().catch(() => undefined);
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

/** The project's rows as `match` reads them; `sources` names each uploaded series' file. */
function importTargets(
  project: Project,
  manifest: Manifest,
  index: Awaited<ReturnType<Project["index"]>>,
  sources?: ReadonlyMap<string, string>,
): ImportTargets {
  return {
    manifest,
    patients: [...index.patients.values()].map(({ id, meta }) => ({
      id,
      pseudonym: meta.pseudonym,
    })),
    studies: [...index.studies.values()].map(({ id, patientId, meta }) => ({
      id,
      patientId,
      ...(meta.description !== undefined && { description: meta.description }),
    })),
    series: [...index.series.values()].map(({ id, studyId, modality, meta }) => ({
      id,
      studyId,
      modality,
      ...(meta.description !== undefined && { description: meta.description }),
      ...(meta.geometry !== undefined && { geometry: meta.geometry }),
    })),
    assetsOf: (seriesId) => project.storedAssets(seriesId),
    ...(sources && { sources }),
  };
}

/**
 * Supersedes (or with `restore` brings back) processor entry `processor`'s annotations on
 * `targets` for `dataset`, in calls of at most 1000 targets; returns how many.
 */
async function supersedeOn(
  project: Project,
  processor: string,
  dataset: string,
  targets: readonly string[],
  { dryRun = false, restore = false }: { dryRun?: boolean; restore?: boolean } = {},
): Promise<number> {
  let count = 0;
  for (let at = 0; at < targets.length; at += 1000) {
    const answer = unwrap(
      await project.session.api.POST("/v1/projects/{project_id}/annotations/supersede", {
        params: { path: { project_id: project.id } },
        body: {
          processor,
          dataset,
          targets: targets.slice(at, at + 1000),
          dryRun,
          restore,
        },
      }),
    );
    count += answer.count;
  }
  return count;
}

/** A candidate's file, or the first of the files it attaches and how many more. */
function shown(candidate: Candidate): string {
  const more = candidate.kind === "files" ? candidate.files.length - 1 : 0;
  return more > 0 ? `${candidate.file} (and ${plural(more, "more file")})` : candidate.file;
}

function report(matched: Matched, out: Terminal): void {
  for (const problem of matched.problems) out.info(`  ${problem}`);
  if (matched.unmatched.length > 0) {
    out.info(`${plural(matched.unmatched.length, "file")} match no patient, series or image:`);
    for (const file of matched.unmatched.slice(0, 20)) out.info(`  ${file}`);
    if (matched.unmatched.length > 20) out.info("  …");
  }
}

/** The project named by `--project`, opened by a member who may import annotations. */
async function openForImport(
  values: Values,
  out: Terminal,
): Promise<{ account: Account; identity: Identity; project: Project }> {
  if (!values.project) throw new UsageError("Name the project: --project <slug>.");
  const { account, session, identity } = await signedIn(values, out);
  const project = await Project.open(
    session,
    account.server,
    account.userId,
    identity,
    values.project,
  );
  if (!project.summary.membership?.permissions.includes("annotations.import")) {
    throw new UsageError("Importing annotations needs annotations.import (project admins).");
  }
  return { account, identity, project };
}

/** The most problems listed one by one. */
const SHOWN_PROBLEMS = 50;

function listProblems(problems: readonly string[], out: Terminal): void {
  for (const problem of problems.slice(0, SHOWN_PROBLEMS)) out.info(`  ${problem}`);
  const more = problems.length - SHOWN_PROBLEMS;
  if (more > 0) out.info(`  … and ${more} more`);
}

/** The full path of file `path`, which must exist. */
async function fileAt(path: string): Promise<string> {
  const full = resolve(path);
  if (!(await stat(full).catch(() => undefined))?.isFile())
    throw new UsageError(`No file ${full}.`);
  return full;
}

/** Runs `work` until it ends or is interrupted (exit code 130, `resume` said). */
async function interruptible(
  out: Terminal,
  resume: string,
  work: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new DOMException("Interrupted", "AbortError"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    return await work(controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    out.info(`Interrupted. ${resume}`);
    return 130;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

/** `ygg annotate --remove`: deletes what a dataset's imports brought in, once confirmed. */
async function removeImport(
  folder: string | undefined,
  values: Values,
  out: Terminal,
): Promise<number> {
  const dataset = values.remove?.trim();
  if (!dataset) throw new UsageError("Name the dataset: --remove <dataset>.");
  if (folder || values.plan || values.answers || values.supersede || values.restart) {
    throw new UsageError("--remove takes only --project, --dry-run and --yes.");
  }
  const { project } = await openForImport(values, out);
  const call = async (dryRun: boolean) =>
    withRetry(async () =>
      unwrap(
        await project.session.api.POST("/v1/projects/{project_id}/annotations/remove-import", {
          params: { path: { project_id: project.id } },
          body: { dataset, dryRun },
        }),
      ),
    );
  const found = await call(true);
  if (found.left === 0) {
    out.info(`${project.summary.slug} holds no annotations of ${dataset}.`);
    return 1;
  }
  out.info(`${project.summary.slug}: ${plural(found.left, "annotation")} of ${dataset}, by task:`);
  const tasks = Object.entries(found.tasks);
  const width = Math.max(...tasks.map(([, count]) => String(count).length));
  for (const [task, count] of tasks) out.info(`  ${String(count).padStart(width)}  ${task}`);
  if (found.restored > 0) {
    out.info(`${plural(found.restored, "annotation")} of processors it superseded will come back.`);
  }
  if (values["dry-run"]) {
    out.info("Dry run: nothing was removed.");
    return 0;
  }
  if (!values.yes) {
    const typed = await out.prompt("To remove them, type the dataset's name: ");
    if (typed.trim() !== dataset) {
      out.info("Not the same name: nothing was removed.");
      return 1;
    }
  }
  return interruptible(out, "Run the same command again to remove the rest.", async (signal) => {
    let removed = 0;
    for (;;) {
      signal.throwIfAborted();
      const { tasks, left, restored } = await call(false);
      const count = Object.values(tasks).reduce((sum, n) => sum + n, 0);
      removed += count;
      if (left > 0 && count > 0) {
        out.info(`${removed} removed, ${left} left …`);
        continue;
      }
      out.info(`Removed ${plural(removed, "annotation")} of ${dataset}.`);
      // What a plan's import stored is kept on this machine, where it still reads as done.
      out.info("To import it again from a plan, add --restart.");
      if (restored > 0) out.info(`${plural(restored, "annotation")} of processors brought back.`);
      return 0;
    }
  });
}

/** `ygg check`: what the project holds, read back and compared (`check.ts`). */
async function check(folder: string | undefined, values: Values, out: Terminal): Promise<number> {
  if (folder)
    throw new UsageError("ygg check takes no folder: --files <list> or --answers <file>.");
  if (!values.files && !values.record && !values.answers) {
    throw new UsageError("Say what to check: --files <list.jsonl> or --answers <answers.jsonl>.");
  }
  if (values.answers && (values.files || values.record)) {
    throw new UsageError("Check files and answers one after the other.");
  }
  const answersPath = values.answers && (await fileAt(values.answers));
  let expected: FileRecord[] | undefined;
  let before: FileRecord[] = [];
  const recordPath = values.record && resolve(values.record);
  try {
    if (values.files) expected = await readFileList(linesOf(await fileAt(values.files)));
    if (recordPath && (await stat(recordPath).catch(() => undefined))) {
      before = await readFileList(linesOf(recordPath));
    }
  } catch (error) {
    if (error instanceof ListError) throw new UsageError(`The list: ${error.message}.`);
    throw error;
  }
  const { project } = await openForImport(values, out);
  const index = await project.index();
  const finish = (same: number, what: string, problems: readonly string[]) => {
    listProblems(problems, out);
    out.info(
      problems.length > 0
        ? `${plural(same, what)} as listed, ${plural(problems.length, "problem")}.`
        : `${plural(same, what)} as listed, no problem.`,
    );
    return problems.length > 0 ? 1 : 0;
  };
  if (index.unreadable > 0) {
    out.info(
      `${plural(index.unreadable, "patient, study or series", "patients, studies or series")} could not be opened.`,
    );
  }
  if (answersPath) {
    const read = await readAnswers(linesOf(answersPath), {
      manifest: await project.manifest(),
      index,
      assetsOf: (seriesId) => project.storedAssets(seriesId),
    });
    if (read.problems.length > 0) {
      listProblems(read.problems, out);
      out.info(`${plural(read.problems.length, "problem")} in the file: nothing was compared.`);
      return 1;
    }
    return interruptible(out, "Nothing was changed.", async (signal) => {
      const datasets = new Set(read.answers.map(({ dataset }) => dataset));
      const { same, problems } = checkAnswers(
        read.answers,
        await heldAnswers(project, datasets, signal),
      );
      for (const line of countLines(read.answers)) out.info(line);
      return finish(same, "annotation", problems);
    });
  }
  const resume = recordPath ? "Run the same command again to go on." : "Nothing was changed.";
  return interruptible(out, resume, async (signal) => {
    let count = 0;
    const attached = await attachedFiles(project, await project.manifest(), signal);
    const { same, problems, unlisted } = await checkFiles(project, index, expected, {
      before,
      attached,
      signal,
      onRead: (record) => {
        if (recordPath) appendRecord(recordPath, record);
        out.debug(`${record.patient}: ${record.series ?? record.asset} read back`);
        if (++count % 100 === 0) out.info(`${count} files read back …`);
      },
    });
    if (unlisted > 0) out.info(`${plural(unlisted, "patient")} of the project not in the list.`);
    if (!expected) {
      listProblems(problems, out);
      out.info(`${plural(same, "file")} read back, ${plural(problems.length, "problem")}.`);
      return problems.length > 0 ? 1 : 0;
    }
    return finish(same, "file", problems);
  });
}

/** `ygg annotate --answers`: ready answers as imported annotations (`answers.ts`). */
async function annotateAnswers(
  folder: string | undefined,
  values: Values,
  out: Terminal,
): Promise<number> {
  if (folder || values.plan) {
    throw new UsageError("--answers takes no folder and no --plan: run them one after the other.");
  }
  if (values.supersede || values["restore-superseded"] || values.restart) {
    throw new UsageError("--supersede and --restart go with --plan, not with --answers.");
  }
  const path = await fileAt(values.answers ?? "");
  const { project } = await openForImport(values, out);
  const manifest = await project.manifest();
  const index = await project.index();
  out.info(`Reading ${path} …`);
  const read = await readAnswers(linesOf(path), {
    manifest,
    index,
    assetsOf: (seriesId) => project.storedAssets(seriesId),
  });
  if (read.problems.length > 0) {
    listProblems(read.problems, out);
    out.info(`${plural(read.problems.length, "problem")}: nothing was sent.`);
    return 1;
  }
  return interruptible(out, "Run the same command again to resume.", async (signal) => {
    const datasets = new Set(read.answers.map(({ dataset }) => dataset));
    const { missing, already, differing } = compareAnswers(
      read.answers,
      await heldAnswers(project, datasets, signal),
    );
    out.info(
      `${project.summary.slug}: ${plural(read.lines, "answer")}, ` +
        `${plural(read.answers.length, "annotation")}, by task and dataset:`,
    );
    for (const line of countLines(read.answers)) out.info(line);
    if (already.length > 0) {
      out.info(`${plural(already.length, "annotation")} already imported.`);
    }
    if (differing.length > 0) {
      out.info(
        `${plural(differing.length, "annotation differs", "annotations differ")} from what the dataset has there, ` +
          "which stays as it is:",
      );
      listProblems(
        differing.map(({ line, task, dataset }) => `line ${line}: ${task.id}, ${dataset}`),
        out,
      );
    }
    if (values["dry-run"]) {
      out.info(`Dry run: ${plural(missing.length, "annotation")} to import, nothing was sent.`);
      return differing.length > 0 ? 1 : 0;
    }
    const { sent, failed, stopped } = await sendAnswers(
      missing,
      { project, manifestVersion: manifest.manifestVersion, signal },
      {
        sent: (done) => {
          if (done % 1000 === 0) out.info(`${done} of ${missing.length} imported …`);
        },
        failed: ({ line }, error) => out.info(`line ${line}: failed: ${describe(error)}`),
      },
    );
    out.info(`Imported ${plural(sent, "annotation")}.`);
    if (failed > 0) {
      out.info(
        `${plural(failed, "annotation")} failed${stopped ? ", so the import stopped" : ""}. ` +
          "Run the same command again to retry.",
      );
    }
    return failed > 0 || differing.length > 0 ? 1 : 0;
  });
}

/**
 * `ygg annotate`: a dataset's own masks as imported annotations (`annotate.ts`). Also run by
 * `ygg upload --annotations` once the upload is done, with `sources`.
 */
async function annotate(
  folder: string | undefined,
  planPath: string | undefined,
  values: Values,
  out: Terminal,
  sources?: ReadonlyMap<string, string>,
): Promise<number> {
  if (values.remove !== undefined) return removeImport(folder, values, out);
  if (values.answers) return annotateAnswers(folder, values, out);
  if (!folder) throw new UsageError("Name the folder of the masks: ygg annotate <folder> …");
  if (!values.project) throw new UsageError("Name the project: --project <slug>.");
  if (!planPath) throw new UsageError("Name the import plan: --plan <plan.json>.");
  const root = resolve(folder);
  let plan: Awaited<ReturnType<typeof loadPlan>>["plan"];
  try {
    plan = (await loadPlan(planPath)).plan;
  } catch (error) {
    if (error instanceof ImportPlanError) throw new UsageError(`The plan: ${error.message}.`);
    throw error;
  }
  for (const task of plan.skipped) {
    out.info(`Task ${task}: not imported by the command yet; its output is left out.`);
  }
  const { account, identity, project } = await openForImport(values, out);
  const manifest = await project.manifest();
  const index = await project.index();
  out.info(`Reading ${root} …`);
  const matched = await match(
    plan,
    importTargets(project, manifest, index, sources),
    await filesUnder(root),
  );
  report(matched, out);
  const { candidates } = matched;
  out.info(
    `${project.summary.slug}: ${plural(
      candidates.reduce((sum, candidate) => sum + fileCount(candidate), 0),
      "file",
    )} of ${plan.dataset} to import.`,
  );
  const processor = values.supersede;
  if (values["restore-superseded"] && !processor) {
    throw new UsageError("Name the processor entry: --supersede <entry> --restore-superseded.");
  }
  const targets = [...new Set(candidates.map(({ target }) => target.id))];
  if (processor && values["restore-superseded"]) {
    const count = await supersedeOn(project, processor, plan.dataset, targets, {
      restore: true,
      dryRun: values["dry-run"] === true,
    });
    out.info(`${plural(count, "annotation")} of ${processor} brought back.`);
    return 0;
  }
  if (candidates.length === 0) return matched.problems.length > 0 ? 1 : 0;

  const state = await ImportState.of(
    identity,
    account.userId,
    account.server,
    project.id,
    plan.dataset,
    root,
  );
  if (values.restart) await state.discard();
  else await state.load();
  const controller = new AbortController();
  const interrupt = () => controller.abort(new DOMException("Interrupted", "AbortError"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const dryRun = values["dry-run"] === true;
    const { failed, done, already, imported } = await runImport(
      candidates,
      {
        project,
        folder: root,
        dataset: plan.dataset,
        manifestVersion: manifest.manifestVersion,
        state,
        dryRun,
        signal: controller.signal,
      },
      {
        done: (candidate) => out.debug(`${shown(candidate)}: ${dryRun ? "checked" : "imported"}`),
        already: (candidate) => out.debug(`${shown(candidate)}: already imported`),
        failed: (candidate, error) => out.info(`${shown(candidate)}: failed: ${describe(error)}`),
      },
    );
    if (dryRun) {
      out.info(`Dry run: ${plural(done, "file")} checked, nothing was sent.`);
      if (processor) {
        const count = await supersedeOn(project, processor, plan.dataset, targets, {
          dryRun: true,
        });
        out.info(`--supersede would retire ${plural(count, "annotation")} of ${processor}.`);
      }
      return failed > 0 || matched.problems.length > 0 ? 1 : 0;
    }
    const before = already > 0 ? ` ${plural(already, "file")} already imported.` : "";
    out.info(`Imported ${plural(done, "file")} of ${plan.dataset}.${before}`);
    if (processor && imported.size > 0) {
      // Only on targets whose every file is stored: a failed one keeps the processor's answers.
      const count = await supersedeOn(project, processor, plan.dataset, [...imported]);
      out.info(`${plural(count, "annotation")} of ${processor} superseded.`);
    }
    if (failed > 0) {
      out.info(`${plural(failed, "file")} failed. Run the same command again to retry them.`);
      return 1;
    }
    return 0;
  } catch (error) {
    if (controller.signal.aborted) {
      out.info("Interrupted. Run the same command again to resume.");
      return 130;
    }
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

function describe(error: unknown): string {
  if (error instanceof ApiError) return `${error.message} (${error.slug || error.status})`;
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
  } catch (error) {
    process.stderr.write(`${describe(error)}\n\n${USAGE}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.version) {
    process.stdout.write(`ygg ${VERSION}\n`);
    return 0;
  }
  if (values.help || !command || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return command || values.help ? 0 : 2;
  }
  const out = new Terminal(values.verbose);
  try {
    await ready();
    switch (command) {
      case "login":
        await login(values, out);
        return 0;
      case "logout":
        await logout(values, out);
        return 0;
      case "whoami": {
        const { account } = await signedIn(values, out);
        process.stdout.write(`${account.email} on ${account.server}\n`);
        return 0;
      }
      case "projects":
        await projects(values, out);
        return 0;
      case "upload":
        return await upload(rest[0], values, out);
      case "check":
        return await check(rest[0], values, out);
      case "annotate":
        return await annotate(rest[0], values.plan, values, out);
      default:
        throw new UsageError(`Unknown command ${command}.`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      out.info(error.message);
      return 2;
    }
    if (error instanceof KeysError || error instanceof ProjectError) {
      out.info(error.message);
      // The technical detail is for operators only (--verbose).
      if (values.verbose && error.cause !== undefined) out.debug(String(error.cause));
      return 1;
    }
    out.info(`Failed: ${describe(error)}`);
    if (values.verbose && error instanceof Error && error.stack) out.debug(error.stack);
    return 1;
  } finally {
    out.close();
  }
}

// Only when run as the program, not when a test imports it.
if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
