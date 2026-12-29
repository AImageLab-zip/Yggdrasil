/**
 * What the reader covers, on its way to the server: every box drawn, moved or removed is written at
 * once, tried again when it fails, and kept in an encrypted device draft until the server has it
 * (CLAUDE.md's autosave invariant). One per open project; the workspace merges it over what the
 * server lists, so a box is black from the moment it is drawn.
 */
import type { CoverBox } from "@yggdrasil/cornerstone/covers";
import type { AnnotationPayload } from "@yggdrasil/specs";
import { ApiError } from "../api/client.ts";
import type { Keeper } from "../autosave.ts";
import { keyWorker } from "../crypto/keys.ts";
import {
  type Cover,
  type CoverRow,
  createCover,
  currentCover,
  removeCover,
  reviseCover,
} from "./data.ts";

/** One box of this reader's with something the server does not have yet. */
export interface PendingCover {
  readonly id: string;
  readonly seriesId: string;
  readonly target: CoverRow["target"];
  readonly derivedFrom: readonly string[];
  /** What the reader wants: the box's payload, or null to remove it. */
  readonly want: AnnotationPayload | null;
  readonly box: CoverBox | null;
  /** The server's row, once it has one. */
  readonly row: CoverRow | null;
  /** The last try failed; it is tried again by itself unless the server refused it. */
  readonly failed: "retrying" | "refused" | null;
}

interface Snapshot {
  readonly pending: ReadonlyMap<string, PendingCover>;
}

const RETRY_MS = [1_000, 3_000, 10_000, 30_000];

/** What the store writes with: the API, or a test's. */
export interface CoverIo {
  readonly create: typeof createCover;
  readonly revise: typeof reviseCover;
  readonly remove: typeof removeCover;
  /** The box as the server has it now; undefined when it has none. */
  readonly current: typeof currentCover;
  readonly save: (text: string) => Promise<unknown>;
  readonly load: () => Promise<string | null>;
}

const serverIo = (projectId: string): CoverIo => ({
  create: createCover,
  revise: reviseCover,
  remove: removeCover,
  current: currentCover,
  save: (text) => keyWorker().saveDraft("covers", projectId, text),
  load: () => keyWorker().loadDraft("covers", projectId),
});

/** Whether trying again may help: no connection, or the server's own trouble. */
const passing = (error: unknown) =>
  !(error instanceof ApiError) ||
  error.status >= 500 ||
  error.status === 429 ||
  error.status === 401;

/** The server has this box already, or further than this page knew. */
const outdated = (error: unknown) =>
  error instanceof ApiError && (error.slug === "revision-conflict" || error.slug === "id-taken");

/** Boxes drawn, moved or removed on this device that the server does not have. */
export class CoversUnsaved extends Error {
  constructor(readonly count: number) {
    super(`${count} changes to covered parts are not on the server`);
    this.name = "CoversUnsaved";
  }
}

export class CoverStore implements Keeper {
  private state: Snapshot = { pending: new Map() };
  private readonly listeners = new Set<() => void>();
  private readonly running = new Set<string>();
  private readonly tries = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private resumed: Promise<void> | undefined;
  private closed = false;
  private kept: Promise<unknown> = Promise.resolve();
  private unkeptNow = false;

  constructor(
    private readonly projectId: string,
    /** Something reached the server: what was listed is out of date. */
    private readonly onSaved: () => void | Promise<void>,
    private readonly io: CoverIo = serverIo(projectId),
  ) {}

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getSnapshot = () => this.state;

  /** Takes up what an earlier visit left on this device. */
  resume(): Promise<void> {
    // Once: read again later, the draft could bring back what the server has got past since.
    this.resumed ??= this.takeUp();
    return this.resumed;
  }

  private async takeUp(): Promise<void> {
    const text = await this.io.load().catch(() => null);
    if (!text || this.closed) return;
    let stored: PendingCover[];
    try {
      stored = JSON.parse(text) as PendingCover[];
    } catch {
      return;
    }
    for (const entry of stored) {
      if (this.state.pending.has(entry.id)) continue;
      this.set({ ...entry, failed: null });
      void this.run(entry.id);
    }
  }

  /** Draws or moves a box; `row` is the server's when it has it. */
  put(
    entry: Pick<PendingCover, "id" | "seriesId" | "target" | "derivedFrom"> & {
      readonly want: AnnotationPayload;
      readonly box: CoverBox;
      readonly row?: CoverRow | undefined;
    },
  ): void {
    const before = this.state.pending.get(entry.id);
    this.set({ ...entry, row: before?.row ?? entry.row ?? null, failed: null });
    void this.run(entry.id);
  }

  remove(cover: Pick<PendingCover, "id" | "seriesId" | "target">, row: CoverRow | undefined): void {
    const before = this.state.pending.get(cover.id);
    this.set({
      id: cover.id,
      seriesId: cover.seriesId,
      target: cover.target,
      derivedFrom: [],
      want: null,
      box: null,
      row: before?.row ?? row ?? null,
      failed: null,
    });
    void this.run(cover.id);
  }

  /** Drops a change the server refused: the picture shows what the server has. */
  forget(id: string): void {
    this.clear(id);
  }

  private async run(id: string): Promise<void> {
    if (this.running.has(id) || this.closed) return;
    this.running.add(id);
    clearTimeout(this.timers.get(id));
    try {
      for (;;) {
        const entry = this.state.pending.get(id);
        if (!entry) return;
        const { want, row, target, derivedFrom } = entry;
        if (want === null) {
          if (row) await this.gone(id);
          if (this.state.pending.get(id)?.want === null) {
            this.clear(id);
            await this.onSaved();
            return;
          }
          // Brought back meanwhile (undo): as a new row it cannot be; the server keeps IDs.
          continue;
        }
        const saved = await (row
          ? this.io.revise(this.projectId, row, want)
          : this.io.create(this.projectId, id, target, want, derivedFrom)
        ).catch(async (error) => {
          if (!outdated(error)) throw error;
          // It got there before (a page closed on the answer), or from another tab of theirs.
          const there = await this.io.current(this.projectId, entry.seriesId, id);
          if (!there) throw error;
          if (JSON.stringify(there.box) === JSON.stringify(entry.box)) return there.row;
          return this.io.revise(this.projectId, there.row, want);
        });
        const now = this.state.pending.get(id);
        if (!now) return;
        this.tries.delete(id);
        if (now.want === want) {
          // The list first, so the box never blinks between the two.
          await this.onSaved();
          if (this.state.pending.get(id)?.want === want) {
            this.clear(id);
            return;
          }
        }
        this.set({ ...(this.state.pending.get(id) ?? now), row: saved, failed: null });
      }
    } catch (error) {
      const entry = this.state.pending.get(id);
      if (!entry || this.closed) return;
      if (!passing(error)) {
        console.warn("A covered part was refused", error);
        this.set({ ...entry, failed: "refused" });
        return;
      }
      const tried = this.tries.get(id) ?? 0;
      this.tries.set(id, tried + 1);
      this.set({ ...entry, failed: "retrying" });
      this.timers.set(
        id,
        setTimeout(() => void this.run(id), RETRY_MS[Math.min(tried, RETRY_MS.length - 1)]),
      );
    } finally {
      this.running.delete(id);
    }
  }

  /** Removes the server's row; one already gone is gone. */
  private async gone(id: string): Promise<void> {
    try {
      await this.io.remove(this.projectId, id);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }

  private set(entry: PendingCover): void {
    const pending = new Map(this.state.pending);
    pending.set(entry.id, entry);
    this.commit(pending);
  }

  private clear(id: string): void {
    if (!this.state.pending.has(id)) return;
    const pending = new Map(this.state.pending);
    pending.delete(id);
    this.commit(pending);
  }

  private commit(pending: ReadonlyMap<string, PendingCover>): void {
    this.state = { pending };
    for (const listener of this.listeners) listener();
    this.flushLocal();
  }

  /**
   * Resolves once the server has every change of this reader's to a picture's boxes (all pictures'
   * without one). Rejects when one cannot get there now: the box is black on this device alone, so
   * nobody may call the picture checked, or release it, on the strength of it.
   */
  settled(seriesId?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const look = (): boolean => {
        const left = [...this.state.pending.values()].filter(
          (entry) => seriesId === undefined || entry.seriesId === seriesId,
        );
        if (left.length > 0 && !this.closed && !left.some(({ failed }) => failed)) return false;
        if (left.length === 0) resolve();
        else reject(new CoversUnsaved(left.length));
        return true;
      };
      if (look()) return;
      const stop = this.subscribe(() => {
        if (look()) stop();
      });
    });
  }

  // --- Keeper ---

  flushLocal(): void {
    if (this.closed) return;
    const text = JSON.stringify([...this.state.pending.values()]);
    this.unkeptNow = true;
    this.kept = this.kept
      .then(() => this.io.save(text))
      .then(
        (ok) => {
          this.unkeptNow = ok === false;
          return ok;
        },
        () => false,
      );
  }

  keepLocal(): Promise<unknown> {
    return this.kept;
  }

  unkept(): boolean {
    return this.unkeptNow && this.state.pending.size > 0;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
  }

  async flush(): Promise<void> {
    await Promise.all([...this.state.pending.keys()].map((id) => this.run(id)));
  }

  retryNow(): void {
    this.tries.clear();
    for (const entry of [...this.state.pending.values()]) {
      if (entry.failed && !this.running.has(entry.id)) this.set({ ...entry, failed: null });
    }
    void this.flush();
  }
}

/** The server's covers of a picture with this reader's changes over them. */
export function merged(
  covers: readonly Cover[],
  pending: ReadonlyMap<string, PendingCover>,
  seriesId: string,
): readonly (Cover | PendingCover)[] {
  const here = [...pending.values()].filter((entry) => entry.seriesId === seriesId);
  if (here.length === 0) return covers;
  const changed = new Map(here.map((entry) => [entry.id, entry]));
  return [
    ...covers.flatMap((cover): (Cover | PendingCover)[] => {
      const entry = changed.get(cover.row.id);
      changed.delete(cover.row.id);
      return entry ? (entry.want ? [entry] : []) : [cover];
    }),
    ...[...changed.values()].filter((entry) => entry.want !== null),
  ];
}

export const isPending = (cover: Cover | PendingCover): cover is PendingCover => "want" in cover;

export const boxOfCover = (cover: Cover | PendingCover): CoverBox | null => cover.box;
