import { render, screen } from "@testing-library/react";
import { Layers } from "lucide-react";
import { IntlProvider } from "react-intl";
import { expect, test } from "vitest";
import { ToolAction, ToolButton, ToolDisplayContext } from "../src/index.ts";

/** A selected tool and an active action, as icons or as the rows of a popover. */
function tools(named: boolean) {
  render(
    <IntlProvider locale="en" onError={() => {}}>
      <ToolDisplayContext.Provider value={{ named }}>
        <ToolButton icon={Layers} label="Brush" isSelected />
        <ToolAction icon={Layers} label="Slab" active />
        <ToolAction icon={Layers} label="Undo" />
      </ToolDisplayContext.Provider>
    </IntlProvider>,
  );
  return ["Brush", "Slab", "Undo"].map((name) => screen.getByRole("button", { name }).classList);
}

test("a tool in use is the accent's cell in the toolbar, never an ink fill", () => {
  const [brush, slab, undo] = tools(false);
  expect(brush).toContain("data-selected:border-signal-600");
  expect(brush).toContain("data-selected:text-selected-fg");
  expect(slab).toContain("border-signal-600");
  expect(slab).toContain("text-selected-fg");
  expect(slab).not.toContain("bg-fg");
  expect(undo).not.toContain("bg-selected");
});

test("in a popover it is a row: the tint and a start bar, its name in ink", () => {
  const [brush, slab] = tools(true);
  expect(brush).toContain("data-selected:before:bg-signal-600");
  expect(brush).toContain("data-selected:text-fg");
  expect(brush).not.toContain("data-selected:border-signal-600");
  expect(slab).toContain("before:bg-signal-600");
  expect(slab).not.toContain("border-signal-600");
});
