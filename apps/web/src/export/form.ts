/**
 * The New export form's state (spec §14) and its device draft: every option, text and choice
 * autosaves to the encrypted draft store (specs/ygg1 §10.2) a moment after it changes, and comes
 * back when the page opens again (CLAUDE.md's autosave invariant: no Save button). The draft
 * also names an export whose creation was interrupted (`pending`), with the worker, destination
 * and link protection the admin confirmed for it, so the page can resume it on exactly those
 * (review finding G2-M5): never on the server's row alone.
 */
import type { ExportParameters } from "@yggdrasil/specs";
import { useEffect, useRef } from "react";
import type { AnnotationStatus } from "../annotate/api.ts";
import { keyWorker } from "../crypto/keys.ts";
import type { Destination } from "./api.ts";
import type { AnnotationChoice } from "./inputs.ts";
import { type Filters, NO_FILTERS } from "./selection.ts";

export const DEFAULT_DAYS = 7;

/**
 * An export whose creation was interrupted, as this browser started it: its ID (chosen here,
 * YGG1 1.2) and what the admin confirmed. Resuming refuses a server row that names another
 * worker or destination.
 */
export interface PendingExport {
  readonly id: string;
  readonly worker: string;
  readonly destination: Destination;
  readonly protect: boolean;
  /** The process log was included (absent in drafts kept before). */
  readonly processLog?: boolean;
  /** The digest its sealed parameters state of the boxes it applies; absent: none. */
  readonly covers?: string;
}

export interface ExportForm {
  readonly v: 1;
  /** The export worker's registration ID. */
  readonly worker: string;
  readonly destination: Destination;
  readonly days: number;
  /** Protect the link with a code downloads must send (host destination). */
  readonly protectLink: boolean;
  readonly formats: readonly string[];
  readonly names: "ids" | "pseudonyms";
  /**
   * Shape tables also list tracked shapes on the video frames between and after their keyframes
   * (`trackFrames`); absent in forms kept before: keyframes only.
   */
  readonly trackFrames?: boolean;
  readonly title: string;
  readonly summary: string;
  readonly notes: string;
  readonly includeProtocol: boolean;
  readonly licenceName: string;
  readonly licenceSpdx: string;
  readonly licenceUrl: string;
  /** Tasks taken, each with its labels (`null`: every label). */
  readonly tasks: Readonly<Record<string, readonly string[] | null>>;
  /** Statuses taken; `null`: every status. */
  readonly statuses: readonly AnnotationStatus[] | null;
  /** Archived annotations of the tasks taken too; absent in forms kept before. */
  readonly archived?: boolean;
  /** The readers' process log too (spec §12); absent in forms kept before: not taken. */
  readonly processLog?: boolean;
  /**
   * What the release takes when no snapshot is chosen: every patient (`everything`, the
   * default), or the rows of `chosen` (`selection`).
   */
  readonly scope: "everything" | "selection";
  /** Chosen patient, study and series IDs (with `scope` `selection`). */
  readonly chosen: readonly string[];
  readonly filters: Filters;
  /** A draft export whose creation was interrupted. */
  readonly pending: PendingExport | null;
  /** A dataset snapshot to export instead of the selection; absent in older forms. */
  readonly snapshot?: string | null;
}

export const EMPTY_FORM: ExportForm = {
  v: 1,
  worker: "",
  destination: "host",
  days: DEFAULT_DAYS,
  protectLink: false,
  formats: ["ygg-native", "tables-csv", "nifti-labelmaps"],
  names: "ids",
  title: "",
  summary: "",
  notes: "",
  includeProtocol: false,
  licenceName: "",
  licenceSpdx: "",
  licenceUrl: "",
  tasks: {},
  statuses: null,
  scope: "everything",
  chosen: [],
  filters: NO_FILTERS,
  pending: null,
  snapshot: null,
};

/** A stored draft, read leniently: unknown or broken fields fall back to the empty form's. */
export function decodeForm(text: string | null): ExportForm | null {
  if (!text) return null;
  try {
    const stored = JSON.parse(text) as Partial<ExportForm>;
    if (stored.v !== 1) return null;
    return {
      ...EMPTY_FORM,
      ...stored,
      filters: { ...NO_FILTERS, ...(stored.filters ?? {}) },
      pending: pendingOf(stored.pending),
      snapshot: typeof stored.snapshot === "string" ? stored.snapshot : null,
      // A form kept before the choice existed meant its rows.
      scope:
        stored.scope === "everything" || stored.scope === "selection"
          ? stored.scope
          : (stored.chosen?.length ?? 0) > 0
            ? "selection"
            : "everything",
    };
  } catch {
    return null;
  }
}

/**
 * A stored pending export, or null. A draft kept before the worker and destination were kept
 * with it (a bare ID) names nothing this browser can check, so it is dropped: the server deletes
 * a draft not started within a day.
 */
function pendingOf(value: unknown): PendingExport | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, worker, destination, protect, processLog, covers } = value as Record<string, unknown>;
  if (typeof id !== "string" || typeof worker !== "string") return null;
  if (destination !== "host" && destination !== "worker") return null;
  return {
    id,
    worker,
    destination,
    protect: protect === true,
    ...(typeof processLog === "boolean" && { processLog }),
    ...(typeof covers === "string" && { covers }),
  };
}

export async function loadForm(projectId: string): Promise<ExportForm | null> {
  return decodeForm(await keyWorker().loadDraft("export-form", projectId));
}

const DELAY_MS = 250;

/**
 * Keeps `form` in the device draft 250 ms after each change, and at once when the page is
 * hidden. Nothing is written until `ready` (the stored draft was read).
 */
export function useFormAutosave(projectId: string, form: ExportForm, ready: boolean): void {
  const latest = useRef(form);
  latest.current = form;
  useEffect(() => {
    if (!ready) return;
    const write = () =>
      void keyWorker()
        .saveDraft("export-form", projectId, JSON.stringify(latest.current))
        .catch(() => undefined);
    const timer = window.setTimeout(write, DELAY_MS);
    window.addEventListener("pagehide", write);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", write);
    };
  }, [projectId, form, ready]);
}

/** What the export takes of the annotations. */
export function choiceOf(form: ExportForm): AnnotationChoice {
  return {
    tasks: Object.entries(form.tasks).map(([task, labels]) => ({ task, labels })),
    statuses: form.statuses,
    ...(form.archived && { archived: true }),
  };
}

const trimmed = (text: string) => text.trim() || undefined;

/**
 * The export's parameters (`specs/export/parameters-v1`), with the protocol when taken and the
 * opened manifest texts the worker needs (`texts`, by `EncryptedText` ID).
 */
export function parametersOf(
  form: ExportForm,
  protocol: string | null,
  texts: Readonly<Record<string, string>> = {},
): ExportParameters {
  const tasks = Object.entries(form.tasks).map(([task, labels]) =>
    labels === null ? { task } : { task, labels: [...labels] },
  );
  const card = {
    title: trimmed(form.title),
    summary: trimmed(form.summary),
    notes: trimmed(form.notes),
    protocol: form.includeProtocol && protocol?.trim() ? protocol : undefined,
  };
  const licenceName = trimmed(form.licenceName);
  return {
    formats: [...form.formats] as [string, ...string[]],
    names: form.names,
    // Sent only when asked: a worker that predates it refuses the parameter.
    ...(form.trackFrames === true &&
      form.formats.some((format) => format.startsWith("tables-")) && { trackFrames: true }),
    ...(tasks.length > 0 && { tasks }),
    ...(form.statuses !== null && { statuses: [...form.statuses] }),
    ...(licenceName && {
      licence: {
        name: licenceName,
        ...(trimmed(form.licenceSpdx) && { spdx: form.licenceSpdx.trim() }),
        ...(trimmed(form.licenceUrl) && { url: form.licenceUrl.trim() }),
      },
    }),
    ...(Object.values(card).some((v) => v !== undefined) && {
      card: Object.fromEntries(Object.entries(card).filter(([, v]) => v !== undefined)),
    }),
    ...(Object.keys(texts).length > 0 && { texts: { ...texts } }),
  };
}
