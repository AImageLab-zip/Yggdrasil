/**
 * A replay's clock. Display time runs from 0 at the first step; by default it is compressed (each
 * gap between two steps lasts at most `GAP_CAP` seconds at 1×, so the agent's thinking does not
 * leave the screen still for minutes), or it follows the run's own clock (`real`).
 */

/** The longest a gap between two steps lasts in compressed time, in seconds at 1×. */
export const GAP_CAP = 2;
/** How long a caption stays on screen without a newer one, in seconds of wall time. */
export const CAPTION_SECONDS = 6;
/** Display time after the last step, so its caption and commit card are seen. */
export const TAIL = 3;
export const SPEEDS = [0.5, 1, 2, 4] as const;
export type Speed = (typeof SPEEDS)[number];

/** Each step's display time, from 0 at the first step. */
export function displayTimes(stepTimes: readonly number[], real: boolean, cap = GAP_CAP): number[] {
  const times: number[] = [];
  let at = 0;
  for (const [n, t] of stepTimes.entries()) {
    if (n > 0) {
      const gap = Math.max(0, t - (stepTimes[n - 1] ?? t));
      at += real ? gap : Math.min(gap, cap);
    }
    times.push(at);
  }
  return times;
}

/** The last step whose display time is at or before `time`; -1 before the first. */
export function stepAt(times: readonly number[], time: number): number {
  let [low, high] = [0, times.length - 1];
  if (high < 0 || time < (times[0] ?? 0)) return -1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((times[middle] ?? 0) <= time + 1e-9) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * The `say` step to show as the caption: the latest one (`say`), while it is less than
 * `CAPTION_SECONDS` old on screen. The display clock runs at `speed`, in compressed and in real
 * time alike, so a caption lasts `CAPTION_SECONDS × speed` of display time.
 */
export function captionStep(
  say: number | null,
  times: readonly number[],
  time: number,
  speed: number,
): number | null {
  if (say === null) return null;
  return time - (times[say] ?? 0) <= CAPTION_SECONDS * speed ? say : null;
}

export interface ClockState {
  /** Display time, seconds. */
  readonly time: number;
  /** The step shown (-1 before the first). */
  readonly step: number;
  readonly playing: boolean;
  readonly speed: Speed;
  readonly real: boolean;
  /** Each step's display time, as `real` has it. */
  readonly times: readonly number[];
  /** The display time at the end. */
  readonly total: number;
}

/** Schedules the next animation frame; injectable for tests. */
export type FrameScheduler = (run: (now: number) => void) => () => void;

const animationFrames: FrameScheduler = (run) => {
  const id = requestAnimationFrame(run);
  return () => cancelAnimationFrame(id);
};

/**
 * The player's clock: play, pause, speed, seek and step, as an external store (`subscribe`,
 * `getSnapshot`) so that only what shows the time renders on every frame.
 */
export class ReplayClock {
  private state: ClockState;
  private readonly listeners = new Set<() => void>();
  private cancel: (() => void) | null = null;
  private last: number | null = null;

  constructor(
    private readonly stepTimes: readonly number[],
    private readonly schedule: FrameScheduler = animationFrames,
  ) {
    const times = displayTimes(stepTimes, false);
    this.state = {
      time: 0,
      step: stepAt(times, 0),
      playing: false,
      speed: 1,
      real: false,
      times,
      total: (times.at(-1) ?? 0) + TAIL,
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): ClockState => this.state;

  private set(change: Partial<ClockState>): void {
    const next = { ...this.state, ...change };
    if (change.time !== undefined || change.times !== undefined) {
      next.step = stepAt(next.times, next.time);
    }
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  play(): void {
    if (this.state.playing) return;
    // At the end, playing starts again from the beginning.
    if (this.state.time >= this.state.total) this.set({ time: 0 });
    this.set({ playing: true });
    this.last = null;
    this.tick();
  }

  pause(): void {
    this.cancel?.();
    this.cancel = null;
    if (this.state.playing) this.set({ playing: false });
  }

  toggle(): void {
    if (this.state.playing) this.pause();
    else this.play();
  }

  private tick(): void {
    this.cancel = this.schedule((now) => {
      if (!this.state.playing) return;
      const elapsed = this.last === null ? 0 : Math.max(0, (now - this.last) / 1000);
      this.last = now;
      this.advance(elapsed);
      if (this.state.playing) this.tick();
    });
  }

  /** Moves the playing clock on by `seconds` of wall time (scaled by the speed). */
  advance(seconds: number): void {
    const time = Math.min(this.state.total, this.state.time + seconds * this.state.speed);
    this.set({ time });
    if (time >= this.state.total) this.pause();
  }

  seek(time: number): void {
    this.set({ time: Math.min(this.state.total, Math.max(0, time)) });
  }

  /** Shows step `n` (its display time). */
  goTo(n: number): void {
    const { times } = this.state;
    if (times.length === 0) return;
    const at = Math.min(times.length - 1, Math.max(0, n));
    this.seek(times[at] ?? 0);
  }

  /** The next step whose display time is later than now. */
  forward(): void {
    const { times, time } = this.state;
    const next = times.findIndex((when) => when > time + 1e-9);
    if (next >= 0) this.seek(times[next] ?? time);
    else this.seek(this.state.total);
  }

  /** The step before the one shown (the first step of an earlier display time). */
  back(): void {
    const { times, time } = this.state;
    const current = stepAt(times, time);
    const shownAt = current >= 0 ? (times[current] ?? 0) : 0;
    // Within a moment of a step's time, back goes to the one before it.
    const from = time - shownAt > 0.25 ? shownAt : shownAt - 1e-6;
    const before = stepAt(times, from);
    this.seek(before >= 0 ? (times[before] ?? 0) : 0);
  }

  setSpeed(speed: Speed): void {
    this.set({ speed });
  }

  /** Real time or compressed; the step shown stays the same. */
  setReal(real: boolean): void {
    if (real === this.state.real) return;
    const { step, time, times } = this.state;
    const into = step >= 0 ? time - (times[step] ?? 0) : 0;
    const next = displayTimes(this.stepTimes, real);
    const at = step >= 0 ? (next[step] ?? 0) : 0;
    const following = step >= 0 && step + 1 < next.length ? (next[step + 1] ?? at) : at + TAIL;
    this.set({
      real,
      times: next,
      total: (next.at(-1) ?? 0) + TAIL,
      // Still on the same step: short of the next one.
      time: Math.min(at + into, Math.max(at, following - 1e-3)),
    });
  }

  dispose(): void {
    this.pause();
    this.listeners.clear();
  }
}
