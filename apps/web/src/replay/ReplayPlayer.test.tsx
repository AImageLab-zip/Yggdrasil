import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { parseReplay } from "./document.ts";
import { syntheticReplay } from "./fixture.ts";
import { clockOf, ReplayControls, ReplayStage } from "./ReplayPlayer.tsx";
import { NO_FRAME, replayFrames } from "./state.ts";
import { type FrameScheduler, ReplayClock } from "./time.ts";

afterEach(cleanup);

const doc = parseReplay(syntheticReplay());
const { frames, names, stepObjects } = replayFrames(doc);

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
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <ReplayControls doc={doc} clock={clock} stepObjects={stepObjects} onClose={onClose} />
    </IntlProvider>,
  );
  const frame = (now: number) =>
    act(() => {
      const run = pending;
      pending = null;
      run?.(now);
    });
  return { clock, onClose, frame, view };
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
    const { clock, onClose } = setUp();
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
    expect(screen.queryByRole("button", { name: "Large captions" })).toBeNull();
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

describe("ReplayStage", () => {
  function stage(time: number) {
    const clock = new ReplayClock(
      doc.steps.map(({ t }) => t),
      () => () => {},
    );
    clock.seek(time);
    const step = clock.getSnapshot().step;
    const replay = {
      status: "ready" as const,
      doc,
      clock,
      names,
      stepObjects,
      step,
      frame: frames[step] ?? NO_FRAME,
      labelmaps: [],
      shapes: [],
      follow: null,
      seek: undefined,
      mismatch: false,
    };
    return render(
      <IntlProvider locale="en" messages={messages}>
        <ReplayStage replay={replay} onClose={() => {}}>
          <div>viewer</div>
        </ReplayStage>
      </IntlProvider>,
    ).container;
  }

  it("shows the agent's words as a subtitle over the viewer, for a few seconds", () => {
    const shown = stage(0);
    const caption = shown.querySelector('[data-guide="replay-caption"]');
    expect(caption?.textContent).toBe("Looking at the scan.");
    expect(caption?.closest('[aria-live="polite"]')).toBeTruthy();
    // Over the viewer, not in the player under it.
    expect(
      shown.querySelector('[data-guide="replay-player"] [data-guide="replay-caption"]'),
    ).toBeNull();
    cleanup();
    // Display second 3 (step 2, the look) is 3 s after the words at 1x: still on; 7 s, gone.
    expect(stage(3).querySelector('[data-guide="replay-caption"]')?.textContent).toBe(
      "Looking at the scan.",
    );
    expect(stage(3).querySelector('[data-guide="replay-status"]')?.textContent).toBe(
      "montage: 8 slices",
    );
    cleanup();
    expect(stage(7).querySelector('[data-guide="replay-caption"]')?.textContent ?? "").toBe("");
  });

  it("shows a commit as a small card with five confidence pips", () => {
    // Step 7 (the liver's commit) is at display second 9.
    const shown = stage(9);
    const card = shown.querySelector('[data-guide="replay-commit"]');
    expect(card?.textContent).toContain("liver");
    expect(card?.textContent).toContain("Good.");
    const pips = card?.querySelector('[data-guide="replay-confidence"]');
    expect(pips?.getAttribute("aria-label")).toBe("Confidence 4/5");
    expect(pips?.querySelectorAll(".bg-white")).toHaveLength(4);
    expect(pips?.children).toHaveLength(5);
  });
});
