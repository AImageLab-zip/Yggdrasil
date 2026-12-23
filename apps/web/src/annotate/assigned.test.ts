// @vitest-environment node
import type { Manifest, Task } from "@yggdrasil/specs";
import { describe, expect, it } from "vitest";
import { othersTasks } from "./assigned.ts";

const task = (id: string, extra: Partial<Task> = {}) =>
  ({ id, name: id, type: "ygg.value.text@1", level: "series", ...extra }) as Task;
const MANIFEST = {
  tasks: [
    task("open"),
    task("grade", { assignment: "assigned" }),
    task("area", { assignment: "assigned" }),
    task("cells", { within: "area" }),
  ],
} as Manifest;
const annotator = { id: "me", admin: false };
const admin = { id: "me", admin: true };
const others = (...args: Parameters<typeof othersTasks>) =>
  Object.fromEntries(othersTasks(...args));

describe("othersTasks", () => {
  it("are the assigned tasks of other people, and those nobody has yet", () => {
    const assigned = [{ task: "grade", userIds: ["other"] }];
    expect(others(MANIFEST, assigned, annotator)).toEqual({ grade: "people", area: "nobody" });
    expect(others(MANIFEST, assigned, { ...annotator, id: "other" })).toEqual({ area: "nobody" });
    expect(others(undefined, assigned, annotator)).toEqual({});
  });

  it("leave an area nobody is assigned to with the project's admins, and nothing else", () => {
    expect(others(MANIFEST, [], admin)).toEqual({ grade: "nobody" });
    expect(others(MANIFEST, [{ task: "area", userIds: ["other"] }], admin)).toEqual({
      grade: "nobody",
      area: "people",
    });
  });

  it("leave an admin the known answers, whoever is assigned", () => {
    const gold = { tasks: [task("grade", { assignment: "assigned", knownAnswers: true })] };
    const assigned = [{ task: "grade", userIds: ["other"] }];
    expect(others(gold as Manifest, assigned, admin)).toEqual({});
    expect(others(gold as Manifest, assigned, annotator)).toEqual({ grade: "people" });
  });

  it("are areas alone while the assignments are not known, and for a demo's visitor", () => {
    expect(others(MANIFEST, undefined, annotator)).toEqual({ area: "nobody" });
    expect(others(MANIFEST, undefined, { ...annotator, visitor: true })).toEqual({
      area: "nobody",
    });
  });
});
