import { createIntl } from "react-intl";
import { describe, expect, it } from "vitest";
import { ACTION_GROUPS, actionLabel, actionsOf } from "./auditActions.ts";

const intl = createIntl({ locale: "en", messages: {} });

describe("audit actions", () => {
  it("names instance actions and leaves others as codes", () => {
    expect(actionLabel(intl, "user.suspend")).toBe("Account suspended");
    expect(actionLabel(intl, "project.suspended")).toBe("Project suspended");
    expect(actionLabel(intl, "annotation.create")).toBeNull();
  });

  it("filters a group by every named action under its prefixes", () => {
    expect(actionsOf("feedback")).toEqual(["feedback.close", "feedback.reopen"]);
    expect(actionsOf("settings")).toEqual(["setting.apply", "setting.reset", "setting.undo"]);
    expect(actionsOf("projects")).toContain("project.archived");
    expect(actionsOf("projects")).not.toContain("project-request.approve");
    expect(actionsOf("requests")).toContain("project-request.approve");
    for (const group of ACTION_GROUPS) expect(actionsOf(group).length).toBeGreaterThan(0);
  });
});
