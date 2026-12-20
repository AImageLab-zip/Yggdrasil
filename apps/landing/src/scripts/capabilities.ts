/**
 * The capability pictures (`components/CapabilityArt.astro`).
 *
 * In a `[data-cap-group]` (the home page's row) every picture loops: its sequence, then a hold on
 * its end state, then again, each `CYCLE_MS`, the pictures out of phase. One control in the group
 * (`[data-cap-toggle]`) pauses and plays them all, for the rest of the page view; they also pause
 * while the group is off screen. A picture outside a group (the models page) plays once, under 5 s,
 * when it comes into view. With reduced motion, or without this script, every picture shows its
 * end state and never moves.
 */

const CYCLE_MS = 6500; // the longest sequence moves for about 4.2 s; the rest is the hold
const PHASE_MS = CYCLE_MS / 6; // six pictures, evenly out of phase
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** Run a picture's sequence from its start. */
function restart(art: HTMLElement): void {
  delete art.dataset.play;
  void art.offsetWidth; // let the browser see the change, so the animations start again
  art.dataset.play = "";
}

/** One looping picture: when its cycle began, and the timer to its next start. */
class Loop {
  private began: number;
  private timer = 0;
  private stoppedAt: number | undefined;

  constructor(
    private readonly art: HTMLElement,
    delay: number,
  ) {
    // Not started yet: as if a cycle began `CYCLE_MS - delay` ago, held in its end state.
    const now = performance.now();
    this.began = now - (CYCLE_MS - delay);
    this.stoppedAt = now;
  }

  private run = (): void => {
    restart(this.art);
    this.began = performance.now();
    this.timer = window.setTimeout(this.run, CYCLE_MS);
  };

  stop(): void {
    if (this.stoppedAt !== undefined) return;
    clearTimeout(this.timer);
    this.stoppedAt = performance.now();
    this.art.dataset.paused = "";
  }

  go(): void {
    if (this.stoppedAt === undefined) return;
    const elapsed = this.stoppedAt - this.began;
    this.began = performance.now() - elapsed;
    this.stoppedAt = undefined;
    delete this.art.dataset.paused;
    this.timer = window.setTimeout(this.run, Math.max(0, CYCLE_MS - elapsed));
  }
}

if (!reduceMotion.matches && "IntersectionObserver" in window) {
  // The groups: loop, under their control.
  for (const group of document.querySelectorAll<HTMLElement>("[data-cap-group]")) {
    const loops = [...group.querySelectorAll<HTMLElement>("[data-cap]")].map(
      (art, k) => new Loop(art, k * PHASE_MS),
    );
    const toggle = group.querySelector<HTMLButtonElement>("[data-cap-toggle]");
    let paused = false;
    let visible = false;
    const apply = () => {
      for (const loop of loops) {
        if (paused || !visible) loop.stop();
        else loop.go();
      }
    };
    if (toggle) {
      toggle.hidden = false;
      toggle.addEventListener("click", () => {
        paused = !paused;
        toggle.toggleAttribute("data-paused", paused);
        toggle.setAttribute(
          "aria-label",
          (paused ? toggle.dataset.labelPlay : toggle.dataset.labelPause) ?? "",
        );
        apply();
      });
    }
    new IntersectionObserver(
      (entries) => {
        visible = entries.some((entry) => entry.isIntersecting);
        apply();
      },
      { threshold: 0.1 },
    ).observe(group);
  }

  // The others: once, when they come into view.
  const once = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        once.unobserve(entry.target);
        restart(entry.target as HTMLElement);
      }
    },
    { threshold: 0.6 },
  );
  for (const art of document.querySelectorAll<HTMLElement>("[data-cap]")) {
    if (!art.closest("[data-cap-group]")) once.observe(art);
  }
}

// A module, so its names do not collide with the other page scripts.
export {};
