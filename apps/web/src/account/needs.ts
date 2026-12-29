import type { Me } from "../api/client.ts";

/**
 * The account still has to give its profile or accept the research-use terms in force (again,
 * after a new version), or to name its kind of affiliation: a demo account says that only once a
 * project invites it (spec §9).
 */
export function needsProfile(me: Me): boolean {
  return !me.profile || !me.termsAcceptedAt || (me.asksAffiliation && !me.profile.affiliation);
}
