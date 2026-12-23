/**
 * The second sign-in step (spec §9): what the account has, turning it on with a passkey or an
 * authenticator app, and passing it again before a change (`StepUp.tsx`).
 */
import {
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
} from "@simplewebauthn/browser";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { RpcError } from "@yggdrasil/plugin-api/rpc";
import { ApiError, api, type Me, type Schemas, unwrap } from "../api/client.ts";
import { keyStatusQuery, keysQuery, keyWorker, toBase64 } from "../crypto/keys.ts";
import { addPasskey } from "../crypto/passkeys.ts";
import { meQuery, passkeysQuery } from "./session.ts";

/** `projectsQuery`'s (`projects/data.ts`, which this must not load on the sign-in page). */
const projectsQueryKey = ["projects"];

export type SecondStepNeeded = Schemas["SecondStepResult"];
export type MySecondStep = Schemas["MySecondStep"];
export type AuthenticatorSetup = Schemas["AuthenticatorSetup"];
/** What passes the second step again: a code, or a passkey's assertion. */
export type StepUpProof = Schemas["StepUp"];

export const secondStepQuery = queryOptions({
  queryKey: ["me", "second-step"],
  queryFn: async () => unwrap(await api.GET("/v1/me/second-step")),
});

/** Whether the app asks this account to turn the second step on: an admin who has not. */
export function asksSecondStep(me: Me): boolean {
  return !!me.secondStep && !me.secondStep.on && !!me.secondStep.due;
}

/** Whether the second step is on with nothing but the mailbox behind it (`ProveSecondStep.tsx`). */
export function mustProveSecondStep(me: Me): boolean {
  return !!me.secondStep?.unproven && !!me.secondStep.due;
}

/** How long "Later", on the sign-in page or in the app's notice, keeps that notice away. */
export const PUT_OFF_MS = 7 * 24 * 3600 * 1000;
const putOffKey = (userId: string) => `ygg-second-step-later:${userId}`;

/** Until when this browser keeps the notice away; 0: it does not. */
export function secondStepPutOff(userId: string): number {
  try {
    return Number(localStorage.getItem(putOffKey(userId)) ?? 0) || 0;
  } catch {
    return 0;
  }
}

export function putOffSecondStep(userId: string): number {
  const until = Date.now() + PUT_OFF_MS;
  try {
    localStorage.setItem(putOffKey(userId), String(until));
  } catch {
    // Storage refused: the notice is back at the next load.
  }
  return until;
}

/** Finishes a sign-in whose emailed code was right. */
export async function passSecondStep(token: string, code: string): Promise<Me> {
  return unwrap(await api.POST("/v1/auth/second-step", { body: { token, code } }));
}

/**
 * The identity's signature of its stored keys, unchanged, when this tab holds them: it shows the
 * server that more than the mailbox is behind the request, so that the second step can vouch for
 * the account later. Null while the keys are locked or not set up.
 */
async function keysProof(queryClient: QueryClient, userId: string): Promise<string | null> {
  const status = queryClient.getQueryData(keyStatusQuery.queryKey);
  if (!status?.unlocked || status.userId !== userId) return null;
  try {
    const bundle = await queryClient.fetchQuery({ ...keysQuery(userId), staleTime: 0 });
    return bundle ? toBase64(await keyWorker().signBundleChange(bundle, bundle)) : null;
  } catch {
    // Without it the step is turned on all the same; it only vouches for less.
    return null;
  }
}

/** The second step as it is once turned on or moved, and the recovery codes to show, if new. */
export type TurnedOn = Schemas["SecondStepOn"];

/**
 * Lets the app know the second step is on. Separate from turning it on: what asks for the set-up goes
 * away then, and the recovery codes must stay on screen until they are saved.
 */
export async function settleSecondStep(
  queryClient: QueryClient,
  { secondStep }: TurnedOn,
): Promise<void> {
  queryClient.setQueryData(secondStepQuery.queryKey, secondStep);
  const { on, due, required, unproven, byKeys, withheld } = secondStep;
  const before = queryClient.getQueryData<Me | null>(meQuery.queryKey)?.secondStep?.withheld;
  queryClient.setQueryData(meQuery.queryKey, (me: Me | null | undefined) =>
    me ? { ...me, secondStep: { on, due: due ?? null, required, unproven, byKeys, withheld } } : me,
  );
  await queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey });
  // What an admin may do in each project came or went with it.
  if (before !== withheld) await queryClient.invalidateQueries({ queryKey: projectsQueryKey });
}

/**
 * Turns the second step on with a passkey: one the account has, which is asked for, or a new one
 * made here. The account's other passkeys go (the server says which). Follow it with
 * `settleSecondStep`.
 */
export async function usePasskeyAsSecondStep(
  queryClient: QueryClient,
  userId: string,
): Promise<TurnedOn> {
  const passkeys = await queryClient.fetchQuery({ ...passkeysQuery, staleTime: 0 });
  const assertion = passkeys.length > 0 ? await confirmWithPasskey() : null;
  if (!assertion) await addPasskey(queryClient, userId);
  const body = { assertion, keysProof: await keysProof(queryClient, userId) };
  return unwrap(await api.POST("/v1/me/second-step/passkey", { body }));
}

/** Shows that the second step is the person's own: with the keys open here, and `proof` of it now. */
export async function proveSecondStep(
  queryClient: QueryClient,
  userId: string,
  proof: StepUpProof,
): Promise<TurnedOn> {
  const signature = await keysProof(queryClient, userId);
  if (!signature) throw new RpcError("locked", "the account's keys are locked");
  const body = { ...proof, keysProof: signature };
  return unwrap(await api.POST("/v1/me/second-step/prove", { body }));
}

export async function startAuthenticator(): Promise<AuthenticatorSetup> {
  return unwrap(await api.POST("/v1/me/second-step/authenticator/options"));
}

/** Turns the second step on with an authenticator app, given the first code it shows. */
export async function setAuthenticator(
  queryClient: QueryClient,
  userId: string,
  setup: string,
  code: string,
): Promise<TurnedOn> {
  const body = { setup, code, keysProof: await keysProof(queryClient, userId) };
  return unwrap(await api.POST("/v1/me/second-step/authenticator", { body }));
}

export async function renewRecoveryCodes(queryClient: QueryClient): Promise<string[]> {
  const { recoveryCodes } = unwrap(await api.POST("/v1/me/second-step/recovery-codes"));
  await queryClient.invalidateQueries({ queryKey: secondStepQuery.queryKey });
  return recoveryCodes;
}

export async function turnSecondStepOff(queryClient: QueryClient): Promise<void> {
  unwrap(await api.DELETE("/v1/me/second-step"));
  await queryClient.invalidateQueries({ queryKey: ["me"], exact: true });
  await queryClient.invalidateQueries({ queryKey: secondStepQuery.queryKey });
}

/** An assertion by one of the account's own passkeys, for an action the server asks to confirm. */
export async function confirmWithPasskey(): Promise<Schemas["PasskeyAssertion"]> {
  const { challengeId, options } = unwrap(await api.POST("/v1/me/passkeys/confirm/options"));
  const credential = await startAuthentication({
    optionsJSON: options as unknown as PublicKeyCredentialRequestOptionsJSON,
  });
  return { challengeId, credential: credential as unknown as Record<string, unknown> };
}

/** The server wants the second step again before this change. */
export function needsStepUp(error: unknown): boolean {
  return error instanceof ApiError && error.slug === "second-step-required";
}

/** Passes the second step again in this session, for a change of it. */
export async function passAgain(proof: StepUpProof): Promise<void> {
  unwrap(await api.POST("/v1/me/second-step/confirm", { body: proof }));
}
