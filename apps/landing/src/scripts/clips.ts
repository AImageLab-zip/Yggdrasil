/**
 * The home page's clip stages (`components/ModelsStage.astro` and the workspace loop): a
 * `[data-clips]` root with one or more `[data-clip]` screens and, for several, a tab for each.
 *
 * A stage plays while it is on the screen. With several clips it moves to the next when one ends,
 * except while the pointer or the focus is in the stage: then the clip on the screen repeats. The
 * pause button stops it until it is pressed again. A clip's video is fetched when the stage comes
 * near, the next one's while the current plays; until it can play, the clip's still is shown. With
 * reduced motion nothing plays, and the stills change with the tabs, until the visitor presses play.
 */

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
const webm = document.createElement("video").canPlayType('video/webm; codecs="av01.0.08M.10"');

class ClipStage {
  private readonly screens: HTMLElement[];
  private readonly videos: HTMLVideoElement[];
  private readonly tabs: HTMLButtonElement[];
  private readonly notes: HTMLElement[];
  private readonly button: HTMLButtonElement | null;
  private current = 0;
  /** The visitor's choice; it still waits while the stage is off the screen. */
  private playing = !reduceMotion.matches;
  private onScreen = false;
  private pointer = false;
  private raf = 0;

  constructor(private readonly root: HTMLElement) {
    const all = <T extends HTMLElement>(selector: string) => [
      ...root.querySelectorAll<T>(selector),
    ];
    this.screens = all("[data-clip]");
    this.videos = this.screens.map((s) => s.querySelector("video") as HTMLVideoElement);
    this.tabs = all<HTMLButtonElement>("[data-tab]");
    this.notes = all("[data-note]");
    this.button = root.querySelector<HTMLButtonElement>("[data-pause]");

    this.videos.forEach((video, k) => {
      video.addEventListener("ended", () => this.ended(k));
      video.addEventListener("playing", () => {
        video.hidden = false;
      });
    });
    this.tabs.forEach((tab, k) => {
      tab.addEventListener("click", () => this.select(k));
      tab.addEventListener("keydown", (event) => this.key(event, k));
    });
    this.button?.addEventListener("click", () => {
      this.playing = !this.playing;
      this.apply();
    });
    root.addEventListener("pointerenter", (event) => {
      this.pointer = event.pointerType === "mouse";
    });
    root.addEventListener("pointerleave", () => {
      this.pointer = false;
    });
    reduceMotion.addEventListener("change", () => {
      this.playing = !reduceMotion.matches;
      if (reduceMotion.matches) for (const video of this.videos) video.hidden = true;
      this.apply();
    });
    // Near the window: fetch the first clip. In it: play.
    const near = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        near.disconnect();
        if (this.playing) this.load(this.current);
      },
      { rootMargin: "100px" },
    );
    near.observe(root);
    new IntersectionObserver(
      ([entry]) => {
        this.onScreen = entry?.isIntersecting ?? false;
        this.apply();
      },
      { threshold: 0.2 },
    ).observe(this.screens[0]?.parentElement ?? root);
    if (this.button) this.button.hidden = false;
    this.apply();
  }

  private load(k: number): void {
    const video = this.videos[k];
    if (!video || video.src) return;
    video.src = `${this.screens[k]?.dataset.clip}.${webm ? "webm" : "mp4"}`;
    video.preload = "auto";
  }

  /** Whether the stage stays on its clip: someone is looking at it, or it is the only one. */
  private get held(): boolean {
    return this.screens.length < 2 || this.pointer || this.root.contains(document.activeElement);
  }

  private ended(k: number): void {
    if (k !== this.current || !this.playing) return;
    if (this.held) this.apply();
    else this.select((k + 1) % this.screens.length);
  }

  private key(event: KeyboardEvent, k: number): void {
    const n = this.tabs.length;
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    const to =
      event.key === "Home" ? 0 : event.key === "End" ? n - 1 : step ? (k + step + n) % n : -1;
    if (to < 0) return;
    event.preventDefault();
    this.tabs[to]?.focus();
    this.select(to);
  }

  private select(k: number): void {
    if (k !== this.current) {
      this.videos[this.current]?.pause();
      this.current = k;
      const video = this.videos[k];
      if (video) {
        video.currentTime = 0;
        // Its first frame if it is there, else the still until it is.
        video.hidden = !this.playing || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA;
      }
      this.screens.forEach((screen, i) => {
        screen.hidden = i !== k;
      });
      this.notes.forEach((note, i) => {
        note.toggleAttribute("aria-hidden", false);
        if (i !== k) note.setAttribute("aria-hidden", "true");
      });
      this.tabs.forEach((tab, i) => {
        tab.setAttribute("aria-selected", String(i === k));
        tab.tabIndex = i === k ? 0 : -1;
        tab.style.removeProperty("--played");
      });
      const tab = this.tabs[k];
      if (tab) this.root.querySelector("[data-panel]")?.setAttribute("aria-labelledby", tab.id);
    }
    this.apply();
  }

  /** Bring the video, the button and the progress line in step with the state. */
  private apply(): void {
    const video = this.videos[this.current];
    this.root.dataset.playing = String(this.playing);
    const { labelPause, labelPlay } = this.button?.dataset ?? {};
    this.button?.setAttribute("aria-label", (this.playing ? labelPause : labelPlay) ?? "");
    cancelAnimationFrame(this.raf);
    if (!video) return;
    if (!this.playing || !this.onScreen) {
      video.pause();
      return;
    }
    this.load(this.current);
    video.play().then(
      () => {
        if (this.videos.length > 1) this.load((this.current + 1) % this.videos.length);
      },
      (error: DOMException) => {
        // Interrupted by a pause or another clip: nothing to do. Refused: the still stays.
        if (error.name !== "NotAllowedError") return;
        this.playing = false;
        this.apply();
      },
    );
    const tab = this.tabs[this.current];
    if (!tab) return;
    const tick = () => {
      if (video.duration) {
        tab.style.setProperty("--played", String(video.currentTime / video.duration));
      }
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }
}

if ("IntersectionObserver" in window) {
  for (const root of document.querySelectorAll<HTMLElement>("[data-clips]")) new ClipStage(root);
}

// A module, so its names do not collide with the other page scripts.
export {};
