import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { meQuery } from "../auth/session.ts";
import {
  type KeyStatus,
  keyStatusQuery,
  keysQuery,
  keyWorker,
  mayAutoUnlock,
  type StoredBundle,
  setKeyStatus,
} from "../crypto/keys.ts";

/** The attempt in progress, shared by the unlock screen and the account pages. */
let inFlight: { userId: string; result: Promise<KeyStatus | null> } | undefined;

/**
 * Unlocks `bundle` with this browser's device key, without asking. Null when it holds none or that
 * fails. A call during another one shares its answer rather than unlocking twice. The worker does
 * the unlocking; nothing here touches a key.
 */
export function tryAutoUnlock(bundle: StoredBundle): Promise<KeyStatus | null> {
  if (inFlight?.userId === bundle.userId) return inFlight.result;
  const result = attempt(bundle).finally(() => {
    if (inFlight?.result === result) inFlight = undefined;
  });
  inFlight = { userId: bundle.userId, result };
  return result;
}

async function attempt(bundle: StoredBundle): Promise<KeyStatus | null> {
  const worker = keyWorker();
  const slot = await worker.deviceSlot(bundle.userId);
  if (slot == null || !bundle.slots.some((s) => s.id === slot)) return null;
  return worker.unlock(bundle, { kind: "device" }).catch(() => null);
}

/**
 * Unlocks on arrival on pages outside the key gate (the account's tabs), as the unlock screen
 * does inside it, so a reload there does not leave a trusted browser locked. Never after a
 * manual Lock (`mayAutoUnlock`), and never shows anything: the key gate keeps the choices.
 */
export function useAutoUnlock(): void {
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const userId = me?.id ?? "";
  const keys = useQuery({ ...keysQuery(userId), enabled: !!me });
  const status = useQuery(keyStatusQuery);
  const started = useRef(false);
  useEffect(() => {
    const bundle = keys.data;
    if (started.current || !bundle || !status.data || status.data.unlocked) return;
    if (!mayAutoUnlock()) return;
    started.current = true;
    void tryAutoUnlock(bundle).then((unlocked) => {
      if (unlocked) setKeyStatus(queryClient, unlocked);
    });
  }, [keys.data, status.data, queryClient]);
}
