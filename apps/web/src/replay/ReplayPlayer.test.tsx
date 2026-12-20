import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectNoAxeViolations } from "@yggdrasil/ui/testing";
import { ShellContext, type ShellContextValue, ShortcutRegistry } from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { parseReplay } from "./document.ts";
import { syntheticReplay } from "./fixture.ts";
import { clockOf, ReplayControls, ReplayKeys, ReplayStage } from "./ReplayPlayer.tsx";
import { ReplayRun } from "./ReplayRun.tsx";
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
  const clockText = () =>
    view.container.querySelector('[data-guide="replay-clock"]')?.textContent ?? "";
  return { clock, onClose, frame, view, clockText };
}

describe("ReplayControls", () => {
  it("plays, pauses and shows the run's time", async () => {
    const user = userEvent.setup();
    const { clock, frame, clockText } = setUp();
    expect(clockText()).toBe("0:00 / 0:43 · Step 1 of 15");
    await user.click(screen.getByRole("button", { name: "Play" }));
    expect(clock.getSnapshot().playing).toBe(true);
    frame(0);
    frame(3000);
    // Three display seconds: step 2 (t 5, its 4 s gap held to 2 s).
    expect(clock.getSnapshot().step).toBe(2);
    expect(clockText()).toBe("0:05 / 0:43 · Step 3 of 15");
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
    // One button goes round the speeds.
    await user.click(screen.getByRole("button", { name: "Speed 1×" }));
    await user.click(screen.getByRole("button", { name: "Speed 2×" }));
    expect(clock.getSnapshot().speed).toBe(4);
    await user.click(screen.getByRole("button", { name: "Speed 4×" }));
    expect(clock.getSnapshot().speed).toBe(0.5);
    await user.click(screen.getByRole("button", { name: "Real time" }));
    expect(clock.getSnapshot().real).toBe(true);
    expect(clock.getSnapshot().step).toBe(1);
    await user.click(screen.getByRole("button", { name: "Close replay" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("moves along the steps with the track's keys and marks each commit", async () => {
    const user = userEvent.setup();
    const { clock, view } = setUp();
    const track = screen.getByRole("slider", { name: "Steps of the run" });
    expect(track.getAttribute("aria-valuemax")).toBe("15");
    act(() => track.focus());
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(clock.getSnapshot().step).toBe(2);
    expect(track.getAttribute("aria-valuenow")).toBe("3");
    expect(track.getAttribute("aria-valuetext")).toBe("Step 3 of 15: Uses montage");
    await user.keyboard("{ArrowLeft}");
    expect(clock.getSnapshot().step).toBe(1);
    await user.keyboard("{PageDown}");
    expect(clock.getSnapshot().step).toBe(11);
    await user.keyboard("{End}");
    expect(clock.getSnapshot().time).toBe(clock.getSnapshot().total);
    await user.keyboard("{Home}");
    expect(clock.getSnapshot().time).toBe(0);
    expect(view.container.querySelectorAll('[data-guide="replay-commit-mark"]')).toHaveLength(2);
    await expectNoAxeViolations();
  });

  it("writes times as minutes and seconds", () => {
    expect(clockOf(0)).toBe("0:00");
    expect(clockOf(75.9)).toBe("1:15");
    expect(clockOf(3725)).toBe("1:02:05");
  });
});

function shownAt(time: number) {
  const clock = new ReplayClock(
    doc.steps.map(({ t }) => t),
    () => () => {},
  );
  clock.seek(time);
  const step = clock.getSnapshot().step;
  return {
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
}

describe("ReplayStage", () => {
  function stage(time: number, next?: { model: string | null; onPlay: () => void }) {
    return render(
      <IntlProvider locale="en" messages={messages}>
        <ReplayStage replay={shownAt(time)} onClose={() => {}} next={next ?? null}>
          <div>viewer</div>
        </ReplayStage>
      </IntlProvider>,
    ).container;
  }

  it("names the model and what it does, and shows its words under the viewer", () => {
    const shown = stage(0);
    const player = shown.querySelector('[data-guide="replay-player"]');
    expect(player?.querySelector('[data-guide="replay-model"]')?.textContent).toBe(
      "synthetic-model",
    );
    // Under the viewer, in the player, and never over it.
    expect(player?.querySelector('[data-guide="replay-caption"]')?.textContent).toBe(
      "Looking at the scan.",
    );
    cleanup();
    // Display second 3 is the look, 3 s after the words at 1×: they still show.
    const later = stage(3);
    expect(later.querySelector('[data-guide="replay-doing"]')?.textContent).toBe("Uses montage");
    expect(later.querySelector('[data-guide="replay-caption"]')?.className).not.toContain(
      "text-fg-muted",
    );
    cleanup();
    // At 7 s they are over: their line stays, dimmed.
    const over = stage(7).querySelector('[data-guide="replay-caption"]');
    expect(over?.textContent).toBe("Looking at the scan.");
    expect(over?.className).toContain("text-fg-muted");
  });

  it("shows a commit as one quiet line with its confidence, and tells it", () => {
    // Step 7 (the liver's commit) is at display second 9.
    const shown = stage(9);
    const line = shown.querySelector('[data-guide="replay-commit"]');
    expect(line?.textContent).toBe("Committed liver");
    expect(line?.querySelectorAll(".bg-white")).toHaveLength(4);
    expect(shown.querySelector('[data-guide="replay-announcer"]')?.textContent).toBe(
      "Committed liver, confidence 4 of 5.",
    );
  });

  it("ends on what the run committed and the run to watch next", async () => {
    const user = userEvent.setup();
    const onPlay = vi.fn();
    const shown = stage(1000, { model: "other-model", onPlay });
    expect(shown.querySelector('[data-guide="replay-commit"]')).toBeNull();
    const end = shown.querySelector('[data-guide="replay-end"]');
    expect(end?.textContent).toContain("2 of 3 objects committed");
    expect(
      [...(end?.querySelectorAll('[data-guide="replay-committed"]') ?? [])].map(
        (tag) => tag.textContent,
      ),
    ).toEqual(["liver", "spleen"]);
    expect(shown.querySelector('[data-guide="replay-announcer"]')?.textContent).toBe(
      "Run finished: 2 of 3 objects committed.",
    );
    await user.click(screen.getByRole("button", { name: "Next run: other-model" }));
    expect(onPlay).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Watch again" })).toBeTruthy();
    await expectNoAxeViolations();
  });
});

describe("ReplayRun", () => {
  it("lists the run's steps, marks the one on screen and jumps to one", async () => {
    const user = userEvent.setup();
    const replay = shownAt(9);
    const view = render(
      <IntlProvider locale="en" messages={messages}>
        <ReplayRun replay={replay} caseName="REP-001" onClose={() => {}} />
      </IntlProvider>,
    );
    const rows = () => view.container.querySelectorAll('[data-guide="replay-step"]');
    expect(rows()).toHaveLength(15);
    expect(view.container.textContent).toContain("claude-code · high effort");
    expect(view.container.textContent).toContain("REP-001");
    const current = view.container.querySelector('[aria-current="step"]');
    expect(current?.textContent).toContain("Commits liver");
    expect(current?.textContent).toContain("Good.");
    await user.click(screen.getByRole("button", { name: /Adds to kidney with a point/ }));
    expect(replay.clock.getSnapshot().step).toBe(9);
    // The words and what became of the objects only.
    await user.click(screen.getByRole("radio", { name: "Words and commits" }));
    expect([...rows()].map((row) => row.getAttribute("data-kind"))).toEqual([
      "say",
      "new-object",
      "commit",
      "new-object",
      "discard",
      "new-object",
      "error",
      "commit",
    ]);
    await expectNoAxeViolations();
  });
});

describe("ReplayKeys", () => {
  it("plays with Space and steps with the arrows, as fallbacks of the workspace's keys", () => {
    const clock = new ReplayClock(
      doc.steps.map(({ t }) => t),
      () => () => {},
    );
    const shortcuts = new ShortcutRegistry(false);
    render(
      <IntlProvider locale="en" messages={messages}>
        <ShellContext.Provider value={{ shortcuts } as unknown as ShellContextValue}>
          <ReplayKeys clock={clock} />
        </ShellContext.Provider>
      </IntlProvider>,
    );
    const press = (key: string) =>
      act(() => {
        shortcuts.handle(new KeyboardEvent("keydown", { key, cancelable: true }));
      });
    expect(shortcuts.list().map(({ group }) => group)).toEqual([
      "Agent replay",
      "Agent replay",
      "Agent replay",
    ]);
    press("ArrowRight");
    press("ArrowRight");
    expect(clock.getSnapshot().step).toBe(2);
    press("ArrowLeft");
    expect(clock.getSnapshot().step).toBe(1);
    press(" ");
    expect(clock.getSnapshot().playing).toBe(true);
    clock.dispose();
  });
});
