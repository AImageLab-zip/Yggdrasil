// Writes the wizard preview's sample video (`src/generated/sampleVideo.ts`): a synthetic
// "laparoscopy" of flat drawn shapes, made here frame by frame and encoded by FFmpeg as VP9 in
// WebM, the one part of a sample the page cannot make (it has no video encoder it can call
// synchronously). No footage, no patient: every pixel is computed below.
//
//   node plugins/modality-video/scripts/sample-video.ts   # needs ffmpeg with libvpx-vp9 on PATH
//
// Four scenes of three seconds (the phases a phase task splits it into), each with its own field
// of view, and an instrument whose tip moves all the time (what a tracked box follows). A key
// frame starts each scene. Single-threaded and bit-exact, so one FFmpeg gives the same bytes on
// every run (made with FFmpeg 8.0.1, libvpx 1.15).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const WIDTH = 384;
export const HEIGHT = 216;
export const RATE = 10;
const SCENE_SECONDS = 3;
const SCENES = 4;
const FRAMES = RATE * SCENE_SECONDS * SCENES;

type Rgb = readonly [number, number, number];

interface Scene {
  /** The tissue's colour, and a second one in soft patches. */
  readonly tissue: Rgb;
  readonly patch: Rgb;
  /** An organ: an ellipse (centre, radii) and its colour, or none. */
  readonly organ?: {
    readonly x: number;
    readonly y: number;
    readonly rx: number;
    readonly ry: number;
    readonly color: Rgb;
  };
  /** A duct across the field (a band from left to right at this height), or none. */
  readonly duct?: { readonly y: number; readonly slope: number; readonly color: Rgb };
  /** Clips on the duct: their x positions. */
  readonly clips?: readonly number[];
  /** How far the view has panned by the scene's end, in pixels. */
  readonly pan: readonly [number, number];
}

const SCENE_LIST: readonly Scene[] = [
  // Preparation: the abdominal wall and fat, the instrument coming in.
  { tissue: [178, 74, 70], patch: [214, 170, 92], pan: [24, 0] },
  // Dissection: the pale green-grey organ in the middle.
  {
    tissue: [168, 62, 64],
    patch: [196, 120, 96],
    organ: { x: 200, y: 104, rx: 92, ry: 54, color: [128, 150, 104] },
    pan: [0, 8],
  },
  // Clipping: a duct across, two metal clips on it.
  {
    tissue: [150, 52, 58],
    patch: [190, 98, 84],
    duct: { y: 112, slope: -0.18, color: [222, 196, 150] },
    clips: [168, 214],
    pan: [-16, 0],
  },
  // Cleaning: the empty bed, darker, the instrument leaving.
  { tissue: [120, 34, 42], patch: [164, 66, 60], pan: [0, -12] },
];

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

/** Where the instrument's tip is at frame `f`: always moving, a slow loop in each scene. */
function tip(f: number): [number, number] {
  const t = f / RATE;
  const scene = Math.floor(f / (RATE * SCENE_SECONDS));
  const local = t - scene * SCENE_SECONDS;
  // Comes in during the first scene, leaves during the last.
  const enter = scene === 0 ? Math.min(1, local / 2) : 1;
  const leave = scene === SCENES - 1 ? Math.max(0, 1 - local / 2.5) : 1;
  const reach = enter * leave;
  const x = 230 + 50 * Math.sin(1.3 * t) + 20 * Math.sin(0.5 * t);
  const y = 110 + 32 * Math.sin(0.9 * t + 1);
  // From the bottom-right corner towards the tip, as far as `reach` says.
  return [WIDTH + 40 + (x - WIDTH - 40) * reach, HEIGHT + 40 + (y - HEIGHT - 40) * reach];
}

/** Distance from point (px, py) to the segment (ax, ay)–(bx, by). */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

function frame(f: number): Uint8Array {
  const out = new Uint8Array(WIDTH * HEIGHT * 3);
  const index = Math.min(SCENES - 1, Math.floor(f / (RATE * SCENE_SECONDS)));
  const scene = SCENE_LIST[index] as Scene;
  const progress = (f - index * RATE * SCENE_SECONDS) / (RATE * SCENE_SECONDS);
  const [panX, panY] = [scene.pan[0] * progress, scene.pan[1] * progress];
  const [tx, ty] = tip(f);
  // The shaft runs from off screen at the bottom right to the tip.
  const [sx, sy] = [WIDTH + 60, HEIGHT + 30];
  const along = Math.hypot(tx - sx, ty - sy) || 1;
  const [ux, uy] = [(tx - sx) / along, (ty - sy) / along];
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      // Scene coordinates: the view pans over the field.
      const u = x + panX;
      const v = y + panY;
      const soft =
        0.5 +
        0.27 * Math.sin(u / 29 + 1.7 * Math.sin(v / 43)) +
        0.23 * Math.sin(v / 23 - u / 61 + 0.8 * Math.sin(u / 37));
      let color = mix(scene.tissue, scene.patch, soft > 0.66 ? Math.min(1, (soft - 0.66) * 6) : 0);
      const { organ, duct, clips } = scene;
      if (organ) {
        const d = Math.hypot((u - organ.x) / organ.rx, (v - organ.y) / organ.ry);
        if (d < 1) color = mix(organ.color, [168, 184, 140], Math.max(0, 0.6 - d) * 0.8);
        else if (d < 1.08) color = mix(organ.color, color, (d - 1) / 0.08);
      }
      if (duct) {
        const centre = duct.y + duct.slope * (u - WIDTH / 2);
        const away = Math.abs(v - centre);
        if (away < 9) color = mix(duct.color, color, Math.max(0, away - 6) / 3);
        for (const cx of clips ?? []) {
          const cy = duct.y + duct.slope * (cx - WIDTH / 2);
          if (Math.abs(u - cx) < 3.5 && Math.abs(v - cy) < 14) color = [210, 212, 218];
        }
      }
      // The instrument: a grey shaft and darker jaws at its tip.
      const shaft = segmentDistance(x, y, sx, sy, tx - ux * 14, ty - uy * 14);
      if (shaft < 7) color = mix([150, 152, 158], [96, 98, 104], shaft / 7);
      const jaws = segmentDistance(x, y, tx - ux * 16, ty - uy * 16, tx, ty);
      if (jaws < 4.5) color = [62, 64, 70];
      // The scope's light: bright in the middle, dark towards the edges and corners.
      const r = Math.hypot((x - WIDTH / 2) / (WIDTH / 2), (y - HEIGHT / 2) / (HEIGHT / 1.6));
      const light = r < 0.7 ? 1 : Math.max(0, 1 - (r - 0.7) * 1.6);
      const at = (y * WIDTH + x) * 3;
      out[at] = Math.round(color[0] * light);
      out[at + 1] = Math.round(color[1] * light);
      out[at + 2] = Math.round(color[2] * light);
    }
  }
  return out;
}

const raw = new Uint8Array(WIDTH * HEIGHT * 3 * FRAMES);
for (let f = 0; f < FRAMES; f++) raw.set(frame(f), f * WIDTH * HEIGHT * 3);

// A file, not a pipe: the muxer goes back to write the sizes and the cues a reader seeks with.
const dir = mkdtempSync(join(tmpdir(), "ygg-sample-video-"));
const file = join(dir, "sample.webm");
execFileSync(
  "ffmpeg",
  [
    ...["-hide_banner", "-loglevel", "error", "-nostdin"],
    ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-r", String(RATE)],
    ...["-i", "pipe:0"],
    ...["-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-crf", "38", "-b:v", "0"],
    ...["-g", String(RATE * SCENE_SECONDS), "-keyint_min", String(RATE * SCENE_SECONDS)],
    ...["-deadline", "good", "-cpu-used", "1", "-threads", "1", "-row-mt", "0"],
    ...["-an", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags", "+bitexact"],
    ...["-f", "webm", file],
  ],
  { input: raw, maxBuffer: 16 * 1024 * 1024 },
);
const webm = readFileSync(file);
rmSync(dir, { recursive: true });

writeFileSync(
  new URL("../src/generated/sampleVideo.ts", import.meta.url),
  [
    "// Generated by plugins/modality-video/scripts/sample-video.ts: do not edit.",
    `// A VP9 WebM of ${WIDTH} × ${HEIGHT}, ${FRAMES} frames at ${RATE} per second, ${webm.length} bytes.`,
    `export const SAMPLE_WEBM_BASE64 =\n  "${Buffer.from(webm).toString("base64")}";`,
    "",
  ].join("\n"),
);
console.log(`${webm.length} bytes, ${FRAMES} frames`);
