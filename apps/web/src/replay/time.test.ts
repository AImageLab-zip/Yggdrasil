import { describe, expect, it } from "vitest";
import {
  CAPTION_SECONDS,
  captionStep,
  displayTimes,
  type FrameScheduler,
  ReplayClock,
  stepAt,
  TAIL,
} from "./time.ts";

const RUN = [0, 1, 11, 11, 70, 71.5];

/** Animation frames run by hand: `frame(ms)` runs the pending one at that time. */
function manualFrames() {
  let pending: ((now: number) => void) | null = null;
  const schedule: FrameScheduler = (run) => {
    pending = run;
    return () => {
      if (pending === run) pending = null;
    };
  };
  const frame = (now: number) => {
    const run = pending;
    pending = null;
    run?.(now);
  };
  return { schedule, frame, pending: () => pending !== null };
}

describe("displayTimes", () => {
  it("caps each gap at 2 seconds, or follows the run", () => {
    expect(displayTimes(RUN, false)).toEqual([0, 1, 3, 3, 5, 6.5]);
    expect(displayTimes(RUN, true)).toEqual([0, 1, 11, 11, 70, 71.5]);
    expect(displayTimes([5, 6], true)).toEqual([0, 1]);
  });

  it("finds the step shown at a time", () => {
    const times = displayTimes(RUN, false);
    expect(stepAt(times, -1)).toBe(-1);
    expect(stepAt(times, 0)).toBe(0);
    expect(stepAt(times, 2.9)).toBe(1);
    // Two steps at one time: the later one shows.
    expect(stepAt(times, 3)).toBe(3);
    expect(stepAt(times, 100)).toBe(5);
    expect(stepAt([], 1)).toBe(-1);
  });
});

describe("ReplayClock", () => {
  it("plays at its speed and stops at the end", () => {
    const frames = manualFrames();
    const clock = new ReplayClock(RUN, frames.schedule);
    expect(clock.getSnapshot()).toMatchObject({ time: 0, step: 0, total: 6.5 + TAIL });
    clock.play();
    frames.frame(1000);
    frames.frame(2000);
    expect(clock.getSnapshot()).toMatchObject({ time: 1, step: 1, playing: true });
    clock.setSpeed(4);
    frames.frame(2500);
    expect(clock.getSnapshot().time).toBe(3);
    expect(clock.getSnapshot().step).toBe(3);
    frames.frame(10_000);
    expect(clock.getSnapshot()).toMatchObject({ time: 6.5 + TAIL, playing: false, step: 5 });
    expect(frames.pending()).toBe(false);
    // Playing at the end starts again.
    clock.play();
    expect(clock.getSnapshot()).toMatchObject({ time: 0, playing: true });
    clock.pause();
    expect(frames.pending()).toBe(false);
  });

  it("steps forward and back through distinct times", () => {
    const clock = new ReplayClock(RUN, manualFrames().schedule);
    clock.forward();
    expect(clock.getSnapshot()).toMatchObject({ time: 1, step: 1 });
    clock.forward();
    expect(clock.getSnapshot()).toMatchObject({ time: 3, step: 3 });
    clock.back();
    expect(clock.getSnapshot()).toMatchObject({ time: 1, step: 1 });
    clock.seek(4);
    clock.back();
    // A second into step 3: back to its start first.
    expect(clock.getSnapshot()).toMatchObject({ time: 3, step: 3 });
    clock.goTo(5);
    expect(clock.getSnapshot().step).toBe(5);
    clock.forward();
    expect(clock.getSnapshot().time).toBe(clock.getSnapshot().total);
  });

  it("keeps the step shown when switching to real time", () => {
    const clock = new ReplayClock(RUN, manualFrames().schedule);
    clock.seek(4);
    expect(clock.getSnapshot().step).toBe(3);
    clock.setReal(true);
    expect(clock.getSnapshot()).toMatchObject({ real: true, step: 3, time: 12 });
    expect(clock.getSnapshot().total).toBe(71.5 + TAIL);
    clock.setReal(false);
    expect(clock.getSnapshot()).toMatchObject({ real: false, step: 3 });
  });

  it("tells its listeners", () => {
    const clock = new ReplayClock(RUN, manualFrames().schedule);
    let calls = 0;
    const off = clock.subscribe(() => calls++);
    clock.seek(2);
    off();
    clock.seek(3);
    expect(calls).toBe(1);
  });
});

describe("captionStep", () => {
  const times = [0, 2, 30];
  it("shows the latest words for a few seconds on screen, at any speed", () => {
    expect(captionStep(null, times, 5, 1)).toBeNull();
    expect(captionStep(1, times, 2 + CAPTION_SECONDS, 1)).toBe(1);
    expect(captionStep(1, times, 2 + CAPTION_SECONDS + 0.1, 1)).toBeNull();
    // At 4×, the display clock runs four times faster: the caption lasts four times longer in it.
    expect(captionStep(1, times, 2 + 4 * CAPTION_SECONDS - 0.1, 4)).toBe(1);
    expect(captionStep(1, times, 2 + 4 * CAPTION_SECONDS + 0.1, 4)).toBeNull();
    expect(captionStep(1, times, 2 + CAPTION_SECONDS / 2 + 0.1, 0.5)).toBeNull();
  });
});
