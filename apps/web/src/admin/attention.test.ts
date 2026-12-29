import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import type { AdminProject, InstanceHealth } from "./data.ts";
import { troubles } from "./OverviewPage.tsx";

const intl = createIntl({ locale: "en", messages: {} });

function project(id: string, over: Partial<AdminProject["usage"]>): AdminProject {
  return {
    id,
    title: id,
    quotas: { storageBytes: 100, members: 10, processors: 1 },
    usage: { storageBytes: 0, ...over },
  } as unknown as AdminProject;
}

const healthy = {
  status: "ok",
  database: { status: "ok" },
  storage: { status: "ok" },
  email: { status: "ok", failed24H: 0 },
  queue: { status: "ok", failed24H: 0, oldestDueSeconds: null },
  exportWorker: { status: "ok" },
  projectKeys: { status: "ok" },
  migrations: { pending: false },
  disk: { status: "ok", freeBytes: 60, totalBytes: 100 },
  legalTexts: { missing: [], signUpHeld: false },
} as unknown as InstanceHealth;

describe("needs attention", () => {
  it("is empty when all is well", () => {
    expect(troubles(intl, healthy, [project("a", {})])).toEqual([]);
  });

  it("lists services, then projects near trouble", () => {
    const health = {
      ...healthy,
      status: "degraded",
      exportWorker: { status: "not-seen" },
      projectKeys: { status: "missing", api: "ok", worker: "missing", projects: 1 },
    } as InstanceHealth;
    const found = troubles(intl, health, [
      project("full", { storageBytes: 95 }),
      project("half", { storageBytes: 50 }),
    ]);
    expect(found.map((t) => [t.project?.title ?? null, t.text])).toEqual([
      [null, "The export worker is not running"],
      [null, "Server-managed keys are missing"],
      ["full", "Storage at 95% of its quota"],
    ]);
  });
});

describe("the legal texts", () => {
  const waiting = (signUpHeld: boolean) =>
    troubles(
      intl,
      { ...healthy, legalTexts: { missing: ["YGG_OPERATOR", "YGG_PRIVACY_DPO"], signUpHeld } },
      [],
    );

  it("names what to set, and says why nobody can sign up", () => {
    expect(waiting(false).map((t) => [t.label, t.text])).toEqual([
      ["Privacy notice and terms", "Not published yet. Set YGG_OPERATOR and YGG_PRIVACY_DPO."],
    ]);
    expect(waiting(true)[0]?.text).toBe(
      "Not published yet. Set YGG_OPERATOR and YGG_PRIVACY_DPO. Public sign-up stays closed until then.",
    );
  });
});

describe("the database's disk", () => {
  const disk = (status: string, freeBytes: number | null) =>
    ({
      ...healthy,
      disk: { status, freeBytes, totalBytes: freeBytes === null ? null : 1000 },
    }) as InstanceHealth;

  it("needs attention when little is free, never rounded up", () => {
    expect(troubles(intl, disk("low", 149), []).map((t) => t.text)).toEqual([
      "Database disk filling up: 14% free",
    ]);
    expect(troubles(intl, disk("critical", 50), [])).toHaveLength(1);
  });

  it("is not listed when there is room or the server cannot tell", () => {
    expect(troubles(intl, disk("ok", 400), [])).toEqual([]);
    expect(troubles(intl, disk("unknown", null), [])).toEqual([]);
  });
});

describe("members search", () => {
  it("matches the name or the email", async () => {
    const { matchMembers } = await import("./ProjectPage.tsx");
    const members = [
      { email: "ada@lab.org", displayName: "Ada Rossi" },
      { email: "bo@lab.org", displayName: null },
    ];
    expect(matchMembers(members, " rossi ").map((m) => m.email)).toEqual(["ada@lab.org"]);
    expect(matchMembers(members, "BO@").map((m) => m.email)).toEqual(["bo@lab.org"]);
    expect(matchMembers(members, "")).toHaveLength(2);
  });
});
