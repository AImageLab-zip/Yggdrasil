/**
 * Whether a recorded consensus still holds, from plaintext columns only: the consensus card, the
 * worklist's "Needs consensus" marks and "Next to adjudicate" all ask here.
 */
import type { Schemas } from "../api/client.ts";

type Row = Pick<
  Schemas["AnnotationOut"],
  "id" | "provenance" | "modified" | "updatedAt" | "published"
>;

/**
 * Whether the consensus' current revision is an admin's pick of one opinion. The row's rule does
 * not say: it is the first revision's, and a pick may have replaced a computed consensus since.
 */
export const isPick = (consensus: Pick<Row, "provenance">): boolean =>
  consensus.provenance.method === "manual";

/**
 * Whether `consensus` still holds for `opinions` as they are now. A computed one names every
 * opinion: one added, removed or revised since makes it out of date. A pick names the one it
 * takes, and holds while none was added or changed after it.
 */
export function consensusCurrent(
  consensus: Pick<Row, "provenance" | "modified">,
  opinions: readonly Row[],
): boolean {
  const inputs = new Set(consensus.provenance.derivedFrom);
  const named = opinions.filter(({ id }) => inputs.has(id));
  if (named.length !== inputs.size) return false;
  if (!isPick(consensus) && named.length !== opinions.length) return false;
  const made = Date.parse(consensus.modified);
  return opinions.every((row) => {
    // A draft submitted later keeps its revision's time: only the row's own says it was added
    // (publishing an annotation moves that one too, and changes no opinion).
    const changed = inputs.has(row.id) || row.published ? row.modified : row.updatedAt;
    return Date.parse(changed) <= made;
  });
}
