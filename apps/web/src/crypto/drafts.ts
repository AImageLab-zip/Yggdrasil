/**
 * The draft store: drafts that exist before any epoch key does, such as the manifest draft of a
 * project being set up, kept in the IndexedDB database `ygg-drafts` as `draft-store` small objects
 * under the draft-store key (specs/ygg1 §10.2). Only the crypto worker opens it; the page gets the
 * draft text back.
 *
 * Each draft is of a kind and belongs to a project. Kinds are kept apart where they are stored
 * (YGG1 1.3 §10.2, review finding R1-L11): the storage key is `<kind>:<project ID>`, the sealed
 * plaintext names the kind, and a reader returns only a draft of the kind it asked for. Project
 * IDs are the server's, so a kind must never be told apart by altering the ID, as the layout
 * before did (it flipped bits of the last byte); `migrate` moves those entries.
 */
import { openSmallObject, sealSmallObject, Ygg1Error } from "@yggdrasil/crypto";
import { database } from "./idb.ts";

const withStore = database("ygg-drafts", "entries", ["userId", "id"]);

const TYPE = "draft-store";

/**
 * What a draft is of:
 * - `manifest`: a project's setup draft (`wizard/draft.ts`);
 * - `basics`: the setup wizard's Basics fields (`wizard/basics.ts`);
 * - `upload`: an upload kept to resume, with its ID mapping (`upload/resume.ts`);
 * - `export-form`: the export form (`export/form.ts`);
 * - `descriptors`: processor descriptor files kept for registration
 *   (`processors/keptDescriptors.ts`);
 * - `snapshot-form`: the New snapshot form (`snapshots/form.ts`);
 * - `describe-form`: the wizard's "Describe your project" texts (`wizard/describeForm.ts`);
 * - `covers`: covered parts of pictures not on the server yet (`anonymize/store.ts`);
 * - `look-through`: the pictures of a release being looked through (`anonymize/lookThrough.ts`);
 * - `conversation`: guided project creation's conversation log (`wizard/guided/store.ts`).
 *
 * `help-form` (the in-app help's question) was withdrawn with the help assistant (2026-12-19):
 * entries a device still holds are never read again.
 */
export const DRAFT_KINDS = [
  "manifest",
  "basics",
  "upload",
  "export-form",
  "descriptors",
  "snapshot-form",
  "describe-form",
  "conversation",
  "covers",
  "look-through",
] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

/** The kinds the layout before R1-L11 stored (`migrate`). */
export const LEGACY_DRAFT_KINDS = [
  "manifest",
  "basics",
  "upload",
  "export-form",
  "descriptors",
] as const satisfies readonly DraftKind[];
type LegacyKind = (typeof LEGACY_DRAFT_KINDS)[number];

interface StoredEntry {
  readonly userId: string;
  readonly id: string;
  readonly enc: Uint8Array;
}

/** What a draft's sealed plaintext holds: its kind, then the page's text. */
interface Sealed {
  readonly kind: DraftKind;
  readonly text: string;
}

function entryId(kind: DraftKind, projectId: string): string {
  return `${kind}:${projectId}`;
}

function checkKind(kind: unknown): asserts kind is DraftKind {
  if (!DRAFT_KINDS.includes(kind as DraftKind)) throw new TypeError(`no draft kind ${kind}`);
}

/**
 * The layout before review finding R1-L11 stored each kind under the project ID with its last
 * byte XORed with a mask; the manifest draft under the project ID itself.
 */
const LEGACY_MASKS: Readonly<Record<LegacyKind, number>> = {
  manifest: 0x00,
  basics: 0xb5,
  upload: 0x71,
  "export-form": 0x5e,
  descriptors: 0x3c,
};

/** The project ID a draft of the earlier layout belonged to, from its storage ID and kind. */
function legacyProjectId(id: string, kind: LegacyKind): string {
  const last = (Number.parseInt(id.slice(-2), 16) ^ LEGACY_MASKS[kind])
    .toString(16)
    .padStart(2, "0");
  return `${id.slice(0, -2)}${last}`;
}

/**
 * The kind of a draft text of the earlier layout, from the formats the pages write, or
 * undefined. The storage ID did not say which kind it was (two kinds' IDs could collide), so the
 * text does; each page's own reader checks the format again.
 */
export function legacyKindOf(text: string): LegacyKind | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const draft = value as Record<string, unknown>;
  if (draft.format === 1 && typeof draft.manifest === "string") return "manifest";
  if (draft.format === 1 && typeof draft.fields === "object") return "basics";
  if (draft.v !== 1) return undefined;
  if (Array.isArray(draft.patients) && Array.isArray(draft.mapping)) return "upload";
  if (Array.isArray(draft.descriptors)) return "descriptors";
  if (typeof draft.worker === "string") return "export-form";
  return undefined;
}

/** The drafts of `userId`, opened with its draft-store key, by kind and project. */
export function draftStore(key: Uint8Array, userId: string) {
  let migrated: Promise<void> | undefined;

  /**
   * Moves the drafts of the earlier layout to the storage key of their kind, once per store.
   * An entry that does not open (another identity of the account wrote it) or whose kind is
   * unknown is left as it is.
   */
  function migrate(): Promise<void> {
    migrated ??= (async () => {
      const range = IDBKeyRange.bound([userId], [userId, []]);
      const entries = (await withStore("readonly", (s) => s.getAll(range))) as StoredEntry[];
      for (const entry of entries) {
        if (entry.id.includes(":")) continue;
        let text: string;
        try {
          text = new TextDecoder().decode(
            openSmallObject(key, entry.enc, { type: TYPE, objectId: entry.id }),
          );
        } catch (error) {
          if (error instanceof Ygg1Error) continue;
          throw error;
        }
        const kind = legacyKindOf(text);
        if (!kind) continue;
        const moved = seal(kind, legacyProjectId(entry.id, kind), text);
        // A draft already kept under the new layout is newer: it stays.
        await withStore("readwrite", (s) => s.add(moved)).catch(() => undefined);
        await withStore("readwrite", (s) => s.delete([userId, entry.id]));
      }
    })();
    return migrated;
  }

  function seal(kind: DraftKind, projectId: string, text: string): StoredEntry {
    const plaintext = new TextEncoder().encode(JSON.stringify({ kind, text } satisfies Sealed));
    const enc = sealSmallObject(key, plaintext, { type: TYPE, objectId: projectId });
    plaintext.fill(0);
    return { userId, id: entryId(kind, projectId), enc };
  }

  return {
    async read(kind: DraftKind, projectId: string): Promise<string | null> {
      checkKind(kind);
      await migrate();
      const entry = (await withStore("readonly", (s) =>
        s.get([userId, entryId(kind, projectId)]),
      )) as StoredEntry | undefined;
      if (!entry) return null;
      let sealed: Partial<Sealed>;
      try {
        sealed = JSON.parse(
          new TextDecoder().decode(
            openSmallObject(key, entry.enc, { type: TYPE, objectId: projectId }),
          ),
        ) as Partial<Sealed>;
      } catch (error) {
        // Written under an earlier identity of this account: there is no draft for this one.
        if (error instanceof Ygg1Error || error instanceof SyntaxError) return null;
        throw error;
      }
      // A draft of another kind is not this one (§10.2).
      if (sealed.kind !== kind || typeof sealed.text !== "string") return null;
      return sealed.text;
    },

    async write(kind: DraftKind, projectId: string, text: string): Promise<void> {
      checkKind(kind);
      await migrate();
      const entry = seal(kind, projectId, text);
      await withStore("readwrite", (s) => s.put(entry));
    },

    async remove(kind: DraftKind, projectId: string): Promise<void> {
      checkKind(kind);
      await migrate();
      await withStore("readwrite", (s) => s.delete([userId, entryId(kind, projectId)]));
    },
  };
}

export type DraftStore = ReturnType<typeof draftStore>;
