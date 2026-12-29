import type { QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useAutosave } from "../autosave.ts";
import { onLock } from "../crypto/keys.ts";
import { refreshCovers } from "./data.ts";
import { CoverStore } from "./store.ts";

/** One store per project for the page's life, so what is on its way survives a change of page. */
const stores = new Map<string, CoverStore>();
onLock(() => {
  for (const store of stores.values()) store.close();
  stores.clear();
});

export function coverStore(client: QueryClient, projectId: string): CoverStore {
  let store = stores.get(projectId);
  if (!store) {
    store = new CoverStore(projectId, () => refreshCovers(client, projectId));
    stores.set(projectId, store);
    void store.resume();
  }
  return store;
}

/** Waits for the boxes of this device, an earlier visit's too; rejects while one is not saved. */
export async function coversSaved(client: QueryClient, projectId: string): Promise<void> {
  const store = coverStore(client, projectId);
  await store.resume();
  store.retryNow();
  await store.settled();
}

/** The project's store, tied to the page's and the keys' life while the workspace is open. */
export function useCoverStore(client: QueryClient, projectId: string): CoverStore {
  const [store] = useState(() => coverStore(client, projectId));
  useAutosave([store]);
  // Boxes an earlier visit could not send go now.
  useEffect(() => store.retryNow(), [store]);
  return store;
}
