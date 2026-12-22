import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderEditor, renderInput } from "@yggdrasil/plugin-api/testing";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { describe, expect, test } from "vitest";
import { multipleChoice, ordinalScale, singleChoice, yesNo } from "../src/index.ts";

const options = [
  { id: "melanoma", name: "Melanoma" },
  { id: "nevus", name: "Nevus" },
  // An encrypted name renders through the text lookup.
  { id: "other", name: { enc: "AAAA", id: "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d77", epoch: 1 } },
] as const;
const scale = [
  { id: "1", name: "Poor" },
  { id: "2", name: "Adequate" },
  { id: "3", name: "Good" },
] as const;

describe("single choice input", () => {
  test("selects with arrows and number keys, marks required, shows errors", async () => {
    const user = userEvent.setup();
    const onChange = renderInput(
      singleChoice,
      { options: [...options] },
      { required: true, errorMessage: "Answer this." },
    );
    const group = screen.getByRole("radiogroup", { name: "Field" });
    expect(within(group).getByRole("radio", { name: "Encrypted name" })).toBeTruthy();
    expect(screen.getByText("Answer this.")).toBeTruthy();
    await user.tab();
    await user.keyboard("{ArrowDown}");
    expect(onChange).toHaveBeenLastCalledWith({ choice: "nevus" });
    await user.keyboard("3");
    expect(onChange).toHaveBeenLastCalledWith({ choice: "other" });
    await user.keyboard("1");
    expect(onChange).toHaveBeenLastCalledWith({ choice: "melanoma" });
    expect(within(group).getByRole("radio", { name: "Melanoma" })).toHaveProperty("checked", true);
    // Digits beyond the options and digits with modifiers do nothing.
    await user.keyboard("7{Control>}2{/Control}");
    expect(onChange).toHaveBeenCalledTimes(3);
    await expectNoAxeViolations();
  });
});

describe("the options' number keys", () => {
  const shownKeys = () =>
    [...document.querySelectorAll("[data-keys] kbd")].map((key) => key.textContent);

  test("show on every kind of question, a short scale included, while the digits answer it", () => {
    renderInput(ordinalScale, { scale: [...scale] }, { takesKeys: true });
    expect(shownKeys()).toEqual(["1", "2", "3"]);
    cleanup();
    renderInput(yesNo, {}, { takesKeys: true });
    expect(shownKeys()).toEqual(["1", "2"]);
    cleanup();
    renderInput(singleChoice, { options: [...options] }, { takesKeys: true });
    expect(shownKeys()).toEqual(["1", "2", "3"]);
    cleanup();
    // Another question takes them: hidden, unless the focus comes here.
    renderInput(singleChoice, { options: [...options] });
    expect(shownKeys()).toEqual([]);
    for (const key of document.querySelectorAll("kbd")) {
      expect(key.classList.contains("invisible")).toBe(true);
    }
  });
});

describe("clearing an optional answer", () => {
  test("marks the options processors propose, without answering", () => {
    const onChange = renderInput(
      singleChoice,
      { options: [...options] },
      { proposed: [{ choice: "nevus" }] },
    );
    expect(screen.getByRole("radio", { name: /^Nevus ?Proposed by a processor$/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Melanoma" })).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });

  test("a Clear button empties an optional single choice or ordinal answer", async () => {
    const user = userEvent.setup();
    const onChange = renderInput(
      singleChoice,
      { options: [...options] },
      { initial: { choice: "nevus" } },
    );
    await user.click(screen.getByRole("button", { name: "Clear Field" }));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    expect(screen.queryByRole("button", { name: "Clear Field" })).toBeNull();
  });

  test("none for a required or unanswered field", () => {
    renderInput(ordinalScale, { scale: [...scale] }, { required: true, initial: { level: "2" } });
    expect(screen.queryByRole("button", { name: "Clear Field" })).toBeNull();
  });
});

describe("multiple choice input", () => {
  test("toggles with Space and number keys; an empty selection is unanswered", async () => {
    const user = userEvent.setup();
    const onChange = renderInput(multipleChoice, {
      options: [...options],
      minSelected: 1,
      maxSelected: 2,
    });
    expect(screen.getByRole("group", { name: "Field" })).toBeTruthy();
    expect(screen.getByText("Select 1–2.")).toBeTruthy();
    await user.tab();
    await user.keyboard(" ");
    expect(onChange).toHaveBeenLastCalledWith({ choices: ["melanoma"] });
    await user.keyboard("3");
    // Choices follow the option order.
    await user.keyboard("2");
    expect(onChange).toHaveBeenLastCalledWith({ choices: ["melanoma", "nevus", "other"] });
    await user.keyboard("1");
    await user.keyboard("2");
    await user.keyboard("3");
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    await expectNoAxeViolations();
  });
});

describe("yes/no input", () => {
  test("is a radio group of Yes and No; 1 and 2 pick, pressing again clears", async () => {
    const user = userEvent.setup();
    const onChange = renderInput(yesNo, {}, { required: true });
    expect(screen.getByRole("radiogroup", { name: "Field" })).toBeTruthy();
    await user.tab();
    await user.keyboard("2");
    expect(onChange).toHaveBeenLastCalledWith({ value: false });
    expect(screen.getByRole("radio", { name: "No" }).getAttribute("aria-checked")).toBe("true");
    await user.keyboard("1");
    expect(onChange).toHaveBeenLastCalledWith({ value: true });
    // Focus stays on the first button: Space toggles Yes off again.
    await user.keyboard(" ");
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    await expectNoAxeViolations();
  });
});

describe("ordinal scale input", () => {
  test("moves with arrow keys, selects with Space and number keys", async () => {
    const user = userEvent.setup();
    const onChange = renderInput(ordinalScale, { scale: [...scale] }, { initial: { level: "1" } });
    expect(screen.getByRole("radio", { name: "Poor" }).getAttribute("aria-checked")).toBe("true");
    await user.tab();
    await user.keyboard("{ArrowRight}{ArrowRight} ");
    expect(onChange).toHaveBeenLastCalledWith({ level: "3" });
    await user.keyboard("2");
    expect(onChange).toHaveBeenLastCalledWith({ level: "2" });
    await expectNoAxeViolations();
  });
});

describe("a long ordinal scale", () => {
  test("is a list, never a ragged row, and keeps its number keys", async () => {
    const user = userEvent.setup();
    const long = ["1", "2", "3", "4", "5"].map((id) => ({ id, name: `Level ${id}` })) as [
      { id: string; name: string },
      { id: string; name: string },
      ...{ id: string; name: string }[],
    ];
    const onChange = renderInput(ordinalScale, { scale: long });
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(5);
    expect(radios.every((radio) => radio.tagName === "INPUT")).toBe(true);
    await user.click(screen.getByText("Level 1"));
    expect(onChange).toHaveBeenLastCalledWith({ level: "1" });
    await user.keyboard("5");
    expect(onChange).toHaveBeenLastCalledWith({ level: "5" });
    await expectNoAxeViolations();
  });
});

describe("options editor", () => {
  test("edits names and IDs, flags bad IDs, adds, reorders and removes", async () => {
    const user = userEvent.setup();
    const onChange = renderEditor(singleChoice, { options: [...options] });
    const names = screen.getAllByRole("textbox", { name: "Name" });
    expect(names.map((n) => (n as HTMLInputElement).value)).toEqual([
      "Melanoma",
      "Nevus",
      "Encrypted name",
    ]);
    // Removing stops at the schema's minimum of two options.
    await user.click(screen.getByRole("button", { name: "Remove Encrypted name" }));
    expect(onChange).toHaveBeenLastCalledWith({ options: options.slice(0, 2) });
    expect(screen.getByRole("button", { name: "Remove Nevus" })).toHaveProperty("disabled", true);

    await user.click(screen.getByRole("button", { name: "Add" }));
    const ids = screen.getAllByRole("textbox", { name: "ID" });
    expect((ids[2] as HTMLInputElement).value).toBe("option-3");
    await user.type(screen.getAllByRole("textbox", { name: "Name" })[2] as HTMLElement, "Other");
    // A new option's ID follows its name until an ID is typed; the others keep theirs.
    expect((ids[2] as HTMLInputElement).value).toBe("other");
    await user.type(screen.getAllByRole("textbox", { name: "Name" })[0] as HTMLElement, "s");
    expect((ids[0] as HTMLInputElement).value).toBe("melanoma");
    await user.clear(screen.getAllByRole("textbox", { name: "Name" })[0] as HTMLElement);
    await user.type(screen.getAllByRole("textbox", { name: "Name" })[0] as HTMLElement, "Melanoma");
    await user.clear(ids[2] as HTMLElement);
    await user.type(ids[2] as HTMLElement, "nevus");
    expect(screen.getByText("This ID is already used.")).toBeTruthy();
    await user.clear(ids[2] as HTMLElement);
    await user.type(ids[2] as HTMLElement, "-x");
    expect(screen.getByText(/^Start with a letter or digit/)).toBeTruthy();
    await user.clear(ids[2] as HTMLElement);
    await user.type(ids[2] as HTMLElement, "other");

    // Keyboard: reach "Move Other up" and press it.
    screen.getByRole("button", { name: "Move Other up" }).focus();
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith({
      options: [options[0], { id: "other", name: "Other" }, options[1]],
    });
    await expectNoAxeViolations();
  });

  test("edits the display of an option's code, and only of options with one", async () => {
    const user = userEvent.setup();
    const code = { system: "http://snomed.info/sct", code: "372244006" };
    const onChange = renderEditor(singleChoice, {
      options: [{ ...options[0], code: { ...code, display: "Melanoma" } }, options[1]],
    });
    const displays = screen.getAllByRole("textbox", { name: "Code display" });
    expect(displays).toHaveLength(1);
    expect(screen.getByText("Code 372244006 of http://snomed.info/sct")).toBeTruthy();
    await user.type(displays[0] as HTMLElement, " (malignant)");
    expect(onChange.mock.lastCall?.[0].options[0].code).toEqual({
      ...code,
      display: "Melanoma (malignant)",
    });
    await user.clear(displays[0] as HTMLElement);
    expect(onChange.mock.lastCall?.[0].options[0].code).toEqual(code);
    await expectNoAxeViolations();
  });

  test("multiple choice bounds are optional numbers", async () => {
    const user = userEvent.setup();
    const onChange = renderEditor(multipleChoice, { options: [...options], maxSelected: 2 });
    const max = screen.getByRole("textbox", { name: "Maximum selected" });
    await user.click(screen.getByRole("textbox", { name: "Minimum selected" }));
    // From empty, the first step lands on the lower bound.
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(onChange).toHaveBeenLastCalledWith({ options, maxSelected: 2, minSelected: 1 });
    await user.clear(max);
    await user.tab();
    expect(onChange).toHaveBeenLastCalledWith({ options, minSelected: 1 });
    await expectNoAxeViolations();
  });

  test("ordinal levels are edited lowest first", async () => {
    const user = userEvent.setup();
    const onChange = renderEditor(ordinalScale, { scale: [...scale] });
    expect(screen.getByRole("group", { name: "Levels, lowest first" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Move Good up" }));
    expect(onChange).toHaveBeenLastCalledWith({ scale: [scale[0], scale[2], scale[1]] });
    await expectNoAxeViolations();
  });
});
