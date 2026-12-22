import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UndoStack, WorkspaceShell } from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it } from "vitest";
import { messages } from "../i18n/index.ts";
import { toasts } from "../toasts.ts";
import { ClearButton } from "./ClearButton.tsx";

afterEach(() => {
  cleanup();
  for (const toast of toasts.visibleToasts) toasts.close(toast.key);
});

/** A mask of some voxels, cleared as one step of the undo stack (as `labelmaps.clear` does). */
function mask(stack: UndoStack) {
  const state = { voxels: 12 };
  const clear = () => {
    if (state.voxels === 0) return false;
    const before = state.voxels;
    state.voxels = 0;
    stack.push({
      label: "Clear the mask",
      undo: () => {
        state.voxels = before;
      },
      redo: () => {
        state.voxels = 0;
      },
    });
    return true;
  };
  return { state, clear };
}

function renderButton(stack: UndoStack, onClear: () => boolean | undefined, undoable?: string) {
  render(
    <IntlProvider locale="en" messages={messages}>
      <WorkspaceShell header={null} worklist={null} taskPanel={null} undo={stack}>
        <ClearButton
          title="Clear the mask of Tumour?"
          label="Clear the mask"
          description="Removes every label from the mask."
          onClear={onClear}
          {...(undoable !== undefined && { undoable })}
          data-guide="clear"
        />
      </WorkspaceShell>
    </IntlProvider>,
  );
}

const titles = () => toasts.visibleToasts.map((toast) => toast.content.title);

describe("ClearButton", () => {
  it("clears at once what one undo restores, and offers Undo in a toast", async () => {
    const stack = new UndoStack();
    const { state, clear } = mask(stack);
    renderButton(stack, clear, "Mask cleared.");
    await userEvent.click(screen.getByRole("button", { name: "Clear the mask" }));
    // No question: the work is gone from the screen and one step away.
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(state.voxels).toBe(0);
    expect(titles()).toEqual(["Mask cleared."]);
    toasts.visibleToasts[0]?.content.action?.onAction();
    expect(state.voxels).toBe(12);
  });

  it("takes the toast away once another change follows: its Undo is this step's only", async () => {
    const stack = new UndoStack();
    const { state, clear } = mask(stack);
    renderButton(stack, clear, "Mask cleared.");
    await userEvent.click(screen.getByRole("button", { name: "Clear the mask" }));
    expect(titles()).toHaveLength(1);
    stack.push({ label: "A stroke", undo: () => {}, redo: () => {} });
    expect(titles()).toEqual([]);
    expect(state.voxels).toBe(0);
  });

  it("says nothing when there was nothing to clear", async () => {
    const stack = new UndoStack();
    const { state, clear } = mask(stack);
    state.voxels = 0;
    renderButton(stack, clear, "Mask cleared.");
    await userEvent.click(screen.getByRole("button", { name: "Clear the mask" }));
    expect(titles()).toEqual([]);
  });

  it("asks first where clearing is not one undo step", async () => {
    const stack = new UndoStack();
    let cleared = false;
    renderButton(stack, () => {
      cleared = true;
      return undefined;
    });
    await userEvent.click(screen.getByRole("button", { name: "Clear the mask" }));
    expect(screen.getByRole("alertdialog", { name: "Clear the mask of Tumour?" })).toBeDefined();
    expect(cleared).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(cleared).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Clear the mask" }));
    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(cleared).toBe(true);
    expect(titles()).toEqual([]);
  });
});
