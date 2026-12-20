/**
 * The whole-slide plugin's sample for the wizard's workspace preview (declared by the plugin): a
 * synthetic stained section as a tiled pyramidal TIFF of three levels, made in the page. Its
 * tiles are LZW with horizontal differencing (TIFF Predictor 2), which the slide viewer decodes
 * itself, so the page needs no image encoder. What it shows is drawn, not scanned: a piece of
 * pink tissue on glass with a dense purple region, ring-shaped glands and fat cells, whose
 * nuclei only resolve once zoomed in.
 */
import type { PreviewSeries } from "@yggdrasil/plugin-api";
import type { SlideAssetStructure } from "@yggdrasil/specs";

/** Level 0's size, the tile size and the scale: one micrometre a pixel (about 10×). */
export const SAMPLE_SLIDE = { width: 1024, height: 768, tile: 256, levels: 3, mpp: 1 } as const;

type Rgb = readonly [number, number, number];

const GLASS: Rgb = [244, 241, 245];
const STROMA: Rgb = [231, 164, 196];
const STROMA_DARK: Rgb = [214, 128, 172];
const CYTOPLASM: Rgb = [238, 186, 214];
const LUMEN: Rgb = [250, 236, 244];
const DENSE: Rgb = [208, 136, 186];
const NUCLEUS: Rgb = [96, 52, 138];
const NUCLEUS_DENSE: Rgb = [74, 38, 118];

/** A small deterministic generator (mulberry32): the same slide on every call. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The tissue's edge: its distance from the centre at angle `a`, as a fraction of the radii. */
const edge = (a: number) =>
  1 + 0.1 * Math.sin(3 * a + 0.4) + 0.06 * Math.sin(5 * a + 1.3) + 0.035 * Math.sin(11 * a + 2);

interface Ring {
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

/** Level 0's RGB pixels. */
function drawLevel0(): Uint8Array {
  const { width, height } = SAMPLE_SLIDE;
  const pixels = new Uint8Array(width * height * 3);
  const next = random(20261220);
  const [cx, cy, rx, ry] = [width * 0.5, height * 0.5, width * 0.43, height * 0.42];
  const inside = (x: number, y: number) => {
    const dx = (x - cx) / rx;
    const dy = (y - cy) / ry;
    return Math.hypot(dx, dy) < edge(Math.atan2(dy, dx));
  };
  // The dense region (a tumour's stand-in), glands and fat, in level-0 pixels.
  const dense = { x: width * 0.64, y: height * 0.4, rx: 160, ry: 125 };
  const inDense = (x: number, y: number) => {
    const dx = (x - dense.x) / dense.rx;
    const dy = (y - dense.y) / dense.ry;
    return Math.hypot(dx, dy) < 1 + 0.18 * Math.sin(4 * Math.atan2(dy, dx) + 0.7);
  };
  const glands: Ring[] = [];
  for (let i = 0; i < 400 && glands.length < 9; i++) {
    const x = width * (0.2 + 0.28 * next());
    const y = height * (0.22 + 0.56 * next());
    const r = 18 + 13 * next();
    if (!inside(x, y) || inDense(x, y)) continue;
    if (glands.some((g) => Math.hypot(g.x - x, g.y - y) < g.r + r + 36)) continue;
    glands.push({ x, y, r });
  }
  const fat: Ring[] = [];
  for (let i = 0; i < 400 && fat.length < 16; i++) {
    const x = width * (0.58 + 0.16 * next());
    const y = height * (0.72 + 0.12 * next());
    const r = 14 + 8 * next();
    if (!inside(x, y)) continue;
    if (fat.some((f) => Math.hypot(f.x - x, f.y - y) < f.r + r + 3)) continue;
    fat.push({ x, y, r });
  }

  const put = (at: number, [r, g, b]: Rgb) => {
    pixels[at] = r;
    pixels[at + 1] = g;
    pixels[at + 2] = b;
  };
  for (let at = 0; at < pixels.length; at += 3) put(at, GLASS);
  // The tissue, row by row: where each row enters and leaves it (sampled every few pixels, the
  // crossings then found by halving), its stroma in slanted bands of fibres.
  const STEP = 8;
  const [low, high] = [Math.asin(0.82), Math.PI - Math.asin(0.82)];
  const wobble = Array.from({ length: width }, (_, u) => u / 14 + 1.6 * Math.sin(u / 83));
  const fibre = (u: number, shift: number) => {
    const phase = ((wobble[u] as number) + shift) % (2 * Math.PI);
    return phase > low && phase < high ? STROMA_DARK : STROMA;
  };
  for (let y = 0; y < height; y++) {
    const shift = y / 12 + 3 * Math.sin(y / 61) + 8 * Math.PI;
    const crossing = (from: number, to: number, entering: boolean) => {
      let [a, b] = [from, to];
      while (b - a > 1) {
        const mid = (a + b) >> 1;
        if (inside(mid + 0.5, y + 0.5) === entering) b = mid;
        else a = mid;
      }
      return b;
    };
    let was = inside(0.5, y + 0.5);
    let start = was ? 0 : -1;
    for (let x = STEP; x < width + STEP; x += STEP) {
      const end = Math.min(x, width - 1);
      const is = inside(end + 0.5, y + 0.5);
      if (is !== was) {
        const at = crossing(x - STEP, end, is);
        if (is) start = at;
        else {
          for (let u = start; u < at; u++) put((y * width + u) * 3, fibre(u, shift));
          start = -1;
        }
        was = is;
      }
    }
    if (start >= 0) {
      for (let u = start; u < width; u++) put((y * width + u) * 3, fibre(u, shift));
    }
  }
  /** Fills the pixels within `r` of (x, y) with `color`. */
  const disc = (x: number, y: number, r: number, color: Rgb) => {
    for (let v = Math.max(0, Math.floor(y - r)); v <= Math.min(height - 1, y + r); v++) {
      for (let u = Math.max(0, Math.floor(x - r)); u <= Math.min(width - 1, x + r); u++) {
        if ((u + 0.5 - x) ** 2 + (v + 0.5 - y) ** 2 < r * r) put((v * width + u) * 3, color);
      }
    }
  };
  // The dense region's ground: crowded cells, darker than the stroma.
  for (let v = Math.floor(dense.y - dense.ry * 1.2); v < dense.y + dense.ry * 1.2; v++) {
    for (let u = Math.floor(dense.x - dense.rx * 1.2); u < dense.x + dense.rx * 1.2; u++) {
      if (inDense(u + 0.5, v + 0.5) && inside(u + 0.5, v + 0.5)) put((v * width + u) * 3, DENSE);
    }
  }
  for (const g of glands) {
    disc(g.x, g.y, g.r + 16, CYTOPLASM);
    disc(g.x, g.y, g.r, LUMEN);
  }
  for (const f of fat) {
    disc(f.x, f.y, f.r + 1.5, STROMA_DARK);
    disc(f.x, f.y, f.r - 1.5, GLASS);
  }

  /** A nucleus: an ellipse of radii `a` × `b`, turned by `turn`. */
  const nucleus = (x: number, y: number, a: number, b: number, turn: number, color: Rgb) => {
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)];
    const reach = Math.ceil(Math.max(a, b));
    for (let v = Math.floor(y - reach); v <= y + reach; v++) {
      for (let u = Math.floor(x - reach); u <= x + reach; u++) {
        if (u < 0 || v < 0 || u >= width || v >= height) continue;
        const du = u + 0.5 - x;
        const dv = v + 0.5 - y;
        const p = (du * cos + dv * sin) / a;
        const q = (dv * cos - du * sin) / b;
        if (p * p + q * q <= 1) put((v * width + u) * 3, color);
      }
    }
  };
  // Glands: a ring of nuclei around each lumen.
  for (const g of glands) {
    const count = Math.round((2 * Math.PI * (g.r + 8)) / 9);
    for (let k = 0; k < count; k++) {
      const a = (2 * Math.PI * k) / count + next() * 0.2;
      const d = g.r + 9 + 2 * next();
      nucleus(g.x + d * Math.cos(a), g.y + d * Math.sin(a), 4.2, 2.6, a, NUCLEUS);
    }
  }
  // The dense region's crowded, larger nuclei.
  for (let i = 0; i < 900; i++) {
    const x = dense.x + (next() * 2 - 1) * dense.rx * 1.2;
    const y = dense.y + (next() * 2 - 1) * dense.ry * 1.2;
    if (!inDense(x, y) || !inside(x, y)) continue;
    nucleus(x, y, 3.6 + 1.8 * next(), 2.8 + 1.4 * next(), next() * Math.PI, NUCLEUS_DENSE);
  }
  // The stroma's sparse, slender nuclei.
  for (let i = 0; i < 1100; i++) {
    const x = next() * width;
    const y = next() * height;
    if (!inside(x, y)) continue;
    const pixel = (Math.floor(y) * width + Math.floor(x)) * 3;
    if (pixels[pixel] === LUMEN[0] || pixels[pixel] === GLASS[0]) continue;
    if (inDense(x, y)) continue;
    nucleus(x, y, 4.5, 1.6, 0.5 + 0.5 * next(), NUCLEUS);
  }
  return pixels;
}

/** Half the size: each pixel the mean of four. */
function halve(pixels: Uint8Array, width: number, height: number): Uint8Array {
  const [w, h] = [width >> 1, height >> 1];
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        const at = (2 * y * width + 2 * x) * 3 + c;
        const sum =
          (pixels[at] ?? 0) +
          (pixels[at + 3] ?? 0) +
          (pixels[at + width * 3] ?? 0) +
          (pixels[at + width * 3 + 3] ?? 0);
        out[(y * w + x) * 3 + c] = (sum + 2) >> 2;
      }
    }
  }
  return out;
}

// --- TIFF LZW --------------------------------------------------------------------------------

/** The encoder's table: the code of (prefix code, byte), valid where `stamps` is the current one. */
let codes: Uint16Array | undefined;
let stamps: Uint32Array | undefined;
let stamp = 0;

/** TIFF LZW (MSB-first codes, early change, as libtiff writes it) of `data`. */
export function lzwEncode(data: Uint8Array): Uint8Array {
  codes ??= new Uint16Array(4096 * 256);
  stamps ??= new Uint32Array(4096 * 256);
  const table = codes;
  const seen = stamps;
  let out = new Uint8Array(Math.max(64, data.length >> 1));
  let length = 0;
  let buffer = 0;
  let held = 0;
  let bits = 9;
  let next = 258;
  const put = (code: number) => {
    buffer = (buffer << bits) | code;
    held += bits;
    while (held >= 8) {
      if (length === out.length) {
        const grown = new Uint8Array(out.length * 2);
        grown.set(out);
        out = grown;
      }
      out[length++] = (buffer >>> (held - 8)) & 0xff;
      held -= 8;
    }
    buffer &= (1 << held) - 1;
  };
  const clear = () => {
    stamp++;
    next = 258;
  };
  clear();
  put(256);
  if (data.length === 0) {
    put(257);
  } else {
    let prefix = data[0] as number;
    for (let i = 1; i < data.length; i++) {
      const byte = data[i] as number;
      const key = (prefix << 8) | byte;
      if (seen[key] === stamp) {
        prefix = table[key] as number;
        continue;
      }
      put(prefix);
      seen[key] = stamp;
      table[key] = next++;
      prefix = byte;
      if (next === 4094) {
        put(256);
        clear();
        bits = 9;
      } else if (next > (1 << bits) - 1) {
        bits++;
      }
    }
    put(prefix);
    next++;
    if (next > (1 << bits) - 1 && bits < 12) bits++;
    put(257);
  }
  if (held > 0) {
    if (length === out.length) {
      const grown = new Uint8Array(out.length + 1);
      grown.set(out);
      out = grown;
    }
    out[length++] = (buffer << (8 - held)) & 0xff;
  }
  return out.slice(0, length);
}

// --- The TIFF file ---------------------------------------------------------------------------

/** One level's tiles, encoded, row by row. */
function encodeTiles(pixels: Uint8Array, width: number, height: number): Uint8Array[] {
  const size = SAMPLE_SLIDE.tile;
  const stride = size * 3;
  const tiles: Uint8Array[] = [];
  const tile = new Uint8Array(size * stride);
  for (let row = 0; row * size < height; row++) {
    for (let column = 0; column * size < width; column++) {
      const rows = Math.min(size, height - row * size);
      const count = Math.min(size, width - column * size) * 3;
      // Edge tiles are padded with glass.
      if (rows < size || count < stride) {
        for (let i = 0; i < tile.length; i += 3) {
          tile[i] = GLASS[0];
          tile[i + 1] = GLASS[1];
          tile[i + 2] = GLASS[2];
        }
      }
      for (let y = 0; y < rows; y++) {
        const from = ((row * size + y) * width + column * size) * 3;
        tile.set(pixels.subarray(from, from + count), y * stride);
      }
      // Predictor 2: each sample less the same sample of the pixel before, row by row.
      for (let y = 0; y < size; y++) {
        const first = y * stride;
        for (let at = first + stride - 1; at >= first + 3; at--) {
          tile[at] = ((tile[at] as number) - (tile[at - 3] as number)) & 0xff;
        }
      }
      tiles.push(lzwEncode(tile));
    }
  }
  return tiles;
}

const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;

/** A little-endian classic TIFF: the levels chained, level 0 first, tiles after the headers. */
function writeTiff(levels: readonly { width: number; height: number; tiles: Uint8Array[] }[]) {
  const size = SAMPLE_SLIDE.tile;
  const resolution = 10_000 / SAMPLE_SLIDE.mpp; // pixels per centimetre
  type Entry = [tag: number, type: number, values: readonly number[]];
  const directories = levels.map(({ width, height, tiles }, level): Entry[] => [
    [254, LONG, [level === 0 ? 0 : 1]], // NewSubfileType: reduced resolution
    [256, LONG, [width]],
    [257, LONG, [height]],
    [258, SHORT, [8, 8, 8]],
    [259, SHORT, [5]], // LZW
    [262, SHORT, [2]], // RGB
    [277, SHORT, [3]],
    [282, RATIONAL, [resolution, 1]],
    [283, RATIONAL, [resolution, 1]],
    [284, SHORT, [1]], // chunky
    [296, SHORT, [3]], // centimetres
    [317, SHORT, [2]], // horizontal differencing
    [322, SHORT, [size]],
    [323, SHORT, [size]],
    [324, LONG, tiles.map(() => 0)], // offsets, set below
    [325, LONG, tiles.map((tile) => tile.length)],
  ]);
  const bytesOf = (type: number) => (type === SHORT ? 2 : type === LONG ? 4 : 8);
  const countOf = ([, type, values]: Entry) =>
    type === RATIONAL ? values.length / 2 : values.length;
  // Layout: header, then each directory followed by its values that do not fit in an entry.
  let at = 8;
  const places = directories.map((entries) => {
    const start = at;
    at += 2 + entries.length * 12 + 4;
    const outside = entries.map((entry) => {
      const bytes = countOf(entry) * bytesOf(entry[1]);
      if (bytes <= 4) return -1;
      const place = at;
      at += bytes + (bytes % 2);
      return place;
    });
    return { start, outside };
  });
  const tileStart = at;
  const total = levels.reduce(
    (sum, { tiles }) => sum + tiles.reduce((s, tile) => s + tile.length, 0),
    tileStart,
  );
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x49, 0x49, 42, 0]);
  view.setUint32(4, 8, true);
  let tileAt = tileStart;
  directories.forEach((entries, level) => {
    const tiles = levels[level]?.tiles ?? [];
    const offsets = entries.find(([tag]) => tag === 324) as Entry;
    offsets[2] = tiles.map((tile) => {
      out.set(tile, tileAt);
      tileAt += tile.length;
      return tileAt - tile.length;
    });
    const { start, outside } = places[level] as (typeof places)[number];
    view.setUint16(start, entries.length, true);
    entries.forEach((entry, i) => {
      const [tag, type, values] = entry;
      const head = start + 2 + i * 12;
      view.setUint16(head, tag, true);
      view.setUint16(head + 2, type, true);
      view.setUint32(head + 4, countOf(entry), true);
      const where = outside[i] ?? -1;
      let p = where === -1 ? head + 8 : where;
      if (where !== -1) view.setUint32(head + 8, where, true);
      for (const value of values) {
        if (type === SHORT) view.setUint16(p, value, true);
        else view.setUint32(p, value, true);
        p += type === SHORT ? 2 : 4;
      }
    });
    const following = places[level + 1]?.start ?? 0;
    view.setUint32(start + 2 + entries.length * 12, following, true);
  });
  return out;
}

/** The sample slide's structure, as ingest records it. */
export function sampleStructure(): SlideAssetStructure {
  const { width, height, tile, levels, mpp } = SAMPLE_SLIDE;
  return {
    width,
    height,
    levels: Array.from({ length: levels }, (_, level) => ({
      width: width >> level,
      height: height >> level,
      tileWidth: tile,
      tileHeight: tile,
    })) as SlideAssetStructure["levels"],
    mpp,
    container: "tiff",
  };
}

/** The slide as a tiled pyramidal TIFF. */
export function sampleSlide(): Uint8Array<ArrayBuffer> {
  let { width, height } = SAMPLE_SLIDE;
  let pixels = drawLevel0();
  const levels: { width: number; height: number; tiles: Uint8Array[] }[] = [];
  for (let level = 0; level < SAMPLE_SLIDE.levels; level++) {
    if (level > 0) {
      pixels = halve(pixels, width, height);
      width >>= 1;
      height >>= 1;
    }
    levels.push({ width, height, tiles: encodeTiles(pixels, width, height) });
  }
  return writeTiff(levels);
}

/** One series holding the slide. */
export function slideSamples(): PreviewSeries[] {
  return [
    {
      key: "slide",
      assets: [
        {
          key: "slide",
          meta: {
            kind: "asset",
            format: "tiff",
            mediaType: "image/tiff",
            slide: sampleStructure(),
          },
          bytes: sampleSlide,
        },
      ],
    },
  ];
}
