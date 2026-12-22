import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { WorkspaceAssist } from "./assist.ts";
import { AssistProvider, useLeaveTask, useSmartSegmentLeave } from "./SmartSegmentLeave.tsx";

afterEach(cleanup);

const TITLE = "Keep the smart segment result?";

function Next({ go }: { go: () => void }) {
  const leave = useLeaveTask();
  return (
    <button type="button" onClick={() => leave(go)}>
      Next task
    </button>
  );
}

/** A page with result `first` of the tool, which Accept leaves as `accepted`. */
function setUp(first: WorkspaceAssist["result"], accepted: WorkspaceAssist["result"] = null) {
  const go = vi.fn();
  const accept = vi.fn();
  const discard = vi.fn();
  let settle: (result: WorkspaceAssist["result"]) => void = () => {};
  function Page() {
    const [result, setResult] = useState(first);
    settle = setResult;
    const assist = {
      result,
      accept: () => {
        accept();
        setResult(accepted);
        return true;
      },
      discard: () => {
        discard();
        setResult(null);
      },
    } as unknown as WorkspaceAssist;
    return (
      <AssistProvider assist={assist} leaving={useSmartSegmentLeave(assist)}>
        <Next go={go} />
      </AssistProvider>
    );
  }
  render(
    <IntlProvider locale="en" messages={messages}>
      <Page />
    </IntlProvider>,
  );
  return { go, accept, discard, settle: (r: WorkspaceAssist["result"]) => settle(r) };
}
const leave = () => userEvent.click(screen.getByRole("button", { name: "Next task" }));
const asked = () => screen.queryByRole("alertdialog", { name: TITLE });

test("without a result to keep, leaving asks nothing", async () => {
  for (const result of [null, "empty"] as const) {
    const { go } = setUp(result);
    await leave();
    expect(asked()).toBeNull();
    expect(go).toHaveBeenCalledTimes(1);
    cleanup();
  }
});

test("Keep accepts the result, then goes on", async () => {
  const { go, accept, discard } = setUp("preview");
  await leave();
  expect(asked()).not.toBeNull();
  expect(go).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(accept).toHaveBeenCalledTimes(1);
  expect(discard).not.toHaveBeenCalled();
  expect(go).toHaveBeenCalledTimes(1);
  expect(asked()).toBeNull();
});

test("Keep waits for the mask to open; a mask that cannot change keeps the reader there", async () => {
  const opening = setUp("preview", "opening");
  await leave();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(opening.go).not.toHaveBeenCalled();
  act(() => opening.settle(null));
  expect(opening.go).toHaveBeenCalledTimes(1);
  cleanup();
  const locked = setUp("preview", "locked");
  await leave();
  await userEvent.click(screen.getByRole("button", { name: "Keep" }));
  expect(locked.go).not.toHaveBeenCalled();
  expect(asked()).toBeNull();
});

test("Discard goes on without it; Escape stays", async () => {
  const { go, accept, discard } = setUp("preview");
  await leave();
  await userEvent.keyboard("{Escape}");
  expect(asked()).toBeNull();
  expect(go).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();
  await leave();
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(discard).toHaveBeenCalledTimes(1);
  expect(accept).not.toHaveBeenCalled();
  expect(go).toHaveBeenCalledTimes(1);
});
