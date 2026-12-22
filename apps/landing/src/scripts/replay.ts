/**
 * The replay player (see `components/ReplayPlayer.astro`). No dependencies. It loads a run only
 * when the reader asks for it, draws each step on a canvas, and never moves by itself before the
 * reader presses play. With reduced motion it steps without the pointer's travel or the mask's
 * resolve.
 */

interface Frame {
  n: number;
  t: number;
  kind: "say" | "view" | "prompt" | "undo" | "discard" | "commit" | "delete" | "edit";
  slice: number;
  mask: number | null;
  view?: [number, number, number];
  text?: string;
  tool?: string;
  positive?: boolean;
  object?: string;
  points?: [number, number][];
  voxels?: number;
  confidence?: number;
}
interface Run {
  model: string;
  harness: string;
  duration: number;
  steps: number;
  shown: number;
  width: number;
  height: number;
  planes: number;
  frames: Frame[];
  masks: Record<string, number[]>[];
}
interface Case {
  id: string;
  kind: "volume" | "video";
  spacing: [number, number, number] | null;
  targets: { id: string; name: string }[];
  images: Record<string, string>;
}
interface Fit {
  width: number;
  scale: number;
  col: number;
  row: number;
  x: number;
  y: number;
  /** Centre column and row, half-axes: the body, for the coarse cells at its edge. */
  ellipse: [number, number, number, number];
}
type Strings = Record<string, string> & {
  tools: Record<string, string>;
  kinds: Record<string, string>;
};

/** The label palette of the design tokens, `--ygg-label-1..8`. */
const LABELS = [
  "#e5484d",
  "#0091ff",
  "#ffb224",
  "#8e4ec6",
  "#30a46c",
  "#f76808",
  "#e93d82",
  "#12a594",
];
const RGB = LABELS.map((hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)));
const MASK_ALPHA = 0.85;
const SPEEDS = [1, 2, 4];
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));

/** How long a step stays on screen at 1×, in ms. */
function dwell(frame: Frame): number {
  switch (frame.kind) {
    case "say":
      return Math.min(1400 + 30 * (frame.text?.length ?? 0), 4600);
    case "view":
      return 700;
    case "prompt":
      return 1600;
    case "commit":
      return 1500 + Math.min(24 * (frame.text?.length ?? 0), 2600);
    default:
      return 1100;
  }
}

class Player {
  private readonly stage: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly strings: Strings;
  private readonly fit: Fit | undefined;
  private base: string;
  private caseId: string;
  private token: string;
  private meta: Case | undefined;
  private run: Run | undefined;
  private index = 0;
  private playing = false;
  private speed = 0;
  private timer = 0;
  private loadId = 0;
  private readonly images = new Map<string, HTMLImageElement>();
  private readonly maskCanvases = new Map<number, HTMLCanvasElement>();
  /** The mask being resolved in: its index, and how coarse it is drawn (voxels per cell; 1 = done). */
  private resolve: { mask: number; cell: number } | undefined;
  private shownMask: number | null = null;

  constructor(private readonly root: HTMLElement) {
    this.stage = root.querySelector<HTMLElement>("[data-stage]")!;
    this.canvas = root.querySelector<HTMLCanvasElement>("[data-canvas]")!;
    this.strings = JSON.parse(root.dataset.strings ?? "{}") as Strings;
    this.fit = root.dataset.fit ? (JSON.parse(root.dataset.fit) as Fit) : undefined;
    this.base = root.dataset.base ?? "/replays/";
    this.caseId = root.dataset.case ?? "";
    this.token = root.dataset.run ?? "";

    this.part("[data-play]")?.addEventListener("click", () => void this.start());
    this.part("[data-toggle]")?.addEventListener("click", () => this.toggle());
    this.part("[data-speed]")?.addEventListener("click", () => this.nextSpeed());
    const timeline = this.part("[data-timeline]");
    timeline?.addEventListener("keydown", (event) => this.onKey(event as KeyboardEvent));
    timeline?.addEventListener("pointerdown", (event) => this.onScrub(event as PointerEvent));
    timeline?.addEventListener("pointermove", (event) => {
      if ((event as PointerEvent).buttons === 1) this.onScrub(event as PointerEvent);
    });
    new ResizeObserver(() => this.draw()).observe(this.stage);
    root.addEventListener("replay:load", (event) => {
      const { caseId, token } = (event as CustomEvent<{ caseId: string; token: string }>).detail;
      void this.load(caseId, token, false);
    });
  }

  private part<T extends HTMLElement = HTMLElement>(selector: string): T | null {
    return this.root.querySelector<T>(selector);
  }

  /** The reader pressed play on the still: load the run, then play it from its first step. */
  private async start(): Promise<void> {
    const button = this.part<HTMLButtonElement>("[data-play]");
    const label = this.part("[data-play-label]");
    const wording = label?.textContent ?? "";
    if (button) button.setAttribute("aria-busy", "true");
    if (label) label.textContent = this.strings.loading ?? "";
    const ok = await this.load(this.caseId, this.token, true);
    if (button) button.removeAttribute("aria-busy");
    if (label) label.textContent = wording;
    if (!ok) return;
    this.part("[data-toggle]")?.focus();
  }

  /** Load a run of a case; show its first step, and play if asked. */
  async load(caseId: string, token: string, play: boolean): Promise<boolean> {
    const id = ++this.loadId;
    this.pause();
    const status = this.part("[data-status]");
    try {
      const dir = `${this.base}${caseId}/`;
      const [meta, run] = await Promise.all([
        this.meta?.id === caseId
          ? Promise.resolve(this.meta)
          : fetch(`${dir}index.json`).then((r) => r.json() as Promise<Case>),
        fetch(`${dir}${token}.json`).then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          return r.json() as Promise<Run>;
        }),
      ]);
      if (id !== this.loadId) return false;
      if (this.caseId !== caseId) this.images.clear();
      this.meta = meta;
      this.run = run;
      this.caseId = caseId;
      this.token = token;
      this.maskCanvases.clear();
      this.shownMask = null;
      this.resolve = undefined;
      this.index = 0;
      await this.image(run.frames[0]?.slice ?? 0);
      if (id !== this.loadId) return false;
    } catch {
      if (status) status.textContent = this.strings.failed ?? "";
      return false;
    }
    if (status) status.textContent = "";
    this.root.dataset.state = "ready";
    this.canvas.hidden = false;
    for (const poster of this.root.querySelectorAll<HTMLElement>("[data-poster]"))
      poster.hidden = true;
    const bar = this.part("[data-bar]");
    const start = this.part("[data-play]");
    // A run is loaded (played, or picked): the controls replace the big play button.
    if (bar) bar.hidden = false;
    if (start) start.hidden = true;
    this.buildTimeline();
    const sentences = (this.run?.frames ?? []).map((frame) => this.sentence(frame));
    this.root.dispatchEvent(
      new CustomEvent("replay:run", {
        detail: { run: this.run, meta: this.meta, sentences },
        bubbles: true,
      }),
    );
    this.show(0, false);
    if (play) this.play();
    return true;
  }

  private image(plane: number): Promise<HTMLImageElement | undefined> {
    const name = this.meta?.images[String(plane)];
    if (!name) return Promise.resolve(undefined);
    const src = `${this.base}${this.caseId}/${name}`;
    const cached = this.images.get(src);
    if (cached?.complete) return Promise.resolve(cached);
    const img = cached ?? new Image();
    this.images.set(src, img);
    return new Promise((resolve) => {
      img.addEventListener("load", () => resolve(img), { once: true });
      img.addEventListener("error", () => resolve(undefined), { once: true });
      if (!cached) img.src = src;
    });
  }

  private buildTimeline(): void {
    const timeline = this.part("[data-timeline]");
    if (!timeline || !this.run) return;
    const targets = this.meta?.targets.map((target) => target.id) ?? [];
    timeline.replaceChildren(
      ...this.run.frames.map((frame) => {
        const cell = document.createElement("span");
        cell.className = `replay-cell ${frame.kind}`;
        const label = frame.object ? targets.indexOf(frame.object) : -1;
        if (frame.kind === "prompt")
          cell.style.setProperty(
            "--cell",
            LABELS[label < 0 ? targets.length % LABELS.length : label] ?? "",
          );
        return cell;
      }),
    );
    timeline.setAttribute("aria-valuemax", String(this.run.frames.length));
  }

  play(): void {
    if (!this.run) return;
    if (this.index >= this.run.frames.length - 1) this.show(0, false);
    this.playing = true;
    this.reflectPlaying();
    this.schedule();
  }

  pause(): void {
    this.playing = false;
    clearTimeout(this.timer);
    this.reflectPlaying();
  }

  private toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  private reflectPlaying(): void {
    const toggle = this.part("[data-toggle]");
    this.root.dataset.playing = String(this.playing);
    const ended = !!this.run && this.index >= this.run.frames.length - 1;
    toggle?.setAttribute(
      "aria-label",
      (this.playing ? this.strings.pause : ended ? this.strings.restart : this.strings.play) ?? "",
    );
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const frame = this.run?.frames[this.index];
    if (!frame || !this.playing) return;
    this.timer = window.setTimeout(
      () => {
        if (!this.run || !this.playing) return;
        if (this.index >= this.run.frames.length - 1) {
          this.pause();
          return;
        }
        this.show(this.index + 1, true);
        this.schedule();
      },
      dwell(frame) / (SPEEDS[this.speed] ?? 1),
    );
  }

  private nextSpeed(): void {
    this.speed = (this.speed + 1) % SPEEDS.length;
    const label = this.part("[data-speed-label]");
    if (label) label.textContent = `${SPEEDS[this.speed]}×`;
    if (this.playing) this.schedule();
  }

  private onKey(event: KeyboardEvent): void {
    if (!this.run) return;
    const last = this.run.frames.length - 1;
    const rtl = getComputedStyle(this.root).direction === "rtl";
    const steps: Record<string, number> = {
      ArrowRight: rtl ? -1 : 1,
      ArrowLeft: rtl ? 1 : -1,
      ArrowUp: 1,
      ArrowDown: -1,
      PageUp: 5,
      PageDown: -5,
    };
    let to: number | undefined;
    if (event.key in steps) to = this.index + (steps[event.key] ?? 0);
    else if (event.key === "Home") to = 0;
    else if (event.key === "End") to = last;
    else if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      this.toggle();
      return;
    }
    if (to === undefined) return;
    event.preventDefault();
    this.pause();
    this.show(Math.max(0, Math.min(last, to)), false);
  }

  private onScrub(event: PointerEvent): void {
    const timeline = event.currentTarget as HTMLElement;
    if (!this.run) return;
    timeline.setPointerCapture(event.pointerId);
    const box = timeline.getBoundingClientRect();
    let share = (event.clientX - box.left) / box.width;
    if (getComputedStyle(this.root).direction === "rtl") share = 1 - share;
    this.pause();
    this.show(
      Math.max(0, Math.min(this.run.frames.length - 1, Math.floor(share * this.run.frames.length))),
      false,
    );
  }

  /** One step as a sentence (the same words as the text list). */
  private sentence(frame: Frame): string {
    const s = this.strings;
    const where = fill((this.meta?.kind === "video" ? s.frame : s.slice) ?? "", { n: frame.slice });
    const object = frame.object ?? "";
    switch (frame.kind) {
      case "say":
        return `“${frame.text ?? ""}”`;
      case "view":
        return fill(s.view ?? "", { where });
      case "prompt":
        return fill(s.prompt ?? "", {
          sign: (frame.positive ? s.positive : s.negative) ?? "",
          tool: s.tools[frame.tool ?? ""] ?? frame.tool ?? "",
          where,
          object,
          voxels: (frame.voxels ?? 0).toLocaleString(s.locale),
        });
      case "commit":
        return (
          fill(s.commit ?? "", { object, confidence: frame.confidence ?? 0 }) +
          (frame.text ? ` “${frame.text}”` : "")
        );
      default:
        return fill(s[frame.kind] ?? "", { object });
    }
  }

  /** The prompt still on screen at step `i`: the last one, until an undo, a discard or the step after its commit. */
  private activePrompt(i: number): Frame | undefined {
    const frames = this.run?.frames ?? [];
    for (let j = i; j >= 0; j--) {
      const frame = frames[j]!;
      if (frame.kind === "prompt") return frame.slice === frames[i]!.slice ? frame : undefined;
      if (frame.kind === "undo" || frame.kind === "discard" || frame.kind === "delete")
        return undefined;
      if (frame.kind === "commit" && j < i) return undefined;
    }
    return undefined;
  }

  /** Go to step `i`. `animate` lets the new mask resolve in and the pointer travel. */
  show(i: number, animate: boolean): void {
    const run = this.run;
    const frame = run?.frames[i];
    if (!run || !frame) return;
    this.index = i;
    const moving = animate && !reduceMotion.matches;
    this.root.dataset.motion = moving ? "on" : "off";

    if (frame.mask !== null && frame.mask !== this.shownMask && moving)
      this.startResolve(frame.mask);
    else this.resolve = undefined;
    this.shownMask = frame.mask;

    void this.image(frame.slice).then(() => {
      if (this.run === run && this.index === i) this.draw();
    });
    const next = run.frames[i + 1];
    if (next) void this.image(next.slice);
    this.draw();

    // The callout: who, which step, and the agent's latest words.
    const words = run.frames.slice(0, i + 1).findLast((f) => f.text)?.text ?? "";
    const model = this.part("[data-model]");
    const step = this.part("[data-step]");
    const line = this.part("[data-line]");
    const tag = this.part("[data-cursor-tag]");
    if (model) model.textContent = run.model;
    if (tag) tag.textContent = run.model;
    if (step) step.textContent = fill(this.strings.stepOf ?? "", { n: frame.n, total: run.steps });
    if (line) {
      line.textContent = words;
      line.hidden = words === "";
    }

    // What just happened, as a flat cell on the scan.
    const event = this.part("[data-event]");
    if (event) {
      const shown = frame.kind === "commit" || frame.kind === "undo" || frame.kind === "discard";
      event.hidden = !shown;
      event.dataset.kind = frame.kind;
      event.textContent = shown
        ? `${this.strings.kinds[frame.kind] ?? ""}${frame.object ? ` · ${frame.object}` : ""}${frame.kind === "commit" ? ` · ${frame.confidence}/5` : ""}`
        : "";
    }

    // The timeline.
    const timeline = this.part("[data-timeline]");
    if (timeline) {
      timeline.setAttribute("aria-valuenow", String(i + 1));
      timeline.setAttribute(
        "aria-valuetext",
        `${fill(this.strings.stepOf ?? "", { n: frame.n, total: run.steps })}: ${this.sentence(frame)}`,
      );
      [...timeline.children].forEach((cell, j) => {
        cell.classList.toggle("past", j < i);
        cell.classList.toggle("now", j === i);
      });
    }

    // The readout (hero).
    const spacing = this.meta?.spacing;
    const point = this.activePrompt(i)?.points?.at(-1);
    this.setText("[data-slice]", String(frame.slice));
    if (spacing) this.setText("[data-z]", (frame.slice * spacing[0]).toFixed(1));
    if (point)
      this.setText(
        "[data-coords]",
        `(${Math.round(point[0])}, ${Math.round(point[1])}, ${frame.slice})`,
      );
    const handle = this.part("[data-ruler-handle]");
    const origin = Number(this.root.dataset.rulerOrigin ?? frame.slice);
    this.root.dataset.rulerOrigin = String(origin);
    if (handle && spacing) {
      const mm = Math.max(-120, Math.min(120, (frame.slice - origin) * spacing[0]));
      handle.style.setProperty("--at", String((mm + 120) / 240));
    }

    this.reflectPlaying();
    this.root.dispatchEvent(
      new CustomEvent("replay:step", { detail: { index: i, frame }, bubbles: true }),
    );
  }

  private setText(selector: string, text: string): void {
    const el = this.part(selector);
    if (el) el.textContent = text;
  }

  /** The new mask appears in large cells and resolves to voxels in a few snaps. */
  private startResolve(mask: number): void {
    this.resolve = { mask, cell: 16 };
    const tick = () => {
      if (!this.resolve || this.resolve.mask !== mask) return;
      this.resolve.cell = this.resolve.cell / 2;
      if (this.resolve.cell < 2) this.resolve = undefined;
      this.draw();
      if (this.resolve) window.setTimeout(tick, 70);
    };
    window.setTimeout(tick, 70);
  }

  private maskCanvas(index: number): HTMLCanvasElement | undefined {
    const run = this.run;
    if (!run) return undefined;
    const cached = this.maskCanvases.get(index);
    if (cached) return cached;
    const runs = run.masks[index];
    if (!runs) return undefined;
    const canvas = document.createElement("canvas");
    canvas.width = run.width;
    canvas.height = run.height;
    const ctx = canvas.getContext("2d")!;
    const data = ctx.createImageData(run.width, run.height);
    for (const [label, list] of Object.entries(runs)) {
      const [r, g, b] = RGB[(Number(label) - 1) % RGB.length]!;
      for (let k = 0; k < list.length; k += 3) {
        const start = (list[k]! * run.width + list[k + 1]!) * 4;
        for (let p = start; p < start + list[k + 2]! * 4; p += 4) {
          data.data[p] = r!;
          data.data[p + 1] = g!;
          data.data[p + 2] = b!;
          data.data[p + 3] = 255 * MASK_ALPHA;
        }
      }
    }
    ctx.putImageData(data, 0, 0);
    this.maskCanvases.set(index, canvas);
    return canvas;
  }

  /** Where the scan sits on the stage: px per voxel and the offset of voxel (0, 0). */
  private camera(frame: Frame, w: number, h: number): { s: number; ox: number; oy: number } {
    const run = this.run!;
    if (this.fit && w / h > 1.6) {
      const k = w / this.fit.width;
      const s = this.fit.scale * k;
      return { s, ox: this.fit.x * k - this.fit.col * s, oy: this.fit.y * k - this.fit.row * s };
    }
    const whole = Math.min(w / run.width, h / run.height);
    if (!frame.view || this.fit) {
      // The hero on a narrow screen: the whole scan, a little enlarged around the body.
      const s = this.fit ? Math.max(whole, Math.min(w, h) / (this.fit.ellipse[3] * 2.1)) : whole;
      const cx = this.fit ? this.fit.ellipse[0] : run.width / 2;
      const cy = this.fit ? this.fit.ellipse[1] : run.height / 2;
      return { s, ox: w / 2 - cx * s, oy: h / 2 - cy * s };
    }
    const [cx, cy, size] = frame.view;
    const s = Math.max(whole, Math.min(w, h) / Math.max(size, 40));
    const ox = Math.min(0, Math.max(w - run.width * s, w / 2 - cx * s));
    const oy = Math.min(0, Math.max(h - run.height * s, h / 2 - cy * s));
    return {
      s,
      ox: run.width * s < w ? (w - run.width * s) / 2 : ox,
      oy: run.height * s < h ? (h - run.height * s) / 2 : oy,
    };
  }

  draw(): void {
    const run = this.run;
    const frame = run?.frames[this.index];
    if (!run || !frame || this.canvas.hidden) return;
    const box = this.stage.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(box.width * dpr);
    const h = Math.round(box.height * dpr);
    if (w === 0 || h === 0) return;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const ctx = this.canvas.getContext("2d")!;
    const { s, ox, oy } = this.camera(frame, w, h);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);

    const name = this.meta?.images[String(frame.slice)];
    const img = name ? this.images.get(`${this.base}${this.caseId}/${name}`) : undefined;
    if (img?.complete && img.naturalWidth > 0) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, ox, oy, run.width * s, run.height * s);
    }

    if (frame.mask !== null) {
      const mask = this.maskCanvas(frame.mask);
      if (mask) {
        ctx.imageSmoothingEnabled = false;
        const cell = this.resolve?.mask === frame.mask ? this.resolve.cell : 1;
        if (cell > 1) {
          // Coarse first: the mask through a smaller canvas, each cell one colour.
          const low = document.createElement("canvas");
          low.width = Math.ceil(run.width / cell);
          low.height = Math.ceil(run.height / cell);
          const lowCtx = low.getContext("2d")!;
          lowCtx.imageSmoothingEnabled = false;
          lowCtx.drawImage(mask, 0, 0, low.width, low.height);
          ctx.drawImage(low, ox, oy, low.width * cell * s, low.height * cell * s);
        } else {
          ctx.drawImage(mask, ox, oy, run.width * s, run.height * s);
        }
      }
    }

    if (this.fit && w / h > 1.6) this.coarseEdge(ctx, w, h, s, ox, oy);

    // The prompt on screen: its points, joined, each a square marker.
    const prompt = this.activePrompt(this.index);
    const cursor = this.part("[data-cursor]");
    if (prompt?.points?.length) {
      const points = prompt.points.map(
        ([x, y]) => [ox + (x + 0.5) * s, oy + (y + 0.5) * s] as const,
      );
      const unit = Math.max(dpr, w / 1212);
      const [ink, paper] = prompt.positive ? ["#000", "#fff"] : ["#fff", "#000"];
      if (prompt.tool === "box" && points.length === 2) {
        const [a, b] = [points[0]!, points[1]!];
        for (const [colour, width] of [
          [ink, 4],
          [paper, 2],
        ] as const) {
          ctx.strokeStyle = colour;
          ctx.lineWidth = width * unit;
          ctx.strokeRect(
            Math.min(a[0], b[0]),
            Math.min(a[1], b[1]),
            Math.abs(a[0] - b[0]),
            Math.abs(a[1] - b[1]),
          );
        }
      } else if (points.length > 1) {
        for (const [colour, width] of [
          [ink, 4],
          [paper, 2],
        ] as const) {
          ctx.strokeStyle = colour;
          ctx.lineWidth = width * unit;
          ctx.beginPath();
          points.forEach(([x, y], k) => {
            if (k) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
          });
          ctx.stroke();
        }
      }
      const marked = points.length > 12 ? [points[0]!, points.at(-1)!] : points;
      for (const [x, y] of marked) {
        for (const [colour, half] of [
          [ink, 7],
          [paper, 6],
          [ink, 2],
        ] as const) {
          ctx.fillStyle = colour;
          ctx.fillRect(
            Math.round(x - half * unit),
            Math.round(y - half * unit),
            Math.round(2 * half * unit),
            Math.round(2 * half * unit),
          );
        }
      }
      const [px, py] = points.at(-1)!;
      if (cursor) {
        cursor.hidden = false;
        cursor.style.setProperty("--x", `${(px / w) * 100}%`);
        cursor.style.setProperty("--y", `${(py / h) * 100}%`);
      }
    } else if (cursor && this.index === 0) {
      cursor.hidden = true;
    }
  }

  /** The hero's coarse cells toward the body's edge, as on its plate. */
  private coarseEdge(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    s: number,
    ox: number,
    oy: number,
  ): void {
    const fit = this.fit!;
    const k = w / fit.width;
    const [ec, er, ea, eb] = fit.ellipse;
    const cx = ox + ec * s;
    const cy = oy + er * s;
    const ax = ea * s;
    const ay = eb * s;
    // Halve the picture three times: each level is the mean of the one before.
    const levels: HTMLCanvasElement[] = [];
    let source: HTMLCanvasElement = ctx.canvas;
    const block = 16 * k;
    for (const cell of [2, 4, 8, 16]) {
      const level = document.createElement("canvas");
      level.width = Math.ceil(w / (cell * k));
      level.height = Math.ceil(h / (cell * k));
      const lctx = level.getContext("2d")!;
      lctx.imageSmoothingEnabled = true;
      lctx.drawImage(source, 0, 0, level.width, level.height);
      levels.push(level);
      source = level;
    }
    ctx.imageSmoothingEnabled = false;
    for (let by = 0; by < h; by += block) {
      for (let bx = 0; bx < w; bx += block) {
        const rho = Math.hypot((bx + block / 2 - cx) / ax, (by + block / 2 - cy) / ay);
        const cell = rho >= 0.96 ? 16 : rho >= 0.88 ? 8 : rho >= 0.8 ? 4 : 0;
        if (!cell) continue;
        const level = levels[Math.log2(cell) - 1]!;
        const c = cell * k;
        ctx.drawImage(level, bx / c, by / c, block / c, block / c, bx, by, block, block);
      }
    }
  }
}

const players = new WeakMap<HTMLElement, Player>();
for (const root of document.querySelectorAll<HTMLElement>("[data-replay]")) {
  players.set(root, new Player(root));
}

// A picker (the agent page): choosing a task or a model loads that run into its player.
for (const picker of document.querySelectorAll<HTMLElement>("[data-replay-picker]")) {
  const root = document.getElementById(picker.dataset.replayPicker ?? "");
  if (!root) continue;
  picker.addEventListener("change", () => {
    const caseId =
      picker.querySelector<HTMLInputElement>('input[name$="case"]:checked')?.value ?? "";
    const token =
      picker.querySelector<HTMLInputElement>('input[name$="model"]:checked')?.value ?? "";
    root.dispatchEvent(new CustomEvent("replay:load", { detail: { caseId, token } }));
  });
}

// A module, so its names do not collide with the other page scripts.
export {};
