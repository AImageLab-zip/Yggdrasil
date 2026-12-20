/**
 * An outline in progress drawn with the outline tool (spec §12): a click places a corner and a
 * drag traces, mixed in one outline. A traced stretch joins simplified as a redraw stroke does
 * (`simplify` at `REDRAW_TOLERANCE` image pixels), so the finished outline has about the density
 * of a clicked or imported one and stays editable. The outline remembers which of its points were
 * traced (`TracedStretch`), because a trace is one gesture: Backspace takes it back whole, as it
 * takes back one corner.
 *
 * Pure: the overlay turns the pointer into world positions and decides what closes the outline.
 */
import type { TracedStretch } from "@yggdrasil/viewer-shell";

/** A shape in progress's points and the stretches of them that were traced. */
export interface Outline<T> {
  readonly vertices: readonly T[];
  readonly traced: readonly TracedStretch[];
}

/** The outline with the traced points `stretch` after its last vertex, as one stretch. */
export function withStretch<T>(outline: Outline<T>, stretch: readonly T[]): Outline<T> {
  if (stretch.length === 0) return outline;
  const from = outline.vertices.length;
  return {
    vertices: [...outline.vertices, ...stretch],
    traced: [...outline.traced, [from, from + stretch.length]],
  };
}

/** The outline with a clicked corner after its last vertex. */
export function withCorner<T>(outline: Outline<T>, corner: T): Outline<T> {
  return { vertices: [...outline.vertices, corner], traced: outline.traced };
}

/**
 * The outline one step back (Backspace): without its last traced stretch when that ends it, else
 * without its last corner.
 */
export function stepBack<T>(outline: Outline<T>): Outline<T> {
  const { vertices, traced } = outline;
  const last = traced.at(-1);
  if (last && last[1] >= vertices.length) {
    return { vertices: vertices.slice(0, last[0]), traced: traced.slice(0, -1) };
  }
  return { vertices: vertices.slice(0, -1), traced };
}
