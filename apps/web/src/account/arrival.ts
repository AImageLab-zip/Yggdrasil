/**
 * The last step of the public sign-up (spec §9), once the emailed code opened a session: what the
 * page asked goes to the account, this browser gets its keys, and the person lands in the demo.
 */
import type { QueryClient } from "@tanstack/react-query";
import { api, type Me, unwrap } from "../api/client.ts";
import { meQuery } from "../auth/session.ts";
import { keyWorker, storeFirstKeys } from "../crypto/keys.ts";
import { isVisitor, type Project, projectsQuery } from "../projects/data.ts";
import { forgetProfileDraft, keepProfileDraft } from "./draft.ts";
import { needsProfile } from "./needs.ts";
import type { ProfileDraft } from "./profile.tsx";
import { TERMS_VERSION } from "./terms.ts";

/** What the sign-up page asked, kept in the page until the code is right. */
export interface SignUpAnswers {
  readonly profile: ProfileDraft;
  /** Wants emails about updates. */
  readonly updates: boolean;
}

/** Whether `me`, just signed in through the sign-up page, has anything to take from it. */
export function takesAnswers(me: Me, answers: SignUpAnswers): boolean {
  return needsProfile(me) || (answers.updates && !me.updates.wanted);
}

/**
 * Sends the answers. The server fills in what the account lacks and keeps the rest, so an account
 * that existed stays as it was. Until it has them, a reload finds the profile typed in the welcome
 * form, which then asks.
 */
export async function sendAnswers(
  queryClient: QueryClient,
  me: Me,
  { profile, updates }: SignUpAnswers,
): Promise<Me> {
  if (!me.profile) keepProfileDraft(me.id, profile);
  const now = unwrap(
    await api.POST("/v1/me/sign-up", {
      body: {
        givenName: profile.givenName.trim(),
        familyName: profile.familyName.trim(),
        institution: profile.institution.trim(),
        termsVersion: TERMS_VERSION,
        updates,
      },
    }),
  );
  forgetProfileDraft();
  queryClient.setQueryData(meQuery.queryKey, now);
  return now;
}

/** The project to open at once: the only one there is, when it is a demo to visit. */
export function onlyDemo(projects: readonly Project[]): Project | undefined {
  const [first, ...others] = projects;
  return first && others.length === 0 && first.demo && isVisitor(first) ? first : undefined;
}

/**
 * Gets a new demo account ready and says which project to open, if one. Neither can keep somebody
 * out: what fails here, the app does or shows itself.
 */
export async function arrive(queryClient: QueryClient, me: Me): Promise<string | undefined> {
  if (me.tier !== "demo") return undefined;
  try {
    // Without a prompt, as `KeySetup` does; a demo account chooses no data password.
    if (!me.hasKeys) await storeFirstKeys(queryClient, await keyWorker().setUp(me.id));
    return onlyDemo(await queryClient.fetchQuery(projectsQuery))?.id;
  } catch {
    return undefined;
  }
}
