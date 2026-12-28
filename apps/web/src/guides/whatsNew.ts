/**
 * The "what's new" tours shown after an upgrade (spec §12). Append an entry when a release changes
 * something members should know; never reorder or remove entries, since readers' devices remember
 * the last one they saw by ID. A reader's first visit records the latest entry without showing it.
 */
import type { Tour } from "@yggdrasil/specs";
import { TOURS } from "./tours.ts";

export interface WhatsNew {
  /** Stable ID, unique in the list. */
  readonly id: string;
  readonly tour: Tour;
}

export const WHATS_NEW: readonly WhatsNew[] = [
  { id: "guides", tour: TOURS["whats-new.guides"] },
  // Phase 1b: autosave, region tasks, signed processor outputs, exports and the rest.
  { id: "phase-1b", tour: TOURS["whats-new.phase-1b"] },
  // The installation's processor catalog and its institution's name.
  { id: "catalog", tour: TOURS["whats-new.catalog"] },
  // Several readers per item, independent opinions and consensus.
  { id: "readers", tour: TOURS["whats-new.readers"] },
  // The statistics page.
  { id: "statistics", tour: TOURS["whats-new.statistics"] },
  // Manifest edits migrate or archive what annotations use; the Archive page.
  { id: "migration", tour: TOURS["whats-new.migration"] },
  // Dataset snapshots.
  { id: "snapshots", tour: TOURS["whats-new.snapshots"] },
  // Annotation signatures.
  { id: "signatures", tour: TOURS["whats-new.signatures"] },
  // Review gave way to correction.
  { id: "correction", tour: TOURS["whats-new.correction"] },
  // Folders of patients: who reads what.
  { id: "folders", tour: TOURS["whats-new.folders"] },
  // The project set-up lists everything that can be chosen.
  { id: "setup-lists", tour: TOURS["whats-new.setup-lists"] },
];
