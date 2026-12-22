/**
 * The home page's stage (see `components/HeroStage.astro`). No dependencies.
 *
 * On load it plays the first scan's video (muted, inline), then the next and so on, round the list.
 * Only the first video loads at once; each next one is fetched while the current one plays. A scan
 * does not cut to the next: the new one is wiped in over the old, behind a line of pixels, so one of
 * the two is always on the stage (a video that is not ready yet leaves the old one up). Each caption
 * is typed in small chunks as the video reaches it (the typing follows the video's clock, so pausing
 * pauses it); the finished sentence is announced once. The pointer follows the place being drawn,
 * frame by frame (`track-<scene>.json`), tagged with whoever draws it, and rings when the reader
 * clicks. The tabs (arrow keys, Home, End) select a scan, one button pauses and plays, and playback
 * stops while the stage is off the screen. With reduced motion nothing plays by itself and nothing
 * wipes: each scan is its final still with its last caption, until the visitor presses play.
 *
 * Windows of 1600 px and more get the scans in their own square framing (`data-wide`, the same query
 * as the stylesheet's), from the `square/` folder; crossing that width restarts the current scan.
 */

interface Caption {
  t: number;
  text: string;
}
interface HeroRun {
  token: string;
  title: string;
  duration: number;
  captions: Caption[];
  alt: string;
}
/** Per frame: where the pointer is (0..1 of the frame from the top-left), whose it is, a click. */
type Frame = [[number, number] | null, "agent" | "reader" | null, boolean];
interface Pointer {
  fps: number;
  frames: number;
  pointer: Frame[];
}

/** The wipe from one scan to the next (ms), and how long before the end it starts (s). */
const WIPE = 950;
const EARLY = 0.9;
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
  private readonly root3d: string;
  private readonly wide: MediaQueryList;
  private readonly picture: HTMLElement;
  private readonly poster: HTMLImageElement;
  private readonly still: HTMLImageElement;
  private readonly videos: HTMLVideoElement[];
  private readonly tabs: HTMLButtonElement[];
  private readonly cursor: HTMLElement;
  private readonly tag: HTMLElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly typed: HTMLElement;
  private readonly sizer: HTMLElement;
  private readonly said: HTMLElement;
  /**
   * Whether the visitor has used the hero (pause, play or a scene). Until then the scene plays
   * unattended and the captions are not announced: a polite announcement every few seconds would
   * talk over the rest of the page. The run is also written out as text under the stage.
   */
  private engaged = false;
  private readonly format: "webm" | "mp4";
  private wiping: Animation[] = [];
  private finishWipe: (() => void) | undefined;
  /** The visitor wants it to play; it still waits while the stage is off the screen. */
  private onScreen = true;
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
    this.runs = JSON.parse(root.dataset.scenes ?? "[]") as HeroRun[];
    this.strings = JSON.parse(root.dataset.strings ?? "{}") as Record<string, string>;
    this.root3d = root.dataset.base ?? "/hero3d/";
    this.wide = matchMedia(root.dataset.wide ?? "not all");
    const get = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector) as T;
    this.picture = get("[data-picture]");
    this.poster = get<HTMLImageElement>("[data-poster]");
    this.still = get<HTMLImageElement>("[data-still]");
    this.videos = [...root.querySelectorAll<HTMLVideoElement>("[data-video]")];
    this.tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-scene]")];
    this.cursor = get("[data-cursor]");
    this.tag = get("[data-cursor-tag]");
    this.pauseButton = get<HTMLButtonElement>("[data-pause]");
    this.typed = get("[data-typed]");
    this.sizer = get("[data-sizer]");
    this.said = get("[data-said]");
    const probe = document.createElement("video");
    this.format = probe.canPlayType('video/webm; codecs="av01.0.08M.08"') ? "webm" : "mp4";
    if (this.runs.length === 0) return;

    this.pauseButton.hidden = false;
    this.pauseButton.addEventListener("click", () => {
      this.engaged = true;
      if (this.playing) this.pause();
      else this.play();
    });
    this.tabs.forEach((tab, k) => {
      tab.addEventListener("click", () => this.select(k));
      tab.addEventListener("keydown", (event) => {
        const rtl = getComputedStyle(root).direction === "rtl";
        const n = this.tabs.length;
        const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[event.key];
        const to =
          event.key === "Home" ? 0 : event.key === "End" ? n - 1 : step ? (k + step + n) % n : -1;
        if (to < 0) return;
        event.preventDefault();
        this.tabs[to]?.focus();
        this.select(to);
      });
    });
    for (const video of this.videos) {
      video.addEventListener("ended", () => {
        if (video === this.video && this.playing) this.next();
      });
    }
    new IntersectionObserver(([entry]) => {
      this.onScreen = entry?.isIntersecting ?? true;
      if (!this.playing) return;
      if (this.onScreen) this.resume();
      else this.hold();
    }).observe(this.picture);
    new ResizeObserver(() => this.tick(false)).observe(this.picture);
    reduceMotion.addEventListener("change", () => {
      if (reduceMotion.matches) this.pause();
    });
    this.wide.addEventListener("change", () => this.reframe());

    this.showRun();
    this.reflect();
    if (reduceMotion.matches) this.showFinal();
    else this.play();
  }

  /** The folder of the framing this window shows. */
  private get base(): string {
    return this.wide.matches ? `${this.root3d}square/` : this.root3d;
  }

  /** The window crossed the page's width: the current scan again, in the other framing. */
  private reframe(): void {
    this.settle();
    this.pointers.clear();
    this.showRun();
    if (this.playing) this.start(this.video);
    else this.showFinal();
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

  /** Give `video` a scan, and its name, by which the stylesheet softens its rim. */
  private load(video: HTMLVideoElement, index: number): void {
    const src = this.src(index);
    if (!video.src.endsWith(src)) video.src = src;
    video.dataset.scan = this.runs[index]?.token;
  }

  private loadPointer(index: number): Promise<Pointer | undefined> {
    const token = this.runs[index]?.token ?? "";
    let got = this.pointers.get(token);
    if (!got) {
      got = fetch(`${this.base}track-${token}.json`)
        .then((r) => (r.ok ? (r.json() as Promise<Pointer>) : undefined))
        .catch(() => undefined);
      this.pointers.set(token, got);
    }
    return got;
  }

  /** The labels of the current scene: the pressed scene button, the text list. */
  private showRun(): void {
    const run = this.run;
    this.tabs.forEach((tab, k) => {
      const on = k === this.current;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      tab.style.setProperty("--played", "0");
      if (on) this.root.querySelector("[data-panel]")?.setAttribute("aria-labelledby", tab.id);
    });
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

  /** Reduced motion (or a failed video): the scene's end state, still, with its last caption. */
  private showFinal(): void {
    const run = this.run;
    const at = (w: number, ext: string) =>
      `${this.base}final-${run.token}${w === 800 ? "-800" : ""}.${ext}`;
    const ext = (this.poster.currentSrc || this.poster.src).endsWith(".avif") ? "avif" : "webp";
    this.still.sizes = this.wide.matches ? "42rem" : this.poster.sizes;
    this.still.srcset = `${at(800, ext)} 800w, ${at(1440, ext)} ${this.wide.matches ? 1280 : 1440}w`;
    this.still.src = at(1440, ext);
    this.still.alt = run.alt;
    this.still.dataset.scan = run.token;
    this.still.hidden = false;
    this.poster.hidden = true;
    this.settle();
    for (const video of this.videos) {
      video.hidden = true;
      video.pause();
    }
    this.cursor.hidden = true;
    this.tabs[this.current]?.style.setProperty("--played", "1");
    this.setCaption(run.captions.length - 1, true);
  }

  private select(index: number): void {
    this.engaged = true;
    if (index === this.current && this.playing) return;
    if (index === this.current && !this.still.hidden && reduceMotion.matches) return;
    if (index === this.current) this.play();
    else this.switchTo(index);
  }

  private play(): void {
    this.playing = true;
    this.reflect();
    this.start(this.video);
  }

  /** Play `video` and, once it has a frame, put it on the stage: over the last one, if any. */
  private start(video: HTMLVideoElement): void {
    this.load(video, this.current);
    video.preload = "auto";
    if (video.ended) video.currentTime = 0;
    video
      .play()
      .then(() => {
        // Another scan was picked, or it was paused, while this one was loading.
        if (video !== this.video || !video.src.endsWith(this.src(this.current))) return;
        if (video.hidden) this.reveal(video);
        if (!this.playing || !this.onScreen) this.hold();
        this.tick(this.playing);
      })
      .catch((error: DOMException) => {
        // An interrupted start (a pause, a new source) is not a failure.
        if (error.name === "AbortError" || video !== this.video) return;
        // Autoplay refused (or the file failed): show the end state instead.
        this.playing = false;
        this.reflect();
        this.showFinal();
      });
  }

  /** Bring `video` in over what is on the stage: behind a line of pixels, or at once. */
  private reveal(video: HTMLVideoElement): void {
    this.settle();
    const other = this.videos.find((v) => v !== video);
    const over = !this.poster.hidden && this.current === 0 ? undefined : other;
    const box = video.parentElement as HTMLElement;
    video.hidden = false;
    const done = () => {
      for (const animation of this.wiping) animation.cancel();
      this.wiping = [];
      this.finishWipe = undefined;
      delete box.dataset.wiping;
      box.style.zIndex = "";
      this.poster.hidden = true;
      this.still.hidden = true;
      if (other) {
        other.pause();
        other.hidden = true;
      }
    };
    if (!over || reduceMotion.matches) {
      done();
      return;
    }
    box.style.zIndex = "1";
    box.dataset.wiping = "true";
    const timing = {
      duration: WIPE,
      easing: "cubic-bezier(0.6, 0, 0.2, 1)",
      fill: "both" as const,
    };
    // The frame slides in and its picture slides back by as much: the picture stays put while its
    // edge, with the line of pixels on it, crosses the stage.
    const slide = (el: HTMLElement, from: string) =>
      el.animate([{ transform: `translateX(${from})` }, { transform: "translateX(0%)" }], timing);
    const cut = slide(box, "100%");
    this.wiping = [cut, slide(video, "-100%")];
    this.finishWipe = done;
    cut.onfinish = () => {
      if (this.wiping[0] === cut) done();
    };
  }

  /** End a wipe in progress at once, on the scan it was bringing in. */
  private settle(): void {
    this.finishWipe?.();
  }

  private hold(): void {
    cancelAnimationFrame(this.raf);
    for (const video of this.videos) video.pause();
    for (const animation of this.wiping) animation.pause();
  }

  private resume(): void {
    for (const animation of this.wiping) animation.play();
    this.start(this.video);
  }

  private pause(): void {
    this.playing = false;
    this.hold();
    this.settle();
    this.reflect();
  }

  private reflect(): void {
    this.root.dataset.playing = String(this.playing);
    this.pauseButton.setAttribute(
      "aria-label",
      (this.playing ? this.strings.pause : this.strings.play) ?? "",
    );
  }

  private next(): void {
    this.switchTo((this.current + 1) % this.runs.length);
  }

  /** Scan `index`, in the spare video element (already loaded when it was prefetched). */
  private switchTo(index: number): void {
    this.settle();
    cancelAnimationFrame(this.raf);
    this.current = index;
    this.shown = (this.shown + 1) % this.videos.length;
    const video = this.video;
    video.hidden = true;
    this.cursor.hidden = true;
    this.showRun();
    if (reduceMotion.matches && !this.playing) {
      this.showFinal();
      return;
    }
    if (video.src.endsWith(this.src(index))) video.currentTime = 0;
    this.setCaption(0, false);
    this.play();
  }

  /** Prefetch the next scene's video into the spare element, and its pointer track. */
  private prefetch(): void {
    const index = (this.current + 1) % this.runs.length;
    const spare = this.videos[(this.shown + 1) % this.videos.length] as HTMLVideoElement;
    spare.preload = "auto";
    this.load(spare, index);
    void this.loadPointer(index);
  }

  /** Whether the next scan can start at once. */
  private ready(): boolean {
    const spare = this.videos[(this.shown + 1) % this.videos.length] as HTMLVideoElement;
    const index = (this.current + 1) % this.runs.length;
    return spare.src.endsWith(this.src(index)) && spare.readyState >= 3;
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
      this.tabs[this.current]?.style.setProperty(
        "--played",
        Math.min(1, time / run.duration).toFixed(4),
      );
      if (time > run.duration * 0.35 && this.wiping.length === 0) this.prefetch();
      // The next scan comes in over the last moment of this one, if it is ready.
      if (loop && this.playing && time > run.duration - EARLY && this.ready()) {
        this.next();
        return;
      }
      if (loop && this.playing) this.raf = requestAnimationFrame(step);
    };
    if (loop) this.raf = requestAnimationFrame(step);
    else step();
  }

  /** Pin the pointer on the place being drawn, inside the drawn (covering) picture. */
  private placeCursor(time: number): void {
    const p = this.pointer;
    const video = this.video;
    const frame =
      p && !video.hidden ? p.pointer[Math.min(p.frames - 1, Math.floor(time * p.fps))] : undefined;
    const [at, who, click] = frame ?? [null, null, false];
    const box = this.picture.getBoundingClientRect();
    if (!at || !who || box.width === 0 || box.height === 0) {
      this.cursor.hidden = true;
      return;
    }
    if (this.cursor.dataset.who !== who) {
      this.cursor.dataset.who = who;
      this.tag.textContent = this.strings[who] ?? "";
    }
    this.cursor.dataset.click = String(click);
    // object-fit: cover, placed by object-position (percentages).
    const aspect = video.videoWidth / video.videoHeight || 1;
    const scale = Math.max(box.width / aspect, box.height);
    const w = scale * aspect;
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
