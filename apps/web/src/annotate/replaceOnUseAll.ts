/**
 * What "Use all" on another reader's work replaces in the reader's own working copy of an image.
 *
 * Taking a reader's whole set over makes it the starting point: it stands in for what the reader
 * had on screen for the same structures (teeth, lesions...), instead of being drawn on top of it.
 * For each shape taken over, of a task on a target:
 *
 * - the ground truth it stands for gives way (named in its `derivedFrom`, so no longer drawn):
 *   the ground truth its whole derivation chain goes back to (the author may have built on a
 *   third reader's copy of it, or on the reader's own), and the ground truth with its label;
 * - the reader's own shapes for the same structure are deleted: those in that chain, those
 *   built on the same sources, and those with its label. Copies the reader already took from
 *   the same author stay.
 *
 * The ground truth itself never changes: only the reader's copy does.
 */

/** An annotation as "Use all" sees it: a loaded one, or one taken over. */
export interface Source {
  readonly id: string;
  readonly taskId: string;
  readonly targetId: string;
  readonly label: string | undefined;
  readonly derivedFrom: readonly string[];
  readonly groundTruth: boolean;
}

/** One of the reader's live shapes. */
export interface OwnShape {
  readonly key: string;
  /** Its annotation's ID, and its saved one's when that differs. */
  readonly ids: readonly string[];
  readonly taskId: string;
  readonly targetId: string;
  readonly label: string | undefined;
  readonly derivedFrom: readonly string[];
}

export interface Replacement {
  /** Per source taken over, by ID: its `derivedFrom` (the source, then the ground truth). */
  readonly derivedFrom: ReadonlyMap<string, readonly string[]>;
  /** The reader's shapes (slot keys) to delete. */
  readonly removed: readonly string[];
}

/**
 * @param sources the author's shapes being taken over
 * @param known every annotation loaded for the item (to follow derivation chains)
 * @param authored IDs of every annotation of the author's (their copies the reader keeps)
 * @param own the reader's live shapes
 */
export function replaceOnUseAll(
  sources: readonly Source[],
  known: readonly Source[],
  authored: ReadonlySet<string>,
  own: readonly OwnShape[],
): Replacement {
  const byId = new Map(known.map((item) => [item.id, item]));
  for (const item of sources) byId.set(item.id, item);
  const scope = (item: { taskId: string; targetId: string }) => `${item.taskId}|${item.targetId}`;

  // Everything a source was derived from, at any depth.
  const chainOf = (source: Source): Set<string> => {
    const seen = new Set<string>();
    const queue = [...source.derivedFrom];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
      if (seen.has(id) || id === source.id) continue;
      seen.add(id);
      queue.push(...(byId.get(id)?.derivedFrom ?? []));
    }
    return seen;
  };
  const truths = known.filter((item) => item.groundTruth);

  const derivedFrom = new Map<string, string[]>();
  const removed = new Set<string>();
  for (const source of sources) {
    const chain = chainOf(source);
    const truth = new Set(
      truths
        .filter(
          (item) =>
            scope(item) === scope(source) &&
            (chain.has(item.id) || (source.label !== undefined && item.label === source.label)),
        )
        .map(({ id }) => id),
    );
    const replaced = new Set([...chain, ...truth]);
    for (const shape of own) {
      if (removed.has(shape.key) || scope(shape) !== scope(source)) continue;
      if (shape.derivedFrom.some((id) => authored.has(id))) continue;
      const same =
        shape.ids.some((id) => replaced.has(id)) ||
        shape.derivedFrom.some((id) => replaced.has(id)) ||
        (source.label !== undefined && shape.label === source.label);
      if (!same) continue;
      removed.add(shape.key);
      // The ground truth it stood for stays out of sight: the new shape stands for it now.
      for (const id of shape.derivedFrom) if (byId.get(id)?.groundTruth) truth.add(id);
    }
    derivedFrom.set(source.id, [source.id, ...[...truth].filter((id) => id !== source.id)]);
  }
  return { derivedFrom, removed: [...removed] };
}
