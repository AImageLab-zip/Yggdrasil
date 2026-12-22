import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Copy } from "lucide-react";
import { useState } from "react";
import { describe, expect, test, vi } from "vitest";
import { Gallery } from "../gallery/Gallery.tsx";
import {
  Button,
  Checkbox,
  ColorPicker,
  ComboBox,
  IconButton,
  Popover,
  PopoverTrigger,
  Radio,
  RadioGroup,
  SelectItem,
  Slider,
  Tooltip,
} from "../src/index.ts";
import { expectNoAxeViolations } from "./axe.ts";

describe("ColorPicker", () => {
  test("picks a swatch, steps the hue with the keyboard and takes a typed value", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Picker() {
      const [value, setValue] = useState("#E5484D");
      return (
        <ColorPicker
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
          label="Hexadecimal"
          swatchesLabel="Palette"
          data-guide="label-colour"
        />
      );
    }
    render(<Picker />);
    expect(document.querySelector('[data-guide="label-colour"]')).not.toBeNull();
    const swatches = screen.getByRole("listbox", { name: "Palette" });
    await user.click(swatches.querySelectorAll('[role="option"]')[1] as Element);
    expect(onChange).toHaveBeenLastCalledWith("#0091FF");
    const field = screen.getByRole("textbox", { name: "Hexadecimal" });
    await user.clear(field);
    await user.type(field, "#30a46c{Enter}");
    expect(onChange).toHaveBeenLastCalledWith("#30A46C");
    const hue = screen.getByRole("slider", { name: /hue/i });
    act(() => hue.focus());
    await user.keyboard("{ArrowRight}");
    expect(onChange.mock.lastCall?.[0]).toMatch(/^#[0-9A-F]{6}$/);
    expect(onChange.mock.lastCall?.[0]).not.toBe("#30A46C");
    await expectNoAxeViolations();
  });
});

describe("Slider", () => {
  test("steps with the keyboard, shows the value with its unit and passes data-guide", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Slider
        label="Brush diameter"
        unit="mm"
        description="[ and ] change it."
        minValue={1}
        maxValue={100}
        defaultValue={10}
        onChange={onChange}
        data-guide="brush-size"
      />,
    );
    const slider = screen.getByRole("slider", { name: "Brush diameter" });
    expect(slider.getAttribute("aria-valuenow") ?? (slider as HTMLInputElement).value).toBe("10");
    expect(screen.getByText("10 mm")).toBeDefined();
    expect(document.querySelector('[data-guide="brush-size"]')).not.toBeNull();
    expect(slider.getAttribute("aria-describedby")).toBeTruthy();
    await user.tab();
    expect(document.activeElement).toBe(slider);
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(onChange).toHaveBeenLastCalledWith(12);
    await user.keyboard("{End}");
    expect(onChange).toHaveBeenLastCalledWith(100);
    expect(screen.getByText("100 mm")).toBeDefined();
    await expectNoAxeViolations();
  });

  test("a range has a named thumb per end that cannot cross", async () => {
    const user = userEvent.setup();
    function Range() {
      const [value, setValue] = useState([20, 30]);
      return (
        <Slider
          label="Window"
          thumbLabels={["Lower", "Upper"]}
          minValue={0}
          maxValue={100}
          step={10}
          value={value}
          onChange={setValue}
        />
      );
    }
    render(<Range />);
    const [lower, upper] = screen.getAllByRole("slider");
    expect(lower?.getAttribute("aria-label")).toBe("Lower");
    expect(upper?.getAttribute("aria-label")).toBe("Upper");
    expect(screen.getByText("20 – 30")).toBeDefined();
    act(() => lower?.focus());
    await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
    expect(screen.getByText("30 – 30")).toBeDefined();
    await expectNoAxeViolations();
  });

  test("an input event sets the value, as a pointer or a test driver does", () => {
    const onChange = vi.fn();
    render(<Slider label="Opacity" unit="%" defaultValue={50} onChange={onChange} />);
    const input = screen.getByRole("slider", { name: "Opacity" });
    fireEvent.change(input, { target: { value: "80" } });
    expect(onChange).toHaveBeenLastCalledWith(80);
  });
});

describe("ComboBox", () => {
  const organs = ["Liver", "Spleen", "Left kidney", "Right kidney"];

  test("narrows the list as one types and picks with the keyboard", async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    render(
      <ComboBox
        label="Label"
        emptyText="No label matches."
        onSelectionChange={onSelectionChange}
        data-guide="relabel"
      >
        {organs.map((name) => (
          <SelectItem key={name} id={name}>
            {name}
          </SelectItem>
        ))}
      </ComboBox>,
    );
    expect(document.querySelector('[data-guide="relabel"]')).not.toBeNull();
    const input = screen.getByRole("combobox", { name: "Label" });
    await user.type(input, "kid");
    const listbox = await screen.findByRole("listbox");
    expect([...listbox.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual([
      "Left kidney",
      "Right kidney",
    ]);
    await expectNoAxeViolations();
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(onSelectionChange).toHaveBeenLastCalledWith("Right kidney");
    expect((input as HTMLInputElement).value).toBe("Right kidney");
  });

  test("says when nothing matches, and opens from its button", async () => {
    const user = userEvent.setup();
    render(
      <ComboBox label="Label" emptyText="No label matches." allowsEmptyCollection>
        {organs.map((name) => (
          <SelectItem key={name} id={name}>
            {name}
          </SelectItem>
        ))}
      </ComboBox>,
    );
    await user.type(screen.getByRole("combobox"), "zzz");
    expect(await screen.findByText("No label matches.")).toBeDefined();
    await user.keyboard("{Escape}");
    await user.clear(screen.getByRole("combobox"));
    await user.click(screen.getByRole("button"));
    expect(screen.getAllByRole("option")).toHaveLength(4);
  });
});

describe("ComboBox opening", () => {
  const organs = ["Liver", "Spleen", "Left kidney", "Right kidney"];

  test("a click on its text box lists the items", async () => {
    const user = userEvent.setup();
    render(
      <ComboBox label="Label">
        {organs.map((name) => (
          <SelectItem key={name} id={name}>
            {name}
          </SelectItem>
        ))}
      </ComboBox>,
    );
    await user.click(screen.getByRole("combobox", { name: "Label" }));
    expect(await screen.findAllByRole("option")).toHaveLength(4);
  });

  test("lists items that arrive after the typing (a search), with emptyText meanwhile", async () => {
    const user = userEvent.setup();
    function Search() {
      const [text, setText] = useState("");
      const [items, setItems] = useState<{ id: string }[]>([]);
      return (
        <ComboBox
          label="Project"
          menuTrigger="input"
          emptyText="Searching…"
          items={items}
          inputValue={text}
          onInputChange={(next) => {
            setText(next);
            setTimeout(() => setItems(next.length >= 2 ? [{ id: "iop-compass" }] : []), 20);
          }}
        >
          {(item: { id: string }) => (
            <SelectItem id={item.id} textValue={item.id}>
              {item.id}
            </SelectItem>
          )}
        </ComboBox>
      );
    }
    render(<Search />);
    await user.type(screen.getByRole("combobox", { name: "Project" }), "io");
    expect(await screen.findByRole("option", { name: "iop-compass" })).toBeDefined();
  });
});

describe("Popover", () => {
  test("opens from its button as a named dialog, closes with Escape and returns focus", async () => {
    const user = userEvent.setup();
    render(
      <PopoverTrigger>
        <Button>Display</Button>
        <Popover title="Display settings" data-guide="display-popover">
          <p>Opacity and colours.</p>
          <Button>Reset</Button>
        </Popover>
      </PopoverTrigger>,
    );
    const button = screen.getByRole("button", { name: "Display" });
    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Display settings" });
    expect(dialog.textContent).toContain("Opacity and colours.");
    expect(document.querySelector('[data-guide="display-popover"]')).not.toBeNull();
    await expectNoAxeViolations();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  test("a popover without a title takes its name from aria-label", async () => {
    const user = userEvent.setup();
    render(
      <PopoverTrigger>
        <Button>More</Button>
        <Popover aria-label="Details">
          <p>Details.</p>
        </Popover>
      </PopoverTrigger>,
    );
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(await screen.findByRole("dialog", { name: "Details" })).toBeDefined();
  });
});

describe("Tooltip", () => {
  test("shows on keyboard focus, describes its control and hides with Escape", async () => {
    const user = userEvent.setup();
    render(
      <Tooltip content="Copies the ID to the clipboard">
        <IconButton label="Copy ID" icon={Copy} />
      </Tooltip>,
    );
    await user.tab();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe("Copies the ID to the clipboard");
    const button = screen.getByRole("button", { name: "Copy ID" });
    expect(button.getAttribute("aria-describedby")).toBe(tooltip.id);
    await expectNoAxeViolations();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  test("closes once its control moves or leaves the page, not left where it was", async () => {
    const user = userEvent.setup();
    render(
      <Tooltip content="Three planes">
        <Button>Layout</Button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "Layout" });
    let left = 100;
    button.getBoundingClientRect = () => new DOMRect(left, 10, 32, 32);
    await user.tab();
    await screen.findByRole("tooltip");
    // A frame later it is still there: the control has not moved.
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    expect(screen.queryByRole("tooltip")).not.toBeNull();
    // The toolbar is laid out again: the control is elsewhere.
    left = 240;
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  test("a closed tooltip leaves the page at once, never waiting on an exit", async () => {
    // React Aria keeps a closing tooltip in its exit state until its animations end, and one
    // that closed while another opened can stay there, drawn unplaced in the page's corner.
    // States snap: nothing is waited for.
    const never = { finished: new Promise(() => {}) };
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: () => [never],
    });
    vi.stubGlobal("CSSTransition", class {});
    try {
      const user = userEvent.setup();
      render(
        <>
          <Tooltip content="Show the worklist">
            <IconButton label="Worklist" icon={Copy} noTooltip />
          </Tooltip>
          <Button>Plain</Button>
        </>,
      );
      await user.tab();
      expect((await screen.findByRole("tooltip")).textContent).toBe("Show the worklist");
      await user.tab();
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    } finally {
      delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations;
      vi.unstubAllGlobals();
    }
  });

  test("an IconButton shows its label as a tooltip, unless told not to", async () => {
    const user = userEvent.setup();
    render(
      <>
        <IconButton label="Delete" icon={Copy} />
        <IconButton label="Close" icon={Copy} noTooltip />
      </>,
    );
    await user.tab();
    expect((await screen.findByRole("tooltip")).textContent).toBe("Delete");
    await user.tab();
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });
});

describe("Gallery", () => {
  test("every component, in both themes, has no axe violations", async () => {
    render(<Gallery />);
    expect(document.querySelectorAll('[data-theme="light"], [data-theme="dark"]')).toHaveLength(2);
    await expectNoAxeViolations();
  }, 60_000);
});

describe("Checkbox and Radio", () => {
  test("their label contains the visually hidden input (no document overflow from inner panes)", () => {
    render(
      <>
        <Checkbox>Pixels checked</Checkbox>
        <RadioGroup label="Kind" defaultValue="a">
          <Radio value="a">A</Radio>
        </RadioGroup>
      </>,
    );
    for (const input of document.querySelectorAll("input")) {
      // jsdom computes no layout: this guards the class; the E2E sweep guards the effect.
      expect(input.closest("label")?.classList.contains("relative")).toBe(true);
    }
  });
});
