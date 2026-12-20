/**
 * The home page's stage (see `components/HeroStage.astro`). No dependencies.
 *
 * On load it picks one of the runs at random and plays its video (muted, inline), then the next run
 * and so on, round the list. Only the first run's video loads at once; the next one is fetched
 * while the current one plays. Each caption is typed in small chunks as the video reaches it (the
 * typing follows the video's clock, so pausing pauses it); the finished sentence is announced once.
 * The agent's pointer follows the place it works on, frame by frame (`run-<token>.json`). One
 * button pauses and plays; the model buttons switch run. With reduced motion nothing plays by
 * itself: the chosen run's final still and its last caption, whole, until the reader presses play.
 */

interface Caption {
  t: number;
  text: string;
}
interface HeroRun {
  token: string;
  model: string;
  short: string;
  cost: string;
  costNote: string;
  duration: number;
  captions: Caption[];
  alt: string;
}
interface Pointer {
  fps: number;
  frames: number;
  pointer: ([number, number] | null)[];
}

const ASPECT = 1200 / 800;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** A caption as typed chunks: a word or a piece of one, each with the moment it appears (s). */
function chunks(text: string): { text: string; at: number }[] {
  // A small deterministic generator per caption, so the rhythm is irregular but the same each time.
  let seed = 7;
  for (const ch of text) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) >>> 0;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const out: { text: string; at: number }[] = [];
  let at = 0.15;
  for (const word of text.match(/\S+\s*/g) ?? []) {
    let rest = word;
    while (rest.length > 0) {
      const size = rest.length <= 5 ? rest.length : 2 + Math.floor(next() * 3);
      const piece = rest.slice(0, size);
      rest = rest.slice(size);
      at += 0.03 + next() * 0.07 + (/[.,:·]\s*$/.test(piece) ? 0.12 : 0);
      out.push({ text: piece, at });
    }
  }
  return out;
}

class Stage {
  private readonly runs: HeroRun[];
  private readonly strings: Record<string, string>;
  private readonly base: string;
  private readonly picture: HTMLElement;
  private readonly poster: HTMLImageElement;
  private readonly still: HTMLImageElement;
  private readonly videos: HTMLVideoElement[];
  private readonly cursor: HTMLElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly typed: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly said: HTMLElement;
  /**
   * Whether the visitor has used the hero (pause, play or a model). Until then the run plays
   * unattended and the captions are not announced: a polite announcement every few seconds would
   * talk over the rest of the page. The run is also written out as text under the stage.
   */
  private engaged = false;
  private readonly format: "webm" | "mp4";
  private current = 0;
  /** The video element showing the current run. */
  private shown = 0;
  private playing = false;
  private raf = 0;
  private caption = -1;
  private typing: { text: string; at: number }[] = [];
  private typedCount = -1;
  private readonly pointers = new Map<string, Promise<Pointer | undefined>>();
  private pointer: Pointer | undefined;

  constructor(private readonly root: HTMLElement) {
    this.runs = JSON.parse(root.dataset.runs ?? "[]") as HeroRun[];
    this.strings = JSON.parse(root.dataset.strings ?? "{}") as Record<string, string>;
    this.base = root.dataset.base ?? "/hero3d/";
    const get = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector) as T;
    this.picture = get("[data-picture]");
    this.poster = get<HTMLImageElement>("[data-poster]");
    this.still = get<HTMLImageElement>("[data-still]");
    this.videos = [...root.querySelectorAll<HTMLVideoElement>("[data-video]")];
    this.cursor = get("[data-cursor]");
    this.pauseButton = get<HTMLButtonElement>("[data-pause]");
    this.typed = get("[data-typed]");
    this.sizer = get("[data-sizer]");
    this.said = get("[data-said]");
    const probe = document.createElement("video");
    this.format = probe.canPlayType('video/webm; codecs="vp9"') ? "webm" : "mp4";
    if (this.runs.length === 0) return;

    this.current = Math.floor(Math.random() * this.runs.length);
    this.pauseButton.hidden = false;
    this.pauseButton.addEventListener("click", () => {
      this.engaged = true;
      if (this.playing) this.pause();
      else this.play();
    });
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-agent]")) {
      button.addEventListener("click", () => {
        this.engaged = true;
        this.switchTo(Number(button.dataset.agent));
      });
    }
    for (const video of this.videos) {
      video.addEventListener("ended", () => {
        if (video === this.videos[this.shown]) this.next();
      });
    }
    new ResizeObserver(() => this.tick(false)).observe(this.picture);
    reduceMotion.addEventListener("change", () => {
      if (reduceMotion.matches) this.pause();
    });

    this.showRun();
    this.reflect();
    if (reduceMotion.matches) this.showFinal();
    else this.play();
  }

  private get run(): HeroRun {
    return this.runs[this.current] as HeroRun;
  }

  private get video(): HTMLVideoElement {
    return this.videos[this.shown] as HTMLVideoElement;
  }

  private src(index: number): string {
    return `${this.base}turn-${this.runs[index]?.token}.${this.format}`;
  }

  private loadPointer(index: number): Promise<Pointer | undefined> {
    const token = this.runs[index]?.token ?? "";
    let got = this.pointers.get(token);
    if (!got) {
      got = fetch(`${this.base}run-${token}.json`)
        .then((r) => (r.ok ? (r.json() as Promise<Pointer>) : undefined))
        .catch(() => undefined);
      this.pointers.set(token, got);
    }
    return got;
  }

  /** The labels of the current run: model, cost, the pressed model button, the text list. */
  private showRun(): void {
    const run = this.run;
    this.setText("[data-model]", run.model);
    const cost = this.root.querySelector<HTMLElement>("[data-cost]");
    if (cost) {
      // The short label on screen; its full meaning for pointers (title) and screen readers.
      const shown = document.createElement("span");
      shown.setAttribute("aria-hidden", "true");
      shown.textContent = run.cost;
      const full = document.createElement("span");
      full.className = "sr-only";
      full.textContent = run.costNote;
      cost.title = run.costNote;
      cost.replaceChildren(shown, full);
    }
    this.setText("[data-cursor-tag]", run.short);
    for (const button of this.root.querySelectorAll<HTMLElement>("[data-agent]")) {
      const on = Number(button.dataset.agent) === this.current;
      button.setAttribute("aria-pressed", String(on));
      // On a phone the strip scrolls sideways: bring the playing model into it (the strip only,
      // never the page).
      const strip = button.parentElement;
      if (on && strip && strip.scrollWidth > strip.clientWidth) {
        const left = button.offsetLeft - strip.offsetLeft;
        if (
          left < strip.scrollLeft ||
          left + button.offsetWidth > strip.scrollLeft + strip.clientWidth
        ) {
          strip.scrollLeft = left - 8;
        }
      }
    }
    for (const list of document.querySelectorAll<HTMLElement>("[data-steps]")) {
      list.hidden = Number(list.dataset.steps) !== this.current;
    }
    this.caption = -1;
    this.pointer = undefined;
    void this.loadPointer(this.current).then((p) => {
      if (this.runs[this.current]?.token === run.token) this.pointer = p;
    });
    this.root.dataset.ready = "true";
  }

  private setText(selector: string, text: string): void {
    const el = this.root.querySelector(selector);
    if (el) el.textContent = text;
  }

  /** Show caption `k` of the current run: the sizer holds the whole line (no layout shift). */
  private setCaption(k: number, whole: boolean): void {
    const text = this.run.captions[k]?.text ?? "";
    this.caption = k;
    this.sizer.textContent = text;
    this.typing = chunks(text);
    this.typedCount = -1;
    if (whole) {
      this.typed.textContent = text;
      this.typed.dataset.typing = "false";
      this.announce(text);
    }
  }

  private typeTo(elapsed: number): void {
    let n = 0;
    while (n < this.typing.length && (this.typing[n]?.at ?? 0) <= elapsed) n++;
    if (n === this.typedCount) return;
    this.typedCount = n;
    this.typed.textContent = this.typing
      .slice(0, n)
      .map((c) => c.text)
      .join("");
    const done = n >= this.typing.length;
    this.typed.dataset.typing = String(!done);
    if (done) this.announce(this.sizer.textContent ?? "");
  }

  private announce(text: string): void {
    if (this.engaged && this.said.textContent !== text) this.said.textContent = text;
  }

  /** Reduced motion (or a failed video): the run's end state, still, with its last caption. */
  private showFinal(): void {
    const run = this.run;
    const at = (w: number, ext: string) =>
      `${this.base}final-${run.token}${w === 800 ? "-800" : ""}.${ext}`;
    const ext = (this.poster.currentSrc || this.poster.src).endsWith(".avif") ? "avif" : "webp";
    this.still.sizes = this.poster.sizes;
    this.still.srcset = `${at(800, ext)} 800w, ${at(1600, ext)} 1600w`;
    this.still.src = at(1600, ext);
    this.still.alt = run.alt;
    this.still.hidden = false;
    this.poster.hidden = true;
    for (const video of this.videos) {
      video.hidden = true;
      video.pause();
    }
    this.cursor.hidden = true;
    this.setCaption(run.captions.length - 1, true);
  }

  private play(): void {
    const video = this.video;
    if (!video.src.endsWith(this.src(this.current))) {
      video.src = this.src(this.current);
      video.preload = "auto";
    }
    this.playing = true;
    this.reflect();
    video
      .play()
      .then(() => {
        if (!this.playing) return;
        video.hidden = false;
        this.poster.hidden = true;
        this.still.hidden = true;
        for (const other of this.videos) if (other !== video) other.hidden = true;
        this.tick(true);
      })
      .catch(() => {
        // Autoplay refused (or the file failed): show the end state instead.
        this.playing = false;
        this.reflect();
        this.showFinal();
      });
  }

  private pause(): void {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    for (const video of this.videos) video.pause();
    this.reflect();
  }

  private reflect(): void {
    this.root.dataset.playing = String(this.playing);
    this.pauseButton.setAttribute(
      "aria-label",
      (this.playing ? this.strings.pause : this.strings.play) ?? "",
    );
    this.pauseButton.setAttribute("aria-pressed", String(!this.playing));
  }

  private next(): void {
    this.switchTo((this.current + 1) % this.runs.length);
  }

  /** Run `index`, in the spare video element (already loaded when it was prefetched). */
  private switchTo(index: number): void {
    const wasPlaying = this.playing || !reduceMotion.matches;
    cancelAnimationFrame(this.raf);
    for (const video of this.videos) video.pause();
    this.current = index;
    const spare = (this.shown + 1) % this.videos.length;
    const video = this.videos[spare] as HTMLVideoElement;
    if (!video.src.endsWith(this.src(index))) video.src = this.src(index);
    video.currentTime = 0;
    this.shown = spare;
    this.showRun();
    if (reduceMotion.matches && !this.playing) {
      this.showFinal();
      return;
    }
    if (wasPlaying) this.play();
  }

  /** Prefetch the next run's video into the spare element, and its pointer track. */
  private prefetch(): void {
    const index = (this.current + 1) % this.runs.length;
    const spare = this.videos[(this.shown + 1) % this.videos.length] as HTMLVideoElement;
    if (!spare.src.endsWith(this.src(index))) {
      spare.preload = "auto";
      spare.src = this.src(index);
    }
    void this.loadPointer(index);
  }

  private tick(loop: boolean): void {
    cancelAnimationFrame(this.raf);
    const step = () => {
      const video = this.video;
      if (video.hidden) {
        // A still is shown (reduced motion, or no video): its caption stays, no pointer.
        this.cursor.hidden = true;
        return;
      }
      const time = video.currentTime;
      const run = this.run;
      // The caption: the last one whose time has come, typed as far as the clock has gone.
      let k = 0;
      run.captions.forEach((c, j) => {
        if (c.t <= time + 0.02) k = j;
      });
      if (k !== this.caption) this.setCaption(k, false);
      this.typeTo(time - (run.captions[k]?.t ?? 0));
      this.placeCursor(time);
      if (time > run.duration / 2) this.prefetch();
      if (loop && this.playing) this.raf = requestAnimationFrame(step);
    };
    if (loop) this.raf = requestAnimationFrame(step);
    else step();
  }

  /** Pin the agent's pointer on the place it works on, inside the drawn (covering) picture. */
  private placeCursor(time: number): void {
    const p = this.pointer;
    const video = this.video;
    const at =
      p && !video.hidden ? p.pointer[Math.min(p.frames - 1, Math.floor(time * p.fps))] : null;
    const box = this.picture.getBoundingClientRect();
    if (!at || box.width === 0 || box.height === 0) {
      this.cursor.hidden = true;
      return;
    }
    // object-fit: cover, placed by object-position (percentages).
    const scale = Math.max(box.width / ASPECT, box.height);
    const w = scale * ASPECT;
    const h = scale;
    const [px, py] = getComputedStyle(video)
      .objectPosition.split(" ")
      .map((v) => Number.parseFloat(v) / 100);
    const left = (box.width - w) * (px ?? 0.5) + at[0] * w;
    const top = (box.height - h) * (py ?? 0.5) + at[1] * h;
    if (left < 8 || top < 8 || left > box.width - 40 || top > box.height - 24) {
      this.cursor.hidden = true;
      return;
    }
    // The picture is not mirrored in a right-to-left page: the offset is from the inline start.
    const start = getComputedStyle(this.root).direction === "rtl" ? box.width - left : left;
    const offset = this.picture.offsetLeft;
    this.cursor.style.setProperty("--px", `${(start + offset).toFixed(1)}px`);
    this.cursor.style.setProperty("--py", `${(top + this.picture.offsetTop).toFixed(1)}px`);
    this.cursor.hidden = false;
  }
}

for (const root of document.querySelectorAll<HTMLElement>("[data-hero]")) new Stage(root);
