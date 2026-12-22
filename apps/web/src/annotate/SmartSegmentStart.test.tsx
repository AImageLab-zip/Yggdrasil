import { act, cleanup, render, screen } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { SessionStatus } from "../processors/session.ts";
import type { WorkspaceAssist } from "./assist.ts";
import { SmartSegment } from "./SmartSegment.tsx";
import { AssistProvider, useSmartSegmentLeave } from "./SmartSegmentLeave.tsx";

const NOW = Date.parse("2026-12-22T12:00:00Z");
beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** The smart segment panel of a session in `status`, whose processor was last seen `seen` ms ago. */
function show(status: SessionStatus, seen: number) {
  const processor = {
    processor: {
      id: "p",
      status: "active",
      created: "2026-01-01T00:00:00Z",
      lastSeenAt: new Date(NOW - seen).toISOString(),
    },
    descriptor: { name: "Region grow" },
  };
  const assist = {
    status,
    on: { taskId: "organ", labelId: "a", processorId: "p" },
    offers: () => true,
    framesFor: () => false,
    processorsFor: () => [processor],
    strokes: [],
    latency: null,
    result: null,
    proposal: null,
    error: null,
  } as unknown as WorkspaceAssist;
  function Page() {
    return (
      <AssistProvider assist={assist} leaving={useSmartSegmentLeave(assist)}>
        <SmartSegment
          task={{ id: "organ" } as never}
          target={{ kind: "series", id: "s" } as never}
          labels={[]}
          kind="labelmap"
          canWrite
          shown={false}
          text={(name) => String(name)}
        />
      </AssistProvider>
    );
  }
  render(
    <IntlProvider locale="en" messages={messages}>
      <Page />
    </IntlProvider>,
  );
}
const lines = () => screen.getAllByRole("status").map((line) => line.textContent);
const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

test("a session whose processor starts on demand reads as starting, not as unanswered", () => {
  show({ kind: "waiting" }, 5_000);
  expect(lines()).toEqual(["Starting the processor…"]);
  pass(15_000);
  expect(lines()).toEqual([
    "Starting the processor…",
    "Starting can take one or two minutes. Use Region grow (L) meanwhile.",
  ]);
  pass(105_000);
  expect(lines()).toHaveLength(2);
  // Three minutes are more than a start takes.
  pass(65_000);
  expect(lines()).toEqual([
    "Starting the processor…",
    "The processor has not started yet: its machine may be busy or off. Use Region grow (L), or ask whoever runs it.",
  ]);
});

test("a processor not heard of for minutes is said to be off at once", () => {
  show({ kind: "waiting" }, 2 * 3_600_000);
  expect(lines()).toEqual([
    "Waiting for the processor…",
    "Last seen 2 hours ago. No processor is answering: it may be off. Use Region grow (L), or ask whoever runs it.",
  ]);
});

test("once the processor connected, nothing about its start stays", () => {
  show({ kind: "loading" }, 5_000);
  pass(200_000);
  expect(lines()).toEqual(["Opening the series…"]);
});
