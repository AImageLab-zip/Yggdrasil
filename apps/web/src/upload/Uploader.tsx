/**
 * The upload itself, on one page (owner, 23 Dec 2026: "just upload, and that's it"): files or
 * folders are dropped or chosen, read, and uploaded at once. The page stops to ask only what
 * nothing in the files or the project answers (`questions.ts`, `MissingDetails.tsx`), or when the
 * uploader ticked "Check patients before uploading".
 */
import { useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker } from "@tanstack/react-router";
import { importUidKey, patientDateShift } from "@yggdrasil/deid";
import type { IngestContext } from "@yggdrasil/plugin-api";
import type { Manifest, ManifestModality } from "@yggdrasil/specs";
import {
  Button,
  buttonClasses,
  cn,
  Dialog,
  DropZone,
  Modal,
  ProgressBar,
  Select,
  SelectItem,
} from "@yggdrasil/ui";
import { isAbort } from "@yggdrasil/upload/retry";
import { CircleCheck, Download, FilePlus2, FolderOpen, PanelsTopLeft, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { Pager, usePaged } from "../admin/Pager.tsx";
import { api, unwrap } from "../api/client.ts";
import { type LockReason, onLock } from "../crypto/keys.ts";
import { seriesAssetsQuery } from "../data/assets.ts";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { foldersQuery, movePatients, refreshFolders } from "../folders/data.ts";
import { freeNumbers } from "../folders/model.ts";
import { useFolders } from "../folders/useFolders.ts";
import { registry } from "../plugins.ts";
import { startUploadJobs, type TriggerReport } from "../processors/trigger.ts";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import { deidSecret, ensureDeidSecret } from "../projects/deidSecret.ts";
import { batchedMap } from "./batch.ts";
import { type Duplicate, findDuplicates, leaveOutCopies } from "./duplicates.ts";
import { FolderField, OwnFolders } from "./FolderFields.tsx";
import {
  type FolderChoice,
  folderNamed,
  NO_FOLDER,
  placed,
  topFolders,
  withoutDeleted,
} from "./folders.ts";
import { type HostScan, IngestHost, type UploadFile } from "./ingest.ts";
import { forgetInterrupted, interruptedUpload, keepInterrupted } from "./interrupted.ts";
import { LeftOut } from "./LeftOut.tsx";
import { MissingDetails } from "./MissingDetails.tsx";
import {
  downloadMapping,
  formulaLike,
  type Mapping,
  MappingError,
  parseMapping,
} from "./mapping.ts";
import { PatientCard } from "./PatientCard.tsx";
import { countFiles, ProgressView, uploadError } from "./ProgressView.tsx";
import {
  addedPatient,
  applyMapping,
  effectiveForm,
  existingPatient,
  fixPseudonyms,
  hasSeries,
  included,
  isAdded,
  looseKey,
  matchResume,
  mergeMapping,
  type PlanPatient,
  type PlanProblem,
  type PlanProblemCode,
  type PlanSeries,
  planFromScan,
  planProblems,
  takesDicom,
  withGeneratedPseudonyms,
  withTimepoints,
} from "./plan.ts";
import { Questions } from "./Questions.tsx";
import { questionsOf, timepointsByFolder } from "./questions.ts";
import { forgetKeptUpload, type KeptUpload, keptUploadSaver, sourceOf } from "./resume.ts";
import {
  type PatientState,
  patientIdOf,
  runUpload,
  type SeriesProgress,
  UploadRun,
} from "./run.ts";
import { UploadJobs } from "./UploadJobs.tsx";
import { UploadOptions } from "./UploadOptions.tsx";

const messages = defineMessages({
  site: { id: "upload.site", defaultMessage: "Site" },
  pickSite: { id: "upload.pickSite", defaultMessage: "Choose a site" },
  drop: { id: "upload.drop", defaultMessage: "Drop files or a folder here" },
  dropLabel: { id: "upload.dropLabel", defaultMessage: "Drop or paste files" },
  chooseFiles: { id: "upload.chooseFiles", defaultMessage: "Choose files" },
  chooseFolder: { id: "upload.chooseFolder", defaultMessage: "Choose a folder" },
  noIngest: {
    id: "upload.noIngest",
    defaultMessage: "This project takes no files here, only clinical forms.",
  },
  addPatient: { id: "upload.addPatient", defaultMessage: "Add a patient without files" },
  noFilesPicked: { id: "upload.noFilesPicked", defaultMessage: "No files in this selection." },
  nothingFound: {
    id: "upload.nothingFound",
    defaultMessage: "None of these files can be uploaded to this project.",
  },
  reading: { id: "upload.scanning", defaultMessage: "Reading the files" },
  asking: { id: "upload.asking", defaultMessage: "Before uploading" },
  ready: { id: "upload.ready", defaultMessage: "Ready to upload" },
  running: { id: "upload.running", defaultMessage: "Uploading" },
  keepOpen: { id: "upload.keepOpen", defaultMessage: "Keep this page open." },
  stopped: { id: "upload.cancelled", defaultMessage: "Upload stopped" },
  failedSome: { id: "upload.failedSome", defaultMessage: "Some files were not sent" },
  unfinished: { id: "upload.kept", defaultMessage: "An upload is not finished" },
  done: { id: "upload.done", defaultMessage: "Upload complete" },
  nothingNew: {
    id: "upload.nothingNew",
    defaultMessage: "These files are already in the project",
  },
  upload: { id: "upload.upload", defaultMessage: "Upload" },
  cancel: { id: "upload.cancel", defaultMessage: "Cancel" },
  resume: { id: "upload.resume", defaultMessage: "Continue" },
  retry: { id: "upload.retry", defaultMessage: "Try again" },
  finish: { id: "upload.finish", defaultMessage: "Finish without them" },
  keepSent: { id: "upload.keepSent", defaultMessage: "Keep what was sent" },
  deleteSent: { id: "upload.discardDelete", defaultMessage: "Delete what was sent" },
  startOver: { id: "upload.startOver", defaultMessage: "Start over" },
  deleteTitle: { id: "upload.discardTitle", defaultMessage: "Delete what was sent?" },
  back: { id: "upload.discardKeep", defaultMessage: "Keep it" },
  showPatients: { id: "upload.showPatients", defaultMessage: "Show patients" },
  patients: { id: "upload.patients", defaultMessage: "Patients" },
  patientPages: { id: "upload.patientPages", defaultMessage: "Pages of patients" },
  notKept: {
    id: "upload.notKept",
    defaultMessage: "These are not the files of the unfinished upload.",
  },
  noSecret: {
    id: "upload.noSecret",
    defaultMessage: "Not ready for uploads yet. An admin must upload first.",
  },
  workspace: { id: "upload.workspace", defaultMessage: "Open the workspace" },
  more: { id: "upload.more", defaultMessage: "Upload more" },
  downloadMapping: { id: "upload.downloadMapping", defaultMessage: "Save mapping file" },
  keepMapping: {
    id: "upload.keepMapping",
    defaultMessage: "The only link from real IDs to pseudonyms. It is not kept here.",
  },
  mappingFormulas: {
    id: "upload.mappingFormulas",
    defaultMessage: "Formula-like IDs are prefixed with an apostrophe.",
  },
  leave: { id: "upload.leave", defaultMessage: "Leaving stops the upload." },
  leaveTitle: { id: "upload.leaveTitle", defaultMessage: "Leave this page?" },
  stay: { id: "upload.stay", defaultMessage: "Stay" },
  leaveAnyway: { id: "upload.leaveAnyway", defaultMessage: "Leave" },
});

const chooseAgainMessage = defineMessage<{ name: string; files: number }>({
  id: "upload.keptChoose",
  defaultMessage:
    "Choose “{name}” ({files, plural, one {# file} other {# files}}) again to continue.",
});
const keptMissingMessage = defineMessage<{ found: number; total: number }>({
  id: "upload.keptMissing",
  defaultMessage:
    "{found} of {total, plural, one {# series} other {# series}} found. Add the rest of the files.",
});
const deleteBodyMessage = defineMessage<{ patients: number; files: number }>({
  id: "upload.discardBody",
  defaultMessage:
    "{files, plural, one {# file} other {# files}} of {patients, plural, one {# patient} other {# patients}} will be deleted from the project.",
});
const progressMessage = defineMessage<{ done: number; total: number }>({
  id: "upload.scanProgress",
  defaultMessage: "{done} of {total, plural, one {# file} other {# files}}",
});
const doneSummaryMessage = defineMessage<{ patients: number; files: number; site: string }>({
  id: "upload.doneSummary",
  defaultMessage:
    "{patients, plural, one {# patient} other {# patients}} · {files, plural, one {# file} other {# files}} · {site}",
});
const folderCountMessage = defineMessage<{ folder: string; patients: number }>({
  id: "upload.folderCount",
  defaultMessage: "{folder}: {patients, plural, one {# patient} other {# patients}}",
});
const batchMessage = defineMessage<{ n: number }>({
  id: "folders.divide.batch",
  defaultMessage: "Batch {n, number}",
});
const copiesMessage = defineMessage<{ count: number; pseudonyms: string }>({
  id: "upload.copies",
  defaultMessage:
    "{count, plural, one {# series} other {# series}} already in the project ({pseudonyms}), not sent again.",
});
const similarMessage = defineMessage<{ pseudonyms: string }>({
  id: "upload.similar",
  defaultMessage:
    "{pseudonyms} already had a series of the same type and size. Check it is not the same one.",
});
const planCountsMessage = defineMessage<{ files: number; patients: number; series: number }>({
  id: "upload.planCounts",
  defaultMessage:
    "{files, plural, one {# file} other {# files}}: {series, plural, one {# series} other {# series}} of {patients, plural, one {# patient} other {# patients}}",
});
const mappingErrorMessage = defineMessage<{ line: number }>({
  id: "upload.mappingError",
  defaultMessage: "Invalid mapping (line {line}). Expected CSV: real_id, pseudonym.",
});
const mappingLoadedMessage = defineMessage<{ count: number }>({
  id: "upload.mappingLoaded",
  defaultMessage: "Mapping read: {count, plural, one {# patient} other {# patients}}.",
});
const announceMessage = defineMessage<{ percent: number }>({
  id: "upload.announce",
  defaultMessage: "Uploading, {percent, number}%",
});

/**
 * `pick` waits for files (also those of a kept upload), `reading` scans them, `ask` waits for
 * answers, or starts the upload at once when there is nothing to ask.
 */
type Phase = "pick" | "reading" | "ask" | "running" | "stopped" | "done";

/** How often a running upload's progress is kept in the draft store, at most. */
const KEEP_INTERVAL_MS = 1000;
/** Plans of up to this many patients show every row open. */
const OPEN_ROWS = 5;

const byPath = new Intl.Collator("en", { numeric: true });

/** A picked file with its path from the picked folder, or its bare name. */
const picked = (list: FileList | null): UploadFile[] =>
  [...(list ?? [])].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

/** Whether the upload has something of the patient to send. */
const sends = (patient: PlanPatient) =>
  isAdded(patient) || hasSeries(patient) || patient.formEdited;

export interface UploaderProps {
  readonly project: Project;
  readonly manifest: Manifest;
  readonly sites: readonly { id: string; name: string }[];
  readonly index: ProjectIndex;
  /** An upload kept to resume after a reload or a crash (`resume.ts`). */
  readonly kept?: KeptUpload;
}

export function Uploader({ project, manifest, sites, index, kept: keptUpload }: UploaderProps) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const membership = project.membership;
  const fixedSite = membership?.siteId ?? undefined;
  // An upload a Lock interrupted in this tab goes on here (`interrupted.ts`).
  const [restored] = useState(() => interruptedUpload(project.id));
  // Otherwise an upload a reload or a crash stopped goes on once its files are picked again.
  const [kept] = useState(() => (restored ? undefined : keptUpload));
  const [siteId, setSiteId] = useState<string | undefined>(
    fixedSite ??
      restored?.siteId ??
      kept?.siteId ??
      (sites.length === 1 ? sites[0]?.id : undefined),
  );
  const siteName = sites.find((site) => site.id === siteId)?.name;
  const entries = useMemo(
    () => new Map<string, ManifestModality>(manifest.modalities.map((entry) => [entry.id, entry])),
    [manifest],
  );
  const structure = manifest.structure;
  const form = structure?.clinicalForm ?? [];
  const visits = useMemo(() => structure?.timepoints ?? [], [structure]);
  const timepoints = useMemo(() => visits.map(({ id }) => id), [visits]);
  const host = useMemo(() => new IngestHost(registry, manifest.modalities), [manifest]);
  useEffect(() => () => host.dispose(), [host]);

  const [files, setFiles] = useState<UploadFile[]>(() => [...(restored?.files ?? [])]);
  const [scan, setScan] = useState<HostScan | undefined>();
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number }>();
  /** The scan going on: a cancelled one's result is dropped. */
  const scanning = useRef(0);
  const [notice, setNotice] = useState<{ text: string; alert: boolean }>();
  // When the upload started and what was picked, kept with it to say what stopped.
  const [startedAt, setStartedAt] = useState(kept?.startedAt);
  const [source, setSource] = useState(kept?.source);
  // Series of a kept upload still waiting for their files, when only some were picked again.
  const [missingKept, setMissingKept] = useState<{ found: number; total: number }>();
  const [planned, setPlanPatients] = useState<PlanPatient[]>(() => [
    ...(restored?.patients ?? kept?.patients ?? []),
  ]);
  const looseBatch = useRef(
    Math.max(0, ...planned.map(({ key }) => Number(/^loose:batch:(\d+)$/.exec(key)?.[1] ?? 0))),
  );
  // Every change of the plan keeps the studies' default timepoints up to date: they continue
  // after an existing patient's studies once its pseudonym is known.
  const setPatients = (update: (previous: PlanPatient[]) => PlanPatient[]) =>
    setPlanPatients((previous) =>
      withTimepoints(timepointsByFolder(update(previous), visits), index, timepoints),
    );
  const [mapping, setMapping] = useState<Mapping>(
    () => restored?.mapping ?? kept?.mapping ?? new Map(),
  );
  // Real IDs and pseudonyms of the uploads finished on this page, for the mapping file.
  const [finishedIds, setFinishedIds] = useState<Mapping>(new Map());
  // Patients without a pseudonym take the next one of the project's pattern; it follows the
  // site, the index and the plan until the upload starts.
  const pattern = manifest.settings?.pseudonymPattern;
  const patients = useMemo(
    () => withGeneratedPseudonyms(planned, index, mapping, pattern, siteName),
    [planned, index, mapping, pattern, siteName],
  );

  const folders = useFolders(project).data;
  const folderWord = (n: number) => intl.formatMessage(batchMessage, { n });
  const manages = !!membership?.permissions.includes("manifest.edit");
  const [folder, setFolder] = useState<FolderChoice>(restored?.folder ?? kept?.folder ?? NO_FOLDER);
  /** The names of the picked top folders become folders when the upload is done. */
  const [ownFolders, setOwnFolders] = useState(false);

  const [checkFirst, setCheckFirst] = useState(false);
  // Opt-in, as the command line's --name-series: a file name may name the patient.
  const [nameSeries, setNameSeries] = useState(false);
  /** The upload waits for a press of Upload: something is being typed or checked. */
  const [holding, setHolding] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  /** Patients that lacked something, with what: they stay on screen while it is filled in. */
  const [asked, setAsked] = useState<ReadonlyMap<string, ReadonlySet<PlanProblemCode>>>(new Map());
  const [showProblems, setShowProblems] = useState(false);
  const [openRows, setOpenRows] = useState<ReadonlyMap<string, boolean>>(new Map());

  const begun = !!restored?.run || (!!kept && !kept.prepared);
  const [phase, setPhase] = useState<Phase>(restored?.files.length ? "reading" : "pick");
  /** The upload was started before (it stopped, or is kept): only its own files continue it. */
  const [started, setStarted] = useState(begun);
  const [series, setSeries] = useState<ReadonlyMap<string, SeriesProgress>>(new Map());
  const [patientStates, setPatientStates] = useState<
    ReadonlyMap<string, { state: PatientState; error?: unknown }>
  >(new Map());
  const [failed, setFailed] = useState(0);
  const [jobs, setJobs] = useState<TriggerReport>();
  const [duplicates, setDuplicates] = useState<ReadonlyMap<string, Duplicate>>(new Map());
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = useRef(restored?.run ?? kept?.run ?? new UploadRun());
  const controller = useRef<AbortController | undefined>(undefined);
  /** Set to upload once the state set with it has rendered. */
  const [go, setGo] = useState(false);

  // --- Keeping the upload ---------------------------------------------------------------------

  // The upload is kept in the draft store from its start until it completes or is discarded.
  // Before it starts, the plan is kept as prepared, so a reload does not lose what was typed.
  const latest = useRef({
    siteId,
    patients,
    mapping,
    folder,
    startedAt,
    source,
    prepared: !started,
  });
  latest.current = { siteId, patients, mapping, folder, startedAt, source, prepared: !started };
  const newSaver = () =>
    keptUploadSaver(project.id, () => ({ ...latest.current, run: run.current }));
  const saver = useRef<ReturnType<typeof keptUploadSaver> | undefined>(undefined);
  saver.current ??= newSaver();
  /** Saves the kept upload; a failure (keys locked meanwhile) only loses the chance to resume. */
  const keep = () => saver.current?.save().catch(() => {}) ?? Promise.resolve();
  // Completions are saved at most once a second, so the crypto worker keeps sealing meanwhile.
  const keepTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keepSoon = () => {
    keepTimer.current ??= setTimeout(() => {
      keepTimer.current = undefined;
      void keep();
    }, KEEP_INTERVAL_MS);
  };
  async function forgetKept() {
    clearTimeout(keepTimer.current);
    keepTimer.current = undefined;
    await saver.current?.stop();
    saver.current = newSaver();
    await forgetKeptUpload(project.id).catch(() => {});
  }
  const preparedKey =
    phase === "ask" && !started
      ? JSON.stringify([siteId, patients, [...mapping], folder])
      : undefined;
  useEffect(() => {
    if (preparedKey !== undefined) keepSoon();
  }, [preparedKey]);

  // Locking stops the upload: its ingest workers are terminated and every de-identified byte is
  // dropped with them. The user's files, plan and the run's IDs are kept to go on after
  // unlocking (a sign-out keeps nothing).
  const onLocked = useRef<(reason: LockReason) => void>(() => {});
  useEffect(() => {
    onLocked.current = (reason) => {
      scanning.current++;
      controller.current?.abort();
      host.dispose();
      run.current.dropPlaintext();
      if (reason !== "manual" || phase === "done") return;
      if (files.length === 0 && patients.length === 0) return;
      keepInterrupted(project.id, {
        files,
        siteId,
        patients,
        mapping,
        folder,
        run: started ? run.current : undefined,
      });
    };
  });
  useEffect(() => onLock((reason) => onLocked.current(reason)), []);

  // After unlocking, the interrupted upload's files are read again and it goes on.
  useEffect(() => {
    if (!restored) return;
    forgetInterrupted(project.id);
    if (restored.files.length === 0) {
      if (!restored.run && !restored.patients.some(hasSeries)) addPatients([]);
      return;
    }
    void read(restored.files, []);
    return () => {
      scanning.current++;
    };
  }, []);

  // Leaving the page stops a running upload: ask first, on a reload and on a link alike.
  const running = phase === "running";
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      running && current.pathname !== next.pathname && !next.pathname.startsWith("/sign-in"),
    enableBeforeUnload: () => running,
    withResolver: true,
  });
  useEffect(() => () => controller.current?.abort(), []);

  // --- Reading --------------------------------------------------------------------------------

  /** Scans `all` and goes on: to the upload, or to what it must ask. `before` are kept back. */
  async function read(all: readonly UploadFile[], before: readonly UploadFile[]) {
    const turn = ++scanning.current;
    const mine = () => turn === scanning.current;
    setFiles([...all]);
    setPhase("reading");
    setScanProgress(undefined);
    setNotice(undefined);
    try {
      const result = await host.scan(all, (done, total) => {
        if (mine()) setScanProgress({ done, total });
      });
      if (!mine()) return;
      run.current.forgetIdentities();
      if (started) {
        // An upload already begun goes on with its own files only: others would take its
        // patients and its site.
        const rebuilt = planFromScan(result.series, planned, timepoints);
        const match = matchResume(planned, rebuilt);
        if (match.foreign > 0) {
          setFiles([...before]);
          setPhase("pick");
          setNotice({ text: intl.formatMessage(messages.notKept), alert: true });
          return;
        }
        setScan(result);
        if (match.missing > 0) {
          setMissingKept({ found: match.total - match.missing, total: match.total });
          setPhase("pick");
          return;
        }
        setMissingKept(undefined);
        setPlanPatients(rebuilt);
        setGo(true);
        return;
      }
      setScan(result);
      setSource(sourceOf(all));
      if (result.series.length === 0 && !planned.some(isAdded)) {
        setFiles([]);
        setPlanPatients([]);
        setPhase("pick");
        setNotice({ text: intl.formatMessage(messages.nothingFound), alert: true });
        return;
      }
      const batch = looseKey({ batch: ++looseBatch.current });
      setPatients((previous) =>
        applyMapping(
          planFromScan(result.series, previous, timepoints, () => batch),
          mapping,
        ),
      );
      setHolding(checkFirst);
      setListOpen(checkFirst);
      setPhase("ask");
    } catch (error) {
      if (!mine()) return;
      setPhase("pick");
      setFiles([...before]);
      setNotice({ text: errorMessage(intl, error), alert: true });
    }
  }

  function addFiles(added: readonly UploadFile[]) {
    if (added.length === 0) {
      setNotice({ text: intl.formatMessage(messages.noFilesPicked), alert: true });
      return;
    }
    // Folders list their files in any order: by path, patients take their pseudonyms in theirs.
    const sorted = [...added].sort((a, b) => byPath.compare(a.path, b.path));
    void read([...files, ...sorted], files);
  }

  async function importMapping(list: FileList | null) {
    const file = list?.[0];
    if (!file) return;
    try {
      const read = parseMapping(await file.text());
      setMapping(read);
      setPatients((previous) => applyMapping(previous, read));
      setNotice({
        text: intl.formatMessage(mappingLoadedMessage, { count: read.size }),
        alert: false,
      });
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      setNotice({
        text: intl.formatMessage(mappingErrorMessage, { line: error.line }),
        alert: true,
      });
    }
  }

  /** Opens the list of patients with `added` in it: clinical forms without files. */
  function addPatients(added: readonly PlanPatient[]) {
    if (added.length > 0) setPatients((previous) => [...previous, ...added]);
    setHolding(true);
    setListOpen(true);
    setPhase("ask");
  }

  // --- Asking ---------------------------------------------------------------------------------

  const dicom = useMemo(() => takesDicom(manifest.modalities, registry), [manifest]);
  const asking = phase === "ask";
  const questions = useMemo(
    () => (asking ? questionsOf(patients, entries, visits) : []),
    [asking, patients, entries, visits],
  );
  const problems =
    asking && siteId ? planProblems(patients, index, siteId, form, registry, dicom) : [];
  const problemsOf = (key: string) =>
    problems.filter(({ patient }) => patient === key).map(({ code }) => code);
  const unanswered = asking && (!siteId || questions.length > 0);

  /** Asks for what `found` says is missing, and waits for a press of Upload. */
  function askFor(found: readonly PlanProblem[]) {
    const wanted = new Map<string, Set<PlanProblemCode>>();
    for (const { patient, code } of found) {
      if (patient) wanted.set(patient, (wanted.get(patient) ?? new Set()).add(code));
    }
    setAsked(wanted);
    setHolding(true);
    setPhase("ask");
  }

  // Nothing to ask, or the last question answered: the upload starts by itself. What is typed
  // waits for a press of Upload instead, since a half-typed value may already be a valid one.
  const lacking = JSON.stringify(problems.map(({ patient, code }) => [patient, code]));
  useEffect(() => {
    if (!asking || unanswered || holding) return;
    if (problems.length === 0) {
      setGo(true);
      return;
    }
    askFor(problems);
  }, [asking, unanswered, holding, lacking]);

  const rows = usePaged(patients, "upload-plan");
  const toUpload = patients.flatMap(({ studies }) => studies.flatMap(included));

  // Moves to the first field or question marked, once the marks have rendered.
  const [marked, setMarked] = useState(0);
  useEffect(() => {
    if (marked === 0) return;
    const first = document.querySelector<HTMLElement>(
      // The control itself: a number field marks its frame and holds step buttons as well.
      '[data-guide="upload"] :is(input, textarea)[aria-invalid="true"], [data-guide="upload"] [data-invalid] :is(input, button:not([tabindex="-1"])), [data-guide="upload-question"] button',
    );
    first?.scrollIntoView({ block: "center" });
    first?.focus();
  }, [marked]);

  /** Upload pressed: starts, or marks what is missing and moves there. */
  function confirm() {
    setShowProblems(true);
    if (unanswered || problems.length > 0) {
      // Many patients: only those that still lack something, rather than marks on other pages.
      if (!unanswered && (!listOpen || rows.paging)) {
        askFor(problems);
        setListOpen(false);
      }
      setMarked((count) => count + 1);
      return;
    }
    setGo(true);
  }

  // --- Uploading ------------------------------------------------------------------------------

  /** The project's `deid-uid` secret; an admin's first upload creates it. */
  async function loadSecret(): Promise<Uint8Array> {
    const loaded = manages
      ? await ensureDeidSecret(queryClient, project.id)
      : await deidSecret(queryClient, project.id);
    if (!loaded) throw new Error(intl.formatMessage(messages.noSecret));
    return loaded;
  }

  /**
   * The plan without copies of files the project already holds (`duplicates.ts`), found in this
   * browser. A failure of the check leaves the plan as it is.
   */
  async function withoutCopies(
    plan: PlanPatient[],
    secret: Uint8Array,
    fresh: ProjectIndex,
  ): Promise<PlanPatient[]> {
    const uidKey = await importUidKey(secret);
    const contextOf = async (patient: PlanPatient, item: PlanSeries): Promise<IngestContext> => {
      const entry = entries.get(item.modality);
      if (!entry) throw new Error(`no modality entry ${item.modality}`);
      const id = patientIdOf(patient, run.current, fresh);
      return {
        entry,
        uidKey: secret,
        dateShiftDays: await patientDateShift(uidKey, id),
        pseudonym: patient.pseudonym.trim(),
      };
    };
    try {
      const found = await findDuplicates(plan, fresh, {
        identify: async (item, patient) => host.identify(item, await contextOf(patient, item)),
        storedUids: async (seriesId) => {
          const { assets } = await queryClient.fetchQuery(seriesAssetsQuery(project.id, seriesId));
          return assets.flatMap(({ meta }) => meta.dicom?.sopInstanceUid ?? []);
        },
      });
      setDuplicates(found);
      return leaveOutCopies(plan, found);
    } catch {
      return plan;
    }
  }

  /** The folders as they are now: another member may have changed them. */
  const freshFolders = async () =>
    (await queryClient.fetchQuery({ ...foldersQuery(project.id), staleTime: 0 })).items;

  /** The plan with the folder of each patient the upload will make. */
  async function inFolders(plan: PlanPatient[], fresh: ProjectIndex): Promise<PlanPatient[]> {
    const isNew = (patient: PlanPatient) =>
      sends(patient) && !existingPatient(fresh, patient.pseudonym);
    if (folder.kind === "none" || !plan.some(isNew)) return plan;
    const listed = await freshFolders();
    if (folder.kind !== "new") return withoutDeleted(placed(plan, isNew, folder, listed), listed);
    const id = await folderNamed(project.id, listed, folder.name.trim() || newFolderName);
    // The next upload on this page goes on in it.
    setFolder({ kind: "folder", id });
    return placed(plan, isNew, { kind: "folder", id }, listed);
  }

  async function start() {
    const first = !started;
    const abort = new AbortController();
    controller.current = abort;
    setPhase("running");
    setNotice(undefined);
    setFailed(0);
    setSeries((previous) => new Map([...previous].filter(([, { state }]) => state !== "failed")));
    setPatientStates(new Map());
    const seriesUpdates = batchedMap(setSeries);
    const patientUpdates = batchedMap(setPatientStates);
    let begun = started;
    try {
      const secret = await loadSecret();
      const fresh = await queryClient.fetchQuery({
        ...projectIndexQuery(project.id),
        staleTime: 0,
      });
      abort.signal.throwIfAborted();
      let current = patients;
      if (first) {
        // Generated pseudonyms are worked out again on the index as it is now: another upload may
        // have taken some meanwhile. From here on they are the patients', kept with the upload.
        current = withGeneratedPseudonyms(planned, fresh, mapping, pattern, siteName);
        const found = planProblems(current, fresh, siteId, form, registry, dicom);
        if (found.length > 0) {
          askFor(found);
          return;
        }
        current = await withoutCopies(fixPseudonyms(current), secret, fresh);
        abort.signal.throwIfAborted();
        current = await inFolders(current, fresh);
        abort.signal.throwIfAborted();
      } else if (current.some(({ folderId }) => folderId)) {
        current = withoutDeleted(current, await freshFolders());
      }
      if (!siteId) throw new Error("no site");
      const began = startedAt ?? new Date().toISOString();
      setPlanPatients(current);
      setStartedAt(began);
      setStarted(true);
      begun = true;
      latest.current = { ...latest.current, patients: current, startedAt: began, prepared: false };
      // A patient found in files whose every series is left out (a copy of stored files) and who
      // is not in the project yet is not created empty.
      const plan = current
        .filter((patient) => sends(patient) || !!existingPatient(fresh, patient.pseudonym))
        .map((patient) => ({ ...patient, form: effectiveForm(patient, fresh) }));
      const result = await runUpload(
        plan,
        run.current,
        {
          projectId: project.id,
          siteId,
          entries,
          structure,
          index: fresh,
          host,
          uidSecret: secret,
          refreshKeys: async () => {
            await queryClient.fetchQuery({ ...projectKeysQuery(project.id), staleTime: 0 });
          },
          onUploaded: async (uploaded) => {
            setJobs(await startUploadJobs(queryClient, project, manifest, uploaded));
          },
          save: keep,
          changed: keepSoon,
          storedAssets: async (seriesId) => {
            const { assets } = await queryClient.fetchQuery({
              ...seriesAssetsQuery(project.id, seriesId),
              staleTime: 0,
            });
            return assets.map(({ row, meta }) => ({ id: row.id, meta }));
          },
          nameSeries,
        },
        {
          onSeries: seriesUpdates.set,
          onPatient: (key, state, error) => patientUpdates.set(key, { state, error }),
        },
        abort.signal,
      );
      seriesUpdates.flush();
      patientUpdates.flush();
      setFailed(result.failed);
      if (result.failed > 0) {
        setPhase("stopped");
        await keep();
      } else await complete();
    } catch (error) {
      seriesUpdates.flush();
      patientUpdates.flush();
      const cancelled = isAbort(error) || abort.signal.aborted;
      if (!cancelled) setNotice({ text: uploadError(intl, error), alert: true });
      // Cancelled with no file sent: nothing to keep, back to the start.
      if (cancelled && cancelling.current && run.current.complete.size === 0) {
        await startOver();
      } else if (begun) {
        setPhase("stopped");
        await keep();
      } else {
        setHolding(true);
        setPhase("ask");
      }
    } finally {
      cancelling.current = false;
      controller.current = undefined;
      await refreshFolders(queryClient, project.id);
    }
  }

  useEffect(() => {
    if (!go) return;
    setGo(false);
    void start();
  }, [go]);

  /** The upload is over: nothing is left to resume. */
  async function complete() {
    setPhase("done");
    await forgetKept();
    if (latestOwn.current) await moveToOwnFolders();
  }

  // --- "Use my folders" -----------------------------------------------------------------------

  // An admin's upload to no folder, of files in top folders of patients.
  const tops = useMemo(
    () => (manages && scan ? topFolders(patients, files) : new Map<string, string>()),
    [manages, scan, patients, files],
  );
  const latestOwn = useRef(ownFolders);
  latestOwn.current = ownFolders;

  /** Moves the patients this upload made to the folders named after their top folders. */
  const moveToOwnFolders = () =>
    attempt(async () => {
      const listed = await freshFolders();
      const made = run.current.createdPatients();
      const placedIn = new Map<string, string>();
      try {
        for (const name of [...new Set(tops.values())].sort(byPath.compare)) {
          const keys = [...made.keys()].filter((key) => tops.get(key) === name);
          if (keys.length === 0) continue;
          const id = await folderNamed(project.id, listed, name.slice(0, 200));
          await movePatients(
            project.id,
            id,
            keys.flatMap((key) => made.get(key) ?? []),
          );
          for (const key of keys) placedIn.set(key, id);
        }
      } finally {
        setPlanPatients((previous) =>
          previous.map((patient) => {
            const folderId = placedIn.get(patient.key);
            return folderId ? { ...patient, folderId } : patient;
          }),
        );
        await refreshFolders(queryClient, project.id);
      }
    });

  /** Cancel: stops at once. With nothing sent yet the page goes back to the start. */
  const cancelling = useRef(false);
  function cancel() {
    if (running) {
      cancelling.current = true;
      controller.current?.abort();
      return;
    }
    void startOver();
  }

  async function deleteRows(rows: {
    patients?: readonly string[];
    studies?: readonly string[];
    series?: readonly string[];
  }) {
    const project_id = project.id;
    for (const series_id of rows.series ?? []) {
      unwrap(
        await api.DELETE("/v1/projects/{project_id}/series/{series_id}", {
          params: { path: { project_id, series_id } },
        }),
      );
    }
    for (const study_id of rows.studies ?? []) {
      unwrap(
        await api.DELETE("/v1/projects/{project_id}/studies/{study_id}", {
          params: { path: { project_id, study_id } },
        }),
      );
    }
    for (const patient_id of rows.patients ?? []) {
      unwrap(
        await api.DELETE("/v1/projects/{project_id}/patients/{patient_id}", {
          params: { path: { project_id, patient_id } },
        }),
      );
    }
    await refreshFolders(queryClient, project.id);
  }

  /** Runs a step that writes, one at a time; a failure says why and leaves the page as it is. */
  async function attempt(step: () => Promise<void>) {
    setBusy(true);
    try {
      await step();
    } catch (error) {
      setNotice({ text: errorMessage(intl, error), alert: true });
    } finally {
      setBusy(false);
      setDeleting(false);
    }
  }

  /** Ends a stopped upload with what it finished; half-sent series are taken back. */
  const finish = () =>
    attempt(async () => {
      await deleteRows(run.current.unfinishedRows(patients));
      const done = patients.map((patient) => ({
        ...patient,
        studies: patient.studies.map((study) => ({
          ...study,
          series: study.series.map((item) =>
            run.current.finished.has(item.key) ? item : { ...item, excluded: true },
          ),
        })),
      }));
      setPlanPatients(done);
      const uploaded = [...run.current.uploaded].filter(([key]) => !run.current.announced.has(key));
      if (uploaded.length > 0) {
        for (const [key] of uploaded) run.current.announced.add(key);
        setJobs(
          await startUploadJobs(
            queryClient,
            project,
            manifest,
            uploaded.map(([, item]) => item),
          ),
        );
      }
      setSeries(new Map([...series].filter(([, { state }]) => state !== "failed")));
      setPatientStates(new Map());
      if (run.current.finished.size > 0) await complete();
      else await startOver();
    });

  /** Deletes what this upload made in the project, then forgets it. */
  const deleteSent = () => attempt(startOver);

  /** Forgets the upload, with whatever it left in the project, and starts afresh. */
  async function startOver() {
    await deleteRows(run.current.createdRows());
    await forgetKept();
    reset();
  }

  /** Done: the next upload. */
  function more() {
    // The same DICOM Patient ID in the next upload is the same patient; a folder's name (two
    // folders called "images") may not be.
    const known = patients.filter((patient) =>
      patient.studies.some(({ series: items }) =>
        items.some((item) => item.scanned.format === "dicom" && item.scanned.patient),
      ),
    );
    setMapping((previous) => mergeMapping(previous, known));
    setFinishedIds((previous) => mergeMapping(previous, patients));
    reset();
  }

  function reset() {
    scanning.current++;
    host.dispose();
    run.current = new UploadRun();
    setStarted(false);
    setDuplicates(new Map());
    setOwnFolders(false);
    setFiles([]);
    setScan(undefined);
    setPlanPatients([]);
    setSeries(new Map());
    setPatientStates(new Map());
    setShowProblems(false);
    setHolding(false);
    setListOpen(false);
    setAsked(new Map());
    setOpenRows(new Map());
    setFailed(0);
    setJobs(undefined);
    setNotice(undefined);
    setMissingKept(undefined);
    setStartedAt(undefined);
    setSource(undefined);
    setPhase("pick");
  }

  // --- The page -------------------------------------------------------------------------------

  const counted = run.current.completeCounts();
  const completeOf = (key: string) => series.get(key)?.complete ?? counted.get(key) ?? 0;
  const progress = countFiles(patients, completeOf);
  const sent = sentSoFar(run.current);
  const copies = [...duplicates].filter(([, d]) => d.exact && !d.samePatient);
  const similar = [...duplicates].filter(([, d]) => !d.exact);
  const pseudonymsOf = (found: readonly (readonly [string, Duplicate])[]) =>
    intl.formatList([...new Set(found.map(([, { pseudonym }]) => pseudonym))], { type: "unit" });
  /** A kept upload's files are picked again before it goes on. */
  const waiting = phase === "pick" && patients.length > 0;
  /** The plan is known to need no answer: the page is about to upload. */
  const passing = asking && !unanswered && !holding;
  const reading = phase === "reading" || passing;
  const uploadedItem =
    phase === "done"
      ? patients
          .flatMap((patient) => patient.studies.flatMap(included))
          .map(({ key }) => run.current.id(`series:${key}`))[0]
      : undefined;
  const nothingNew = phase === "done" && progress.total === 0 && copies.length > 0;
  const savedIds: Mapping = mergeMapping(
    new Map([...mapping, ...finishedIds]),
    patients.filter((patient) => hasSeries(patient) || isAdded(patient)),
  );

  const heading: MessageDescriptor | undefined = waiting
    ? messages.unfinished
    : reading
      ? messages.reading
      : asking
        ? unanswered || asked.size > 0
          ? messages.asking
          : messages.ready
        : phase === "running"
          ? messages.running
          : phase === "stopped"
            ? failed > 0
              ? messages.failedSome
              : messages.stopped
            : phase === "done"
              ? nothingNew
                ? messages.nothingNew
                : messages.done
              : undefined;

  // The pressed control is gone when the page moves on, or its question is answered: the focus
  // goes to the heading.
  const title = useRef<HTMLHeadingElement>(null);
  const shownPhase = reading ? "reading" : phase;
  const shownStep = `${shownPhase} ${questions.length}`;
  const before = useRef(shownStep);
  useEffect(() => {
    if (before.current === shownStep) return;
    before.current = shownStep;
    if (document.activeElement === document.body || document.activeElement === null) {
      title.current?.focus();
    }
  }, [shownStep]);

  // Screen readers hear each step once, and the progress at every quarter only.
  const quarter = progress.total > 0 ? Math.floor((progress.done / progress.total) * 4) * 25 : 0;
  const announced =
    phase === "running" && quarter > 0
      ? intl.formatMessage(announceMessage, { percent: quarter })
      : heading
        ? intl.formatMessage(heading)
        : "";

  const pickers = (
    <div className="flex flex-wrap justify-center gap-2" data-density="comfortable">
      <FileTrigger allowsMultiple onSelect={(list) => addFiles(picked(list))}>
        <Button variant="primary" data-guide="upload-choose-files">
          <FilePlus2 aria-hidden />
          <FormattedMessage {...messages.chooseFiles} />
        </Button>
      </FileTrigger>
      <FileTrigger acceptDirectory onSelect={(list) => addFiles(picked(list))}>
        <Button data-guide="upload-choose-folder">
          <FolderOpen aria-hidden />
          <FormattedMessage {...messages.chooseFolder} />
        </Button>
      </FileTrigger>
    </div>
  );

  const newFolderName = folderWord(
    freeNumbers(1, folderWord, new Set(folders?.items.flatMap(({ name }) => name ?? [])))[0] ?? 1,
  );
  const hasFolders = !!folders && folders.items.length > 0;
  const folderField = (hasFolders || manages) && (
    <FolderField
      choice={folder}
      onChange={setFolder}
      folders={folders}
      manages={manages}
      newName={newFolderName}
    />
  );
  /** The patients this upload made, by folder: what a choice of folders came to. */
  const made = run.current.createdPatients();
  const inEach = new Map<string, number>();
  for (const { key, folderId } of patients) {
    if (folderId && made.has(key)) inEach.set(folderId, (inEach.get(folderId) ?? 0) + 1);
  }
  const ownNames = [...new Set(tops.values())].sort(byPath.compare);
  const offersOwn =
    ownNames.length > 0 &&
    (phase === "done"
      ? patients.some(({ key, folderId }) => made.has(key) && !folderId)
      : folder.kind === "none" && patients.every(({ folderId }) => !folderId));

  const addPatient = () => addPatients([addedPatient(planned)]);

  const stopButtons = (
    <>
      {sent.files > 0 ? (
        <>
          <Button onPress={() => void finish()} isDisabled={busy} data-guide="upload-finish">
            <FormattedMessage {...(failed > 0 ? messages.finish : messages.keepSent)} />
          </Button>
          <Button
            variant="ghost"
            onPress={() => setDeleting(true)}
            isDisabled={busy}
            data-guide="upload-discard"
          >
            <FormattedMessage {...messages.deleteSent} />
          </Button>
        </>
      ) : (
        <Button
          onPress={() => void attempt(startOver)}
          isDisabled={busy}
          data-guide="upload-discard"
        >
          <FormattedMessage {...messages.startOver} />
        </Button>
      )}
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 frame:overflow-y-auto">
      <p role="status" className="sr-only">
        {announced}
      </p>
      {heading && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2
            ref={title}
            tabIndex={-1}
            className="flex items-center gap-2 text-xl font-semibold outline-none"
            data-guide="upload-status"
            data-phase={waiting ? "stopped" : shownPhase}
          >
            {phase === "done" && <CircleCheck aria-hidden className="size-5 text-signal-600" />}
            <FormattedMessage {...heading} />
          </h2>
          {phase === "running" && (
            <span className="text-sm text-fg-muted">
              <FormattedMessage {...messages.keepOpen} />
            </span>
          )}
          {(reading || phase === "running") && (
            <Button className="ms-auto" onPress={cancel} data-guide="upload-cancel">
              <FormattedMessage {...messages.cancel} />
            </Button>
          )}
        </div>
      )}
      {notice && (
        <p
          role={notice.alert ? "alert" : "status"}
          className={cn("text-sm", notice.alert && "text-error-fg")}
          data-guide="upload-notice"
        >
          {notice.text}
        </p>
      )}

      {phase === "pick" && (
        <>
          {!waiting && !fixedSite && sites.length > 1 && (
            <Select
              className="w-72"
              label={intl.formatMessage(messages.site)}
              placeholder={intl.formatMessage(messages.pickSite)}
              selectedKey={siteId ?? null}
              onSelectionChange={(key) => setSiteId(typeof key === "string" ? key : undefined)}
              data-guide="upload-site"
            >
              {sites.map((site) => (
                <SelectItem key={site.id} id={site.id}>
                  {site.name}
                </SelectItem>
              ))}
            </Select>
          )}
          {!waiting && hasFolders && folderField}
          {waiting && (
            <p className="text-sm" data-guide="upload-kept">
              {source && intl.formatMessage(chooseAgainMessage, source)}
              {missingKept && <> {intl.formatMessage(keptMissingMessage, missingKept)}</>}
            </p>
          )}
          {waiting && started && progress.total > 0 && (
            <ProgressBar
              aria-label={intl.formatMessage(messages.unfinished)}
              value={progress.done}
              maxValue={progress.total}
              valueLabel={intl.formatMessage(progressMessage, progress)}
              showValue
            />
          )}
          {host.acceptsFiles ? (
            <DropZone
              aria-label={intl.formatMessage(messages.dropLabel)}
              onFiles={addFiles}
              className="min-h-72 flex-1 gap-5"
              data-guide="upload-drop"
            >
              <Upload aria-hidden className="size-8" />
              <p className="text-xl font-semibold text-fg">
                <FormattedMessage {...messages.drop} />
              </p>
              {pickers}
            </DropZone>
          ) : (
            <div className="flex flex-col items-start gap-3 text-sm" data-guide="upload-no-ingest">
              <p>
                <FormattedMessage {...messages.noIngest} />
              </p>
              <Button variant="primary" onPress={addPatient} data-guide="upload-add-patient">
                <FormattedMessage {...messages.addPatient} />
              </Button>
            </div>
          )}
          <LeftOut scan={scan} />
          {waiting ? (
            <div className="flex flex-wrap gap-2">{stopButtons}</div>
          ) : (
            host.acceptsFiles && (
              <UploadOptions
                checkFirst={checkFirst}
                onCheckFirst={setCheckFirst}
                nameSeries={nameSeries}
                onNameSeries={setNameSeries}
                onMapping={(list) => void importMapping(list)}
                onAddPatient={addPatient}
                folder={!hasFolders && folderField}
                folderChosen={!hasFolders && folder.kind !== "none"}
              />
            )
          )}
        </>
      )}

      {reading && (
        <ProgressBar
          aria-label={intl.formatMessage(messages.reading)}
          isIndeterminate={!scanProgress}
          value={scanProgress?.done ?? 0}
          maxValue={Math.max(1, scanProgress?.total ?? 1)}
          valueLabel={scanProgress && intl.formatMessage(progressMessage, scanProgress)}
          showValue
          data-guide="upload-scan-progress"
        />
      )}

      {asking && !passing && (
        <>
          <Questions
            questions={questions}
            entries={entries}
            sites={siteId ? undefined : sites}
            onSite={setSiteId}
            onAnswer={(update) => setPatients((previous) => update(previous))}
            onChooseEach={() => {
              setHolding(true);
              setListOpen(true);
            }}
          />
          {!unanswered && !listOpen && (
            <MissingDetails
              asked={asked}
              patients={patients}
              index={index}
              form={form}
              problems={problemsOf}
              showMissing={showProblems}
              onChange={(key, update) =>
                setPatients((previous) => previous.map((p) => (p.key === key ? update(p) : p)))
              }
            />
          )}
          <LeftOut scan={scan} />
          {listOpen && (
            <section aria-label={intl.formatMessage(messages.patients)}>
              <p
                className="border-b border-line pb-2 text-sm text-fg-muted"
                data-guide="upload-scan"
              >
                {intl.formatMessage(planCountsMessage, {
                  files: toUpload.reduce(
                    (sum, { scanned }) =>
                      sum + scanned.assets.reduce((n, { length }) => n + length, 0),
                    0,
                  ),
                  series: toUpload.length,
                  patients: patients.length,
                })}
              </p>
              {rows.shown.map((patient) => (
                <PatientCard
                  key={patient.key}
                  patient={patient}
                  index={index}
                  entries={entries}
                  structure={structure}
                  form={form}
                  problems={showProblems ? problemsOf(patient.key) : []}
                  open={
                    openRows.get(patient.key) ??
                    (patients.length <= OPEN_ROWS ||
                      patient.studies.some(({ series: items }) =>
                        items.some(({ unsure }) => unsure),
                      ) ||
                      (showProblems && problemsOf(patient.key).length > 0))
                  }
                  onOpenChange={(open) =>
                    setOpenRows((previous) => new Map(previous).set(patient.key, open))
                  }
                  onChange={(update) =>
                    setPatients((previous) =>
                      previous.map((p) => (p.key === patient.key ? update(p) : p)),
                    )
                  }
                  onRemove={() =>
                    setPatients((previous) => previous.filter((p) => p.key !== patient.key))
                  }
                />
              ))}
              {rows.paging && (
                <Pager
                  label={intl.formatMessage(messages.patientPages)}
                  guide="upload-plan-pager"
                  {...rows.paging}
                />
              )}
              <Button
                variant="ghost"
                className="mt-2"
                onPress={addPatient}
                data-guide="upload-add-patient"
              >
                <FormattedMessage {...messages.addPatient} />
              </Button>
            </section>
          )}
          <div
            className="sticky bottom-0 mt-auto flex flex-wrap items-center gap-2 border-t border-line bg-canvas py-3 max-lg:-bottom-6 max-lg:pb-9"
            data-density="comfortable"
          >
            {holding && (
              <Button variant="primary" onPress={confirm} data-guide="upload-start">
                <Upload aria-hidden />
                <FormattedMessage {...messages.upload} />
              </Button>
            )}
            <Button onPress={cancel} data-guide="upload-cancel">
              <FormattedMessage {...messages.cancel} />
            </Button>
            {!listOpen && (
              <Button
                variant="ghost"
                onPress={() => {
                  setHolding(true);
                  setListOpen(true);
                }}
                data-guide="upload-show-patients"
              >
                <FormattedMessage {...messages.showPatients} />
              </Button>
            )}
          </div>
        </>
      )}

      {phase === "stopped" && (
        <div className="flex flex-wrap gap-2" data-density="comfortable">
          <Button
            variant="primary"
            onPress={() => setGo(true)}
            isDisabled={busy}
            data-guide="upload-resume"
          >
            <FormattedMessage {...(failed > 0 ? messages.retry : messages.resume)} />
          </Button>
          {stopButtons}
        </div>
      )}

      {phase === "done" && (
        <div className="flex flex-col gap-3">
          {!nothingNew && (
            <p className="text-sm" data-guide="upload-done-summary">
              {intl.formatMessage(doneSummaryMessage, {
                patients: patients.filter((patient) => hasSeries(patient) || isAdded(patient))
                  .length,
                files: progress.total,
                site: siteName ?? "",
              })}
            </p>
          )}
          {inEach.size > 0 && (
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm" data-guide="upload-folders">
              {folders?.items
                .filter(({ id }) => inEach.has(id))
                .map(({ id, name }) => (
                  <li key={id} className="wrap-anywhere">
                    {intl.formatMessage(folderCountMessage, {
                      folder: name ?? "…",
                      patients: inEach.get(id) ?? 0,
                    })}
                  </li>
                ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2" data-density="comfortable">
            <Link
              to="/projects/$projectId/workspace"
              params={{ projectId: project.id }}
              search={{
                ...(uploadedItem && { item: uploadedItem }),
                ...(siteId && { site: siteId }),
              }}
              className={`${buttonClasses("primary")} focus-visible:focus-ring`}
              data-guide="upload-workspace"
            >
              <PanelsTopLeft aria-hidden />
              <FormattedMessage {...messages.workspace} />
            </Link>
            <Button onPress={more} data-guide="upload-more">
              <FormattedMessage {...messages.more} />
            </Button>
            {sent.files + sent.patients > 0 && (
              <Button
                variant="ghost"
                onPress={() => setDeleting(true)}
                isDisabled={busy}
                data-guide="upload-discard"
              >
                <FormattedMessage {...messages.deleteSent} />
              </Button>
            )}
          </div>
          {savedIds.size > 0 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
              <Button
                onPress={() => void downloadMapping(savedIds, `${project.slug}-mapping.csv`)}
                data-guide="upload-download-mapping"
              >
                <Download aria-hidden />
                <FormattedMessage {...messages.downloadMapping} />
              </Button>
              <span>
                <FormattedMessage {...messages.keepMapping} />
                {[...savedIds].some((row) => row.some(formulaLike)) && (
                  <>
                    {" "}
                    <FormattedMessage {...messages.mappingFormulas} />
                  </>
                )}
              </span>
            </div>
          )}
        </div>
      )}

      {offersOwn && phase !== "pick" && !reading && (
        <OwnFolders
          names={ownNames}
          on={ownFolders}
          onChange={setOwnFolders}
          onApply={phase === "done" ? () => void moveToOwnFolders() : undefined}
          busy={busy}
        />
      )}

      {(phase === "running" || phase === "stopped" || phase === "done") && (
        <ProgressView
          patients={patients}
          series={series}
          patientStates={patientStates}
          entries={entries}
          copies={new Set(copies.map(([key]) => key))}
          completed={(key) => counted.get(key) ?? 0}
          running={running}
        >
          {copies.length > 0 && (
            <p className="text-sm" data-guide="upload-copies">
              {intl.formatMessage(copiesMessage, {
                count: copies.length,
                pseudonyms: pseudonymsOf(copies),
              })}
            </p>
          )}
          {similar.length > 0 && (
            <p className="text-sm text-warn-fg" data-guide="upload-similar">
              {intl.formatMessage(similarMessage, { pseudonyms: pseudonymsOf(similar) })}
            </p>
          )}
          {jobs && <UploadJobs report={jobs} manifest={manifest} />}
          <LeftOut scan={scan} />
        </ProgressView>
      )}

      {deleting && (
        <Modal isOpen onOpenChange={(open) => !open && setDeleting(false)}>
          <Dialog title={intl.formatMessage(messages.deleteTitle)} role="alertdialog">
            <p className="text-sm">{intl.formatMessage(deleteBodyMessage, sent)}</p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" autoFocus onPress={() => setDeleting(false)}>
                <FormattedMessage {...messages.back} />
              </Button>
              <Button
                variant="danger"
                onPress={() => void deleteSent()}
                isPending={busy}
                data-guide="upload-discard-confirm"
              >
                <FormattedMessage {...messages.deleteSent} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
      {blocker.status === "blocked" && (
        <Modal isOpen onOpenChange={(open) => !open && blocker.reset()}>
          <Dialog title={intl.formatMessage(messages.leaveTitle)} role="alertdialog">
            <p className="text-sm">
              <FormattedMessage {...messages.leave} />
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" autoFocus onPress={() => blocker.reset()}>
                <FormattedMessage {...messages.stay} />
              </Button>
              <Button variant="danger" onPress={() => blocker.proceed()}>
                <FormattedMessage {...messages.leaveAnyway} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
    </div>
  );
}

/** What an upload sent so far: patients it made and complete files. */
function sentSoFar(run: UploadRun): { patients: number; files: number } {
  return { patients: run.createdRows().patients.length, files: run.complete.size };
}
