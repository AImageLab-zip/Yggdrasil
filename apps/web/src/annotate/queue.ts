/**
 * "Next item" over the reader's queue (spec §12). The server gives the item after a place
 * (`after`); here the walk goes round: past the last item it starts over, so items left undone
 * come back in turn, and never the one on screen while another needs the reader.
 */
import type { NextItem } from "./api.ts";

/** Asks the server for the item after `after` (the first, without it). */
export type AskNext = (after: string | undefined, optional: boolean) => Promise<NextItem | null>;

export interface QueueStep {
  /** The item to open, if any. */
  readonly item: NextItem | null;
  /** Nothing to open, but the item on screen still needs the reader. */
  readonly onlyHere: boolean;
}

/** A place in the queue: the `after` of an item it opened. */
export interface QueuePlace {
  readonly after: string;
  /** The item was optional work: nothing required was left. */
  readonly optional: boolean;
}

/**
 * The next item after `place` that is not on screen (`onScreen`): required work, round the whole
 * queue; then, once nothing required is left, the optional work from its start, once.
 */
export async function nextStep(
  ask: AskNext,
  place: QueuePlace | undefined,
  onScreen: (item: NextItem) => boolean,
): Promise<QueueStep> {
  let here = false;
  const from = async (start: string | undefined, optional: boolean) => {
    let item = await ask(start, optional);
    while (item && onScreen(item)) {
      here = true;
      item = await ask(item.after, optional);
    }
    return item;
  };
  const required =
    (await from(place?.after, false)) ?? (place ? await from(undefined, false) : null);
  if (required || here) return { item: required, onlyHere: !required };
  const optional = await from(place?.optional ? place.after : undefined, true);
  return { item: optional, onlyHere: false };
}

/**
 * The queue's places by the screen they opened (`screenKey`), the latest last. "Next item" goes on
 * from the place of the item on screen, or, on an item opened another way, from the latest.
 */
export type QueuePlaces = ReadonlyMap<string, QueuePlace>;

/** What is on screen: the item and image of the address, and the second reading's target. */
export const screenKey = (item?: string, asset?: string, repeat?: string): string =>
  [item, asset, repeat].map((id) => id ?? "").join("|");

export function placed(places: QueuePlaces, screen: string, item: NextItem): QueuePlaces {
  const next = new Map(places);
  next.delete(screen);
  return next.set(screen, { after: item.after, optional: item.optional === true });
}

export const placeOf = (places: QueuePlaces, screen: string): QueuePlace | undefined =>
  places.get(screen) ?? [...places.values()].at(-1);
