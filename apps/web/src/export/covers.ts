/**
 * The covered parts of a release's pictures (spec §7, `specs/annotation/covers-v1.md`): each box on
 * a file the release holds is granted with it, and the sealed parameters state how many there are
 * and their digest, so that a server that keeps one back, or gives an older one, fails the release.
 */
import type { ExportParameters } from "@yggdrasil/specs";
import { type CoverRow, type OpenedCovers, openProjectCovers } from "../anonymize/data.ts";
import { fromBase64 } from "../crypto/keys.ts";
import { sha256 } from "../processors/descriptor.ts";
import type { ExportInput, ExportScope } from "./inputs.ts";

/** A person's box did not open or verify: what to black out is not known, so nothing leaves. */
export class CoversUnreadable extends Error {
  constructor(readonly count: number) {
    super(`${count} covered parts of these pictures could not be read`);
    this.name = "CoversUnreadable";
  }
}

/** The boxes changed since an interrupted release sealed how many there are. */
export class CoversChanged extends Error {
  constructor() {
    super("covered parts of these pictures changed since the release was begun");
    this.name = "CoversChanged";
  }
}

export interface CoverInput extends Omit<ExportInput, "kind"> {
  readonly kind: "cover";
  readonly revision: number;
}

/** The boxes a release of `scope` applies, each opened and its author's signature verified. */
export async function collectCovers(
  projectId: string,
  scope: Pick<ExportScope, "inputs">,
  open: (projectId: string) => Promise<OpenedCovers> = openProjectCovers,
): Promise<CoverInput[]> {
  const { rows, unread } = await open(projectId);
  const held = new Set(scope.inputs.map(({ kind, ref }) => `${kind}:${ref.id}`));
  const taken = rows.filter(({ target, seriesId }) =>
    held.has(target.kind === "asset" ? `asset:${target.id}` : `series:${seriesId}`),
  );
  const lost = taken.filter(({ id }) => unread.has(id)).length;
  if (lost > 0) throw new CoversUnreadable(lost);
  return taken.map((row) => ({
    kind: "cover",
    ref: {
      id: row.id,
      epoch: row.payload.epoch,
      keyMode: row.payload.keyMode,
      ...(row.payload.sealedKey && { sealedKey: fromBase64(row.payload.sealedKey) }),
    },
    revision: row.revision,
  }));
}

/** SHA-256 over the covers in ID order: each one's ID (16 bytes) and revision (4, big-endian). */
export async function coversDigest(covers: readonly CoverInput[]): Promise<string> {
  const sorted = [...covers].sort((a, b) => (a.ref.id < b.ref.id ? -1 : 1));
  const bytes = new Uint8Array(sorted.length * 20);
  const view = new DataView(bytes.buffer);
  sorted.forEach(({ ref, revision }, n) => {
    const hex = ref.id.replaceAll("-", "");
    for (let at = 0; at < 16; at++) {
      bytes[n * 20 + at] = Number.parseInt(hex.slice(at * 2, at * 2 + 2), 16);
    }
    view.setUint32(n * 20 + 16, revision);
  });
  return Array.from(await sha256(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What the sealed parameters say of the covered parts; nothing where no picture has one. */
export async function coversParameter(
  covers: readonly CoverInput[],
  apply: boolean,
): Promise<Pick<ExportParameters, "covers">> {
  if (covers.length === 0) return {};
  if (!apply) return { covers: { apply: false } };
  return { covers: { apply: true, count: covers.length, sha256: await coversDigest(covers) } };
}
