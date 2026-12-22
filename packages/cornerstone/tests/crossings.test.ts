import { describe, expect, it } from "vitest";
import { area2, ringsCross, withoutSmallLoops } from "../src/crossings.ts";
import type { Vec2 } from "../src/shapes.ts";

const flat = (p: Vec2) => p;
const clean = (ring: readonly Vec2[]) => withoutSmallLoops(ring, flat);
const areaOf = (ring: readonly Vec2[]) => Math.abs(area2(ring)) / 2;
const square: Vec2[] = [
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
];
/** Repeatable numbers from 0 to 1. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
}
/** A hand's round of `count` points about (0, 0), its radius trembling by `tremble`. */
function round(count: number, tremble: number, next: () => number, turn = 1): Vec2[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (2 * Math.PI * turn * i) / count;
    const radius = 100 + tremble * (next() - 0.5);
    return [radius * Math.cos(angle), radius * Math.sin(angle)];
  });
}

describe("ringsCross", () => {
  it("finds a ring crossing or touching itself, and two rings that meet", () => {
    expect(ringsCross([square])).toBe(false);
    expect(ringsCross([square.slice(0, 3)])).toBe(false);
    expect(
      ringsCross([
        [
          [0, 0],
          [10, 10],
          [10, 0],
          [0, 10],
        ],
      ]),
    ).toBe(true);
    // A corner on another side.
    expect(ringsCross([[...square, [5, 0]]])).toBe(true);
    const hole = (x: number): Vec2[] => [
      [x, 2],
      [x + 2, 2],
      [x + 2, 4],
    ];
    expect(ringsCross([square, hole(3)])).toBe(false);
    expect(ringsCross([square, hole(9)])).toBe(true);
    expect(ringsCross([square, hole(3), hole(4)])).toBe(true);
  });

  it("agrees with asking every pair of edges", () => {
    const next = random(7);
    const side = (a: Vec2, b: Vec2, c: Vec2) =>
      Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
    let crossed = 0;
    for (let n = 0; n < 300; n++) {
      const ring = Array.from({ length: 6 }, (): Vec2 => [next() * 10, next() * 10]);
      const edge = (i: number) => [ring[i % 6] as Vec2, ring[(i + 1) % 6] as Vec2] as const;
      let expected = false;
      for (let i = 0; i < 6; i++) {
        for (let j = i + 2; j < 6; j++) {
          if (i === 0 && j === 5) continue;
          const [[a, b], [c, d]] = [edge(i), edge(j)];
          if (side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b)) expected = true;
        }
      }
      if (expected) crossed++;
      expect(ringsCross([ring])).toBe(expected);
    }
    expect(crossed).toBeGreaterThan(50);
    expect(crossed).toBeLessThan(300);
  });
});

describe("withoutSmallLoops", () => {
  it("keeps an outline that does not cross itself as it is", () => {
    expect(clean(square)).toEqual(square);
  });

  it("takes a small loop off, turning at the crossing", () => {
    // The right side makes a loop of 0.5 by 0.5 on its way down.
    const ring: Vec2[] = [
      [0, 0],
      [10, 0],
      [10, 5],
      [10.5, 5],
      [10.5, 4.5],
      [9.5, 4.5],
      [9.5, 10],
      [0, 10],
    ];
    expect(clean(ring)).toEqual([
      [0, 0],
      [10, 0],
      [10, 4.5],
      [9.5, 4.5],
      [9.5, 10],
      [0, 10],
    ]);
  });

  it("closes a trace that ran past its start, where the two meet", () => {
    const ring: Vec2[] = [
      [2, 0.2],
      [10, 0.2],
      [10, 10],
      [0, 10],
      [0, 0],
      [5, 0.4],
    ];
    const kept = clean(ring) ?? [];
    expect(ringsCross([kept])).toBe(false);
    expect(areaOf(kept)).toBeGreaterThan(95);
    expect(kept).not.toContainEqual([5, 0.4]);
  });

  it("refuses a figure of eight, and loops too large together", () => {
    expect(
      clean([
        [0, 0],
        [10, 10],
        [10, 0],
        [0, 10],
      ]),
    ).toBeUndefined();
    /** The square with loops of 1.6 by 1.6 (2.6 % of it) hanging from its top. */
    const looped = (count: number): Vec2[] => [
      [0, 0],
      ...Array.from({ length: count }, (_, i): Vec2[] => [
        [4 * i + 3, 0],
        [4 * i + 3, -1.6],
        [4 * i + 1.4, -1.6],
        [4 * i + 1.4, 0.001],
      ]).flat(),
      [10, 0.001],
      [10, 10],
      [0, 10],
    ];
    expect(clean(looped(1))).toBeDefined();
    expect(clean(looped(2))).toBeUndefined();
  });

  it("takes a stretch gone over twice, and a corner placed twice, as no area", () => {
    const back: Vec2[] = [
      [0, 0],
      [10, 0],
      [10, 5],
      [14, 5],
      [10, 5],
      [10, 10],
      [0, 10],
    ];
    expect(areaOf(clean(back) ?? [])).toBe(100);
    expect(
      clean([
        [0, 0],
        [10, 0],
        [10, 10],
        [5, 10],
        [5, 14],
        [5, 8],
        [5, 10],
        [0, 10],
      ]),
    ).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
      [5, 10],
      [0, 10],
    ]);
  });

  it("leaves the main loop of any trembling hand, never crossing itself", () => {
    const next = random(11);
    for (let n = 0; n < 300; n++) {
      // Close points and a strong tremble: loops all along, and a round and a bit.
      const ring = round(40 + Math.floor(next() * 200), next() * 12, next, 1 + next() * 0.02);
      // As the screen gives them: whole pixels, so edges also run along each other and touch.
      const drawn = n % 2 ? ring : ring.map(([x, y]): Vec2 => [Math.round(x), Math.round(y)]);
      const kept = clean(drawn);
      expect(kept, `round ${n}`).toBeDefined();
      expect(ringsCross([kept ?? []])).toBe(false);
      expect(areaOf(kept ?? []) / (Math.PI * 100 * 100)).toBeGreaterThan(0.9);
    }
  });

  it("keeps up with a drag on an outline of a thousand points", () => {
    const next = random(3);
    const ring = round(1000, 0.1, next);
    ringsCross([ring]);
    const start = performance.now();
    for (let i = 0; i < 20; i++) ringsCross([ring]);
    // A frame at 60 Hz is 16 ms; asking every pair takes longer than that on its own.
    expect((performance.now() - start) / 20).toBeLessThan(16);
  });
});
