import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  Button,
  Dialog,
  DialogTrigger,
  Sheet,
  Tree,
  TreeItem,
  type TreeItemProps,
} from "../src/index.ts";
import { expectNoAxeViolations } from "./axe.ts";

// jsdom lays nothing out: give every element a 320 × 320 box so the virtualizer has a viewport.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(320);
  // What a row measures: 32 pixels, or 52 where its name takes a second line.
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return (this.textContent ?? "").length > 40 ? 52 : 32;
  });
});
afterEach(() => vi.restoreAllMocks());

interface Node {
  id: string;
  name: string;
  children?: Node[];
}

function Item(props: TreeItemProps<Node>) {
  return <TreeItem {...props} />;
}

const patients: Node[] = Array.from({ length: 1000 }, (_, i) => ({
  id: `p${i}`,
  name: `P-${String(i).padStart(4, "0")}`,
  children: [{ id: `s${i}`, name: `Study ${i}` }],
}));

describe("Tree", () => {
  test("renders only the rows in view, expands with the keyboard and selects", async () => {
    const onSelectionChange = vi.fn();
    render(
      <Tree
        aria-label="Worklist"
        items={patients}
        selectionMode="single"
        onSelectionChange={onSelectionChange}
        data-guide="worklist"
      >
        {function renderNode(node: Node) {
          return (
            <Item id={node.id} textValue={node.name} content={node.name}>
              {node.children?.map(renderNode)}
            </Item>
          );
        }}
      </Tree>,
    );
    const tree = screen.getByRole("treegrid", { name: "Worklist" });
    expect(tree.getAttribute("data-guide")).toBe("worklist");
    const rows = within(tree).getAllByRole("row");
    // 320 px of 32 px rows, plus the virtualizer's overscan: far fewer than 1000.
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.length).toBeLessThan(100);
    expect(rows[0]?.getAttribute("aria-expanded")).toBe("false");

    await userEvent.tab();
    expect(document.activeElement).toBe(rows[0]);
    await userEvent.keyboard("{ArrowRight}");
    expect(rows[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(within(tree).getByRole("row", { name: "Study 0" })).toBeDefined();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(onSelectionChange).toHaveBeenCalledOnce();
    const selected = onSelectionChange.mock.calls[0]?.[0] as Iterable<string> | undefined;
    expect([...(selected ?? [])]).toEqual(["s0"]);
    await expectNoAxeViolations();
  });

  test("a row with a name on two lines moves the next ones down", () => {
    const names = ["P-0001", "Maximum-intensity projection, frontal, arterial phase", "P-0002"];
    render(
      <Tree aria-label="Worklist" items={names.map((name) => ({ id: name, name }))}>
        {(node: Node) => <Item id={node.id} textValue={node.name} content={node.name} />}
      </Tree>,
    );
    const places = screen.getAllByRole("row").map((row) => {
      const { top, height } = (row.parentElement as HTMLElement).style;
      return [Number.parseInt(top, 10), Number.parseInt(height, 10)];
    });
    expect(places).toEqual([
      [0, 32],
      [32, 52],
      [84, 32],
    ]);
  });

  test("the chevron button expands and collapses a row", async () => {
    render(
      <Tree aria-label="Worklist">
        <TreeItem id="p" textValue="P-0001" content="P-0001">
          <TreeItem id="s" textValue="Baseline" content="Baseline" />
        </TreeItem>
      </Tree>,
    );
    const row = screen.getByRole("row", { name: "P-0001" });
    const chevron = within(row).getByRole("button");
    await userEvent.click(chevron);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("row", { name: "Baseline" })).toBeDefined();
    await userEvent.click(chevron);
    expect(screen.queryByRole("row", { name: "Baseline" })).toBeNull();
  });

  test("shows its empty state", () => {
    render(<Tree aria-label="Worklist" items={[]} renderEmptyState={() => "No patients."} />);
    expect(screen.getByText("No patients.")).toBeDefined();
  });
});

describe("Sheet", () => {
  test("opens a labelled dialog from the bottom edge and closes on Escape", async () => {
    render(
      <DialogTrigger>
        <Button>Tasks</Button>
        <Sheet data-guide="task-sheet">
          <Dialog title="Tasks">Nothing to do.</Dialog>
        </Sheet>
      </DialogTrigger>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByRole("dialog", { name: "Tasks" })).toBeDefined();
    expect(document.querySelector('[data-guide="task-sheet"]')).not.toBeNull();
    await expectNoAxeViolations();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
