import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkspaceShell } from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { type TaskPage, TaskSwitcher } from "./TaskSwitcher.tsx";

afterEach(cleanup);

const page = (id: string, done: boolean, required = false, invalid = false): TaskPage => ({
  id,
  kind: id,
  keys: [id],
  taskId: id,
  name: `Task ${id}`,
  required,
  done,
  invalid,
});
const PAGES = [page("a", true), page("b", false, true), page("c", false)];

function renderSwitcher(current: TaskPage | undefined, pages: readonly TaskPage[] = PAGES) {
  const onChange = vi.fn();
  render(
    <IntlProvider locale="en" messages={messages}>
      <WorkspaceShell header={null} worklist={null} taskPanel={null}>
        <TaskSwitcher pages={pages} current={current} onChange={onChange} />
      </WorkspaceShell>
    </IntlProvider>,
  );
  return onChange;
}

const cells = () => [...document.querySelectorAll<HTMLElement>('[data-guide="task-steps"] i')];

describe("the header over the tasks", () => {
  it("shows one cell per task: filled when done, the current one ringed", () => {
    renderSwitcher(PAGES[1]);
    expect(cells().map((cell) => [cell.dataset.done, cell.dataset.current])).toEqual([
      ["true", undefined],
      [undefined, "true"],
      [undefined, undefined],
    ]);
    // The count is the picture's name for assistive technology.
    expect(screen.getByRole("img", { name: "1 of 3 tasks done" })).toBeDefined();
    // The task shown, with its place among them and the way to the others.
    const switcher = document.querySelector('[data-guide="task-switcher"]') as HTMLElement;
    expect(within(switcher).getByRole("button").textContent).toContain("2 / 3");
    expect(within(switcher).getByRole("button").textContent).toContain("Task b");
  });

  it("marks a task with an answer to fix by shape and in words, in the cells and the list", async () => {
    const pages = [page("a", true), page("b", false, false, true), page("c", false)];
    renderSwitcher(pages[0], pages);
    expect(cells().map((cell) => cell.querySelector("svg") !== null)).toEqual([false, true, false]);
    expect(screen.getByRole("img", { name: "1 of 3 tasks done, 1 to fix" })).toBeDefined();
    await userEvent.click(screen.getByRole("button", { name: /Task 1 of 3/ }));
    expect(screen.getByRole("option", { name: /^Task b/ }).textContent).toContain("To fix");
    expect(screen.getByRole("option", { name: /^Task c/ }).textContent).not.toContain("To fix");
  });

  it("moves to the previous and the next task", async () => {
    const onChange = renderSwitcher(PAGES[1]);
    await userEvent.click(screen.getByRole("button", { name: "Next task" }));
    await userEvent.click(screen.getByRole("button", { name: "Previous task" }));
    expect(onChange.mock.calls).toEqual([["c"], ["a"]]);
  });

  it("keeps the same header outside annotation mode: the count, no task picked", () => {
    renderSwitcher(undefined);
    expect(screen.getByRole("heading", { name: "Tasks" })).toBeDefined();
    expect(document.querySelector('[data-guide="task-count"]')?.textContent).toBe("1 / 3");
    expect(cells()).toHaveLength(3);
    expect(cells().some((cell) => cell.dataset.current)).toBe(false);
    expect(document.querySelector('[data-guide="task-switcher"]')).toBeNull();
  });

  it("names a single task and has nothing to switch", () => {
    renderSwitcher(PAGES[1], [PAGES[1] as TaskPage]);
    expect(screen.getByRole("heading", { name: "Task b" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Next task" })).toBeNull();
    expect(cells()).toHaveLength(1);
  });
});
