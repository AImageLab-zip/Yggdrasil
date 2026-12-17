import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { parseReplay } from "./document.ts";
import { syntheticReplay } from "./fixture.ts";
import { clockOf, ReplayControls } from "./ReplayPlayer.tsx";
import { replayFrames } from "./state.ts";
import { type FrameScheduler, ReplayClock } from "./time.ts";

afterEach(cleanup);

const doc = parseReplay(syntheticReplay());
const { stepObjects } = replayFrames(doc);

function setUp() {
  let pending: ((now: number) => void) | null = null;
  const schedule: FrameScheduler = (run) => {
    pending = run;
    return () => {
      pending = null;
    };
  };
  const clock = new ReplayClock(
    doc.steps.map(({ t }) => t),
    schedule,
  );
  const onClose = vi.fn();
  const onLarge = vi.fn();
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <ReplayControls
        doc={doc}
        clock={clock}
        stepObjects={stepObjects}
        large={false}
        onLarge={onLarge}
        onClose={onClose}
      />
    </IntlProvider>,
  );
  const frame = (now: number) =>
    act(() => {
      const run = pending;
      pending = null;
      run?.(now);
    });
  return { clock, onClose, onLarge, frame, view };
}

describe("ReplayControls", () => {
  it("plays, pauses and shows the run's time", async () => {
    const user = userEvent.setup();
    const { clock, frame } = setUp();
    expect(screen.getByText(/0:00 \/ 0:43 · Step 1 of 15/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Play" }));
    expect(clock.getSnapshot().playing).toBe(true);
    frame(0);
    frame(3000);
    // Three display seconds: step 2 (t 5, its 4 s gap held to 2 s).
    expect(clock.getSnapshot().step).toBe(2);
    expect(screen.getByText(/0:05 \/ 0:43 · Step 3 of 15/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Pause" }));
    expect(clock.getSnapshot().playing).toBe(false);
  });

  it("steps, changes speed and time, and closes", async () => {
    const user = userEvent.setup();
    const { clock, onClose, onLarge } = setUp();
    await user.click(screen.getByRole("button", { name: "Next step" }));
    expect(clock.getSnapshot().step).toBe(1);
    await user.click(screen.getByRole("button", { name: "Next step" }));
    expect(clock.getSnapshot().step).toBe(2);
    await user.click(screen.getByRole("button", { name: "Previous step" }));
    expect(clock.getSnapshot().step).toBe(1);
    await user.click(screen.getByRole("radio", { name: "4×" }));
    expect(clock.getSnapshot().speed).toBe(4);
    await user.click(screen.getByRole("button", { name: "Real time" }));
    expect(clock.getSnapshot().real).toBe(true);
    expect(clock.getSnapshot().step).toBe(1);
    await user.click(screen.getByRole("button", { name: "Large captions" }));
    expect(onLarge).toHaveBeenCalledWith(true);
    await user.click(screen.getByRole("button", { name: "Close replay" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("moves with the position slider and marks each commit", async () => {
    const user = userEvent.setup();
    const { clock, view } = setUp();
    const slider = screen.getByRole("slider", { name: "Position" });
    act(() => {
      slider.focus();
    });
    await user.keyboard("{End}");
    expect(clock.getSnapshot().time).toBe(clock.getSnapshot().total);
    expect(view.container.querySelectorAll('[data-guide="replay-commit-mark"]')).toHaveLength(2);
    await expectNoAxeViolations();
  });

  it("writes times as minutes and seconds", () => {
    expect(clockOf(0)).toBe("0:00");
    expect(clockOf(75.9)).toBe("1:15");
    expect(clockOf(3725)).toBe("1:02:05");
  });
});
