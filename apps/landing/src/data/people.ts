/**
 * Team, partners, sponsors and funders shown on the landing page (spec §16). Only confirmed
 * entries belong here: the "Funded by" block lists confirmed funders only, and an empty list hides
 * its block. Sponsor and funder logos appear on the landing page and in the README, never inside
 * the annotation workspace.
 */

export interface Organisation {
  name: string;
  href: string;
  /** A logo under `public/logos/`, with the organisation's permission. */
  logo?: string;
}

export type SponsorTier = "Institution" | "Lab" | "Supporter";

/** The lab; its name, which names the university too, is translated (`team.lab`). */
export const lab: Organisation = {
  name: "AImageLab",
  href: "https://aimagelab.unimore.it",
};

export const partners: Organisation[] = [];

export const sponsors: (Organisation & { tier: SponsorTier })[] = [];

/** Grants and other funding: confirmed funders only. */
export const funders: Organisation[] = [];

/** Donation channels (GitHub Sponsors, Open Collective) once they are open. */
export const donate: { label: string; href: string }[] = [];
