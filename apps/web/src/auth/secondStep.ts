/**
 * The second sign-in step (spec §9): what the account has, turning it on with an authenticator app, and
 * passing it when the server asks for it (`StepUp.tsx`).
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { api, type Me, type Schemas, unwrap } from "../api/client.ts";
import { meQuery } from "./session.ts";

export type MySecondStep = Schemas["MySecondStep"];
export type AuthenticatorSetup = Schemas["AuthenticatorSetup"];

export const secondStepQuery = queryOptions({
  queryKey: ["me", "second-step"],
  queryFn: async () => unwrap(await api.GET("/v1/me/second-step")),
});

/** Whether the app asks this account to turn the second step on: an admin who has not. */
export function asksSecondStep(me: Me): boolean {
  return !!me.secondStep && !me.secondStep.on && !!me.secondStep.due;
}

/** Whether this session may do what only an admin may, without the app's code first. */
export function actsAsAdmin(me: Me): boolean {
  return !me.secondStep?.on || me.secondStep.passed;
}

/** Whether only a sign-in with the emailed code can start over or change the second step here. */
export function needsEmailedCode(me: Me | null | undefined): boolean {
  return !!me?.secondStep?.on && !me.secondStep.emailed;
}

/**
 * Where somebody lands who signs in: a superadmin in the console, unless it would ask for a second
 * code at once.
 */
export function startPage(me: Me): "/admin" | "/" {
  return me.isSuperadmin && actsAsAdmin(me) ? "/admin" : "/";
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

/** Signs in with a code from the authenticator app, in place of an emailed one. */
export async function signInWithApp(email: string, code: string, remember: boolean): Promise<Me> {
  return unwrap(await api.POST("/v1/auth/authenticator", { body: { email, code, remember } }));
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
  const { on, due, required, passed, emailed, replacesPasskey } = secondStep;
  queryClient.setQueryData(meQuery.queryKey, (me: Me | null | undefined) =>
    me
      ? { ...me, secondStep: { on, due: due ?? null, required, passed, emailed, replacesPasskey } }
      : me,
  );
}

export async function startAuthenticator(): Promise<AuthenticatorSetup> {
  return unwrap(await api.POST("/v1/me/second-step/authenticator/options"));
}

/** Turns the second step on with an authenticator app, given the first code it shows. */
export async function setAuthenticator(setup: string, code: string): Promise<TurnedOn> {
  const body = { setup, code };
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

/** Passes the second step in this session: before an admin's acts, or again before a change of it. */
export async function passAgain(code: string): Promise<void> {
  unwrap(await api.POST("/v1/me/second-step/confirm", { body: { code } }));
}
