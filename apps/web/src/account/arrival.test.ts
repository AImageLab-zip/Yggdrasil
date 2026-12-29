import { afterEach, describe, expect, it } from "vitest";
import type { Me } from "../api/client.ts";
import type { Project } from "../projects/data.ts";
import { onlyDemo, takesAnswers } from "./arrival.ts";
import { needsProfile } from "./needs.ts";
import { completeProfile, draftOf } from "./profile.tsx";

const profile = {
  givenName: "Ada",
  familyName: "Lovelace",
  affiliation: null,
  institution: "University of Modena",
};

const visitor = {
  tier: "demo",
  profile,
  asksAffiliation: false,
  termsAcceptedAt: "2026-12-29T10:00:00Z",
  updates: { wanted: false, consentedAt: null, withdrawnAt: null },
} as unknown as Me;

afterEach(() => sessionStorage.clear());

describe("the kind of affiliation", () => {
  it("is asked of a demo account only once a project invites it", () => {
    expect(completeProfile(draftOf(profile), false)).toEqual(profile);
    expect(completeProfile(draftOf(profile), true)).toBeNull();
    expect(needsProfile(visitor)).toBe(false);
    expect(needsProfile({ ...visitor, asksAffiliation: true })).toBe(true);
    const named = { ...profile, affiliation: "clinical" as const };
    expect(needsProfile({ ...visitor, asksAffiliation: true, profile: named })).toBe(false);
  });
});

describe("what the sign-up page asked", () => {
  const answers = { profile: draftOf(profile), updates: false };
  it("goes to an account that lacks it, and to one that now asks for emails", () => {
    expect(takesAnswers({ ...visitor, profile: null }, answers)).toBe(true);
    expect(takesAnswers({ ...visitor, termsAcceptedAt: null }, answers)).toBe(true);
    expect(takesAnswers(visitor, answers)).toBe(false);
    expect(takesAnswers(visitor, { ...answers, updates: true })).toBe(true);
    const updates = { ...visitor.updates, wanted: true };
    expect(takesAnswers({ ...visitor, updates }, { ...answers, updates: true })).toBe(false);
  });
});

describe("onlyDemo", () => {
  const demo = { id: "a", demo: true, membership: { role: "visitor" } } as unknown as Project;
  const own = { id: "b", demo: false, membership: { role: "viewer" } } as unknown as Project;
  it("opens the one demo there is, and nothing when there is a choice", () => {
    expect(onlyDemo([demo])?.id).toBe("a");
    expect(onlyDemo([])).toBeUndefined();
    expect(onlyDemo([own])).toBeUndefined();
    expect(onlyDemo([demo, own])).toBeUndefined();
    expect(onlyDemo([demo, { ...demo, id: "c" }])).toBeUndefined();
  });
});
