import { describe, expect, it } from "vitest";
import { pickFolder } from "../src/main.ts";

describe("--folder", () => {
  const folders = [{ id: "f1", name: "Batch 1" }, { id: "f2" }];

  it("finds a folder by its name", () => {
    expect(pickFolder(" Batch 1 ", folders, false)).toEqual({ name: "Batch 1", id: "f1" });
  });

  it("makes a missing one for an admin, and says who can otherwise", () => {
    expect(pickFolder("Batch 2", folders, true)).toEqual({ name: "Batch 2" });
    expect(() => pickFolder("Batch 2", folders, false)).toThrow(
      "No folder Batch 2, and only the project's admins make folders. Folders: Batch 1.",
    );
    expect(() => pickFolder(" ", folders, true)).toThrow("1 to 200");
  });
});
