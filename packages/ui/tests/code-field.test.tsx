import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, test, vi } from "vitest";
import { CodeField, type CodeFieldProps, codeDigits, Dialog, Modal } from "../src/index.ts";
import { expectNoAxeViolations } from "./axe.ts";

const onComplete = vi.fn<(code: string) => void>();

function Code(props: Partial<CodeFieldProps>) {
  const [value, setValue] = useState(props.value ?? "");
  return (
    <CodeField
      label="6-digit code"
      length={6}
      from="authenticator"
      onComplete={onComplete}
      {...props}
      value={value}
      onChange={setValue}
    />
  );
}

/** Renders the field, puts the focus in it and hands back what a test drives. */
async function open(props: Partial<CodeFieldProps> = {}) {
  onComplete.mockClear();
  const view = render(<Code {...props} />);
  const input = screen.getByRole<HTMLInputElement>("textbox");
  const user = userEvent.setup();
  await user.tab();
  const selection = () => [input.selectionStart, input.selectionEnd];
  const drawn = () =>
    [...(view.container.querySelector("[data-code-boxes]")?.children ?? [])].map(
      (box) => box.textContent,
    );
  return { ...view, input, user, selection, drawn };
}

test("codeDigits finds the code in what is pasted", () => {
  expect(codeDigits(" 1234 5678 ", 8)).toBe("12345678");
  expect(codeDigits("Your code is 123-456.", 6)).toBe("123456");
  expect(codeDigits("Valid for 10 minutes: 123 456", 6)).toBe("123456");
  expect(codeDigits("123456 is your code, sent at 12:41", 6)).toBe("123456");
  expect(codeDigits("1234567890", 6)).toBe("123456");
  expect(codeDigits("12", 6)).toBe("12");
  expect(codeDigits("123456", 6)).toBe("123456");
  expect(codeDigits("no digits", 6)).toBe("");
});

describe("CodeField", () => {
  test("is one field to screen readers, whatever it draws", async () => {
    const { rerender, drawn } = await open({ description: "New every 30 seconds." });
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    const input = screen.getByRole("textbox", {
      name: "6-digit code",
      description: "New every 30 seconds.",
    });
    expect(drawn()).toEqual(["", "", "", "", "", ""]);
    await expectNoAxeViolations();
    rerender(<Code description="New every 30 seconds." isInvalid errorMessage="Wrong code." />);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("textbox", { description: /Wrong code\./ })).toBe(input);
    expect(screen.getByText("Wrong code.").closest("[aria-live]")).toBeTruthy();
    await expectNoAxeViolations();
  });

  test("each digit goes to its box, and the last one sends the code, once", async () => {
    const { user, input, drawn } = await open();
    await user.keyboard("12a3 45");
    expect(drawn()).toEqual(["1", "2", "3", "4", "5", ""]);
    expect(onComplete).not.toHaveBeenCalled();
    await user.keyboard("6");
    expect(input.value).toBe("123456");
    await user.keyboard("7x");
    expect(input.value).toBe("123456");
    expect(onComplete.mock.calls).toEqual([["123456"]]);
  });

  test("Backspace goes back a digit at a time", async () => {
    const { user, input, selection } = await open();
    await user.keyboard("1234{Backspace}{Backspace}");
    expect(input.value).toBe("12");
    // On a digit in the middle: it goes, and the one before is next.
    await user.keyboard("345{ArrowLeft}{ArrowLeft}{Backspace}");
    expect(input.value).toBe("1235");
    expect(selection()).toEqual([2, 3]);
  });

  test("the arrows move over the digits, and typing puts one right without sending", async () => {
    const { user, input, selection } = await open();
    await user.keyboard("123456");
    onComplete.mockClear();
    await user.keyboard("{Home}");
    expect(selection()).toEqual([0, 1]);
    await user.keyboard("{ArrowRight}9");
    expect(input.value).toBe("193456");
    expect(selection()).toEqual([2, 3]);
    expect(onComplete).not.toHaveBeenCalled();
    // A letter leaves the digit and the place as they are.
    await user.keyboard("x");
    expect(input.value).toBe("193456");
    expect(selection()).toEqual([2, 3]);
    await user.keyboard("{End}{ArrowLeft}0");
    expect(input.value).toBe("193450");
    expect(onComplete.mock.calls).toEqual([["193450"]]);
  });

  test("a click on a box is a click on its digit", async () => {
    const { input, user, selection, container } = await open();
    await user.keyboard("1234");
    const boxes = [...(container.querySelector("[data-code-boxes]")?.children ?? [])];
    for (const [index, box] of boxes.entries()) {
      box.getBoundingClientRect = () => new DOMRect(index * 40, 0, 36, 44);
    }
    fireEvent.click(input, { clientX: 45, detail: 1 });
    expect(selection()).toEqual([1, 2]);
    // Past the last digit: the first empty box, however far.
    fireEvent.click(input, { clientX: 230, detail: 1 });
    expect(selection()).toEqual([4, 4]);
  });

  test.each([["123 456"], ["123-456"], ["Your code is 123456, valid for 10 minutes."]])(
    "pasting %j anywhere gives the whole code",
    async (text) => {
      const { user, input } = await open();
      await user.keyboard("99{ArrowLeft}");
      await user.paste(text);
      expect(input.value).toBe("123456");
      expect(onComplete.mock.calls).toEqual([["123456"]]);
    },
  );

  test("pasting without digits changes nothing", async () => {
    const { user, input } = await open();
    await user.keyboard("12{ArrowLeft}");
    await user.paste("hello");
    expect(input.value).toBe("12");
  });

  test("a value set from outside, as password managers do, sends the code", async () => {
    const { input } = await open();
    fireEvent.input(input, { target: { value: "492817" } });
    expect(onComplete.mock.calls).toEqual([["492817"]]);
  });

  test("a refused code keeps the focus and is typed over", async () => {
    const { user, input, selection, rerender, container } = await open();
    await user.keyboard("123456");
    input.blur();
    rerender(<Code isInvalid errorMessage="Wrong code." />);
    expect(document.activeElement).toBe(input);
    expect(selection()).toEqual([0, 6]);
    expect(container.querySelectorAll("[data-code-boxes] > [class*='bg-error']")).toHaveLength(6);
    await user.keyboard("7");
    expect(input.value).toBe("7");
  });

  test("an unfinished code is finished, not started again", async () => {
    const { user, input, rerender } = await open();
    await user.keyboard("123");
    rerender(<Code isInvalid errorMessage="The code has 6 digits." />);
    await user.keyboard("4");
    expect(input.value).toBe("1234");
  });

  test("password managers can tell the authenticator's code from one that was sent", () => {
    // Bitwarden 2026.11.2: never the authenticator's code where an attribute says recovery or
    // backup; the person's address where one says email or login; hidden below 0.1 opacity.
    const attributes = (from: CodeFieldProps["from"]) => {
      const { unmount } = render(<Code from={from} label="Code" />);
      const input = screen.getByRole("textbox");
      const seen = { all: [...input.attributes].map((a) => a.value).join(" "), input };
      unmount();
      return seen;
    };
    const app = attributes("authenticator");
    const sent = attributes("message");
    for (const { input, all } of [app, sent]) {
      expect(input.getAttribute("autocomplete")).toBe("one-time-code");
      expect(input.getAttribute("inputmode")).toBe("numeric");
      expect(input.getAttribute("type")).toBe("text");
      expect(all).not.toMatch(/e-?mail|login|user|opacity-0/i);
    }
    expect(app.input.getAttribute("name")).toBe("totp");
    expect(app.all).not.toMatch(/recovery|backup/);
    expect(app.input.hasAttribute("data-1p-ignore")).toBe(false);
    expect(sent.input.getAttribute("name")).toBe("code");
    expect(sent.all).toMatch(/recovery/);
    expect(sent.input.hasAttribute("data-1p-ignore")).toBe(true);
  });
});

test("a dialog says it is modal, so password managers put their menu inside it", async () => {
  render(
    <Modal isOpen>
      <Dialog title="Confirm it's you">
        <Code />
      </Dialog>
    </Modal>,
  );
  expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
  await expectNoAxeViolations();
});
