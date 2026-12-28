/**
 * Looking through a release's pictures before it is shared (spec §7): the release page says which
 * they are, the Workspace goes through them alone (`?look=release`) and comes back. The list is IDs
 * only, kept in an encrypted device draft so that a reload goes on.
 */
import { useEffect, useState } from "react";
import { keyWorker } from "../crypto/keys.ts";

const lists = new Map<string, readonly string[]>();

export async function startLookThrough(projectId: string, series: readonly string[]) {
  lists.set(projectId, [...series]);
  await keyWorker()
    .saveDraft("look-through", projectId, JSON.stringify(series))
    .catch(() => undefined);
}

/** The pictures of the release looked through; null when none is, undefined while it is read. */
export function useLookThrough(
  projectId: string,
  on: boolean,
): ReadonlySet<string> | null | undefined {
  const [list, setList] = useState<ReadonlySet<string> | null | undefined>(() => {
    const known = lists.get(projectId);
    return known && new Set(known);
  });
  useEffect(() => {
    if (!on || list !== undefined) return;
    let live = true;
    keyWorker()
      .loadDraft("look-through", projectId)
      .then((text) => {
        const ids = text ? (JSON.parse(text) as string[]) : null;
        if (ids) lists.set(projectId, ids);
        if (live) setList(ids && new Set(ids));
      })
      .catch(() => live && setList(null));
    return () => {
      live = false;
    };
  }, [projectId, on, list]);
  return on ? list : null;
}
