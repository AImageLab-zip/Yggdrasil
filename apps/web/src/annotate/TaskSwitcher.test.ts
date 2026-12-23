import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Task } from "@yggdrasil/specs";
import { createElement } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it } from "vitest";
import { messages } from "../i18n/index.ts";
import type { TaskStatus } from "./AnnotateSection.tsx";
import { type TaskPage, TaskSwitcher, taskPages } from "./TaskSwitcher.tsx";

afterEach(cleanup);

const status = (
  key: string,
  drawing: boolean,
  { required = false, done = false, invalid = false, others = false } = {},
): TaskStatus => ({
  key,
  task: { id: key.split("|")[0] ?? key, name: key } as Task,
  drawing,
  required,
  done,
  invalid,
  others,
});

const name = ({ task }: TaskStatus) => String(task.name);
const questions = (level: string | null) => (level ? `Questions · ${level}` : "Questions");

describe("the task switcher's pages", () => {
  it("puts each drawn task alone and a section's questions together, in panel order", () => {
    const pages = taskPages(
      [
        {
          key: "series-s1",
          level: "series",
          tasks: [
            status("mask|s1", true, { required: true }),
            status("grade|s1", false, { required: true, done: true }),
            status("outline|s1", true),
            status("note|s1", false),
          ],
        },
      ],
      name,
      questions,
    );
    expect(pages.map(({ id, kind, name }) => [id, kind, name])).toEqual([
      ["mask|s1", "mask", "mask|s1"],
      ["outline|s1", "outline", "outline|s1"],
      ["questions|series-s1", "questions|series", "Questions"],
    ]);
    // The questions are done once their required ones are, whatever the optional ones.
    expect(pages.map(({ done, required }) => [done, required])).toEqual([
      [false, true],
      [false, false],
      [true, true],
    ]);
  });

  it("names the questions by level when several levels have some", () => {
    const pages = taskPages(
      [
        { key: "patient-p1", level: "patient", tasks: [status("age|p1", false)] },
        { key: "series-s1", level: "series", tasks: [status("grade|s1", false)] },
        { key: "asset-a1", level: "asset", tasks: undefined },
      ],
      name,
      questions,
    );
    expect(pages.map(({ name }) => name)).toEqual(["Questions · patient", "Questions · series"]);
    // With nothing required, a page is done once any of its tasks is.
    expect(pages.every(({ done }) => !done)).toBe(true);
  });
});

describe("other people's tasks", () => {
  it("come last, on pages of their own when drawn, and are no part of the questions' state", () => {
    const pages = taskPages(
      [
        {
          key: "series-s1",
          level: "series",
          tasks: [
            status("lesion|s1", true, { others: true }),
            status("outline|s1", true),
            status("grade|s1", false, { others: true }),
            status("note|s1", false, { done: true }),
          ],
        },
        { key: "patient-p1", level: "patient", tasks: [status("age|p1", false, { others: true })] },
      ],
      name,
      () => "Questions",
    );
    expect(pages.map(({ id, done, others }) => [id, done, others])).toEqual([
      ["outline|s1", false, false],
      ["questions|series-s1", true, false],
      ["lesion|s1", false, true],
      ["questions|patient-p1", false, true],
    ]);
  });
});

describe("an invalid answer", () => {
  it("keeps its page from counting as done, even when the answer is optional", () => {
    const pages = taskPages(
      [
        {
          key: "series-s1",
          level: "series",
          tasks: [
            status("outline|s1", true, { done: true, invalid: true }),
            status("grade|s1", false, { required: true, done: true }),
            status("signs|s1", false, { invalid: true }),
          ],
        },
      ],
      name,
      questions,
    );
    expect(pages.map(({ done, invalid }) => [done, invalid])).toEqual([
      [false, true],
      [false, true],
    ]);
  });
});

describe("the task switcher's list", () => {
  const page = (id: string, done: boolean): TaskPage => ({
    id,
    kind: id,
    keys: [id],
    name: id,
    required: false,
    done,
    invalid: false,
  });

  it("marks done pages, the selected one included", async () => {
    const pages = [page("mask", true), page("outline", false)];
    render(
      createElement(
        IntlProvider,
        { locale: "en", messages },
        createElement(TaskSwitcher, { pages, current: pages[0] as TaskPage, onChange: () => {} }),
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: /Task 1 of 2/ }));
    // Each row says whether its page is done; the list adds no selection tick of its own.
    const option = (name: string) => screen.getByRole("option", { name: new RegExp(`^${name}`) });
    expect(option("mask").textContent).toContain("done");
    expect(option("mask").querySelectorAll("svg").length).toBe(0);
    expect(option("outline").textContent).not.toContain("done");
  });
});
