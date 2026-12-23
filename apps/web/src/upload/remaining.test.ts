import { describe, expect, test } from "vitest";
import { remaining } from "./ProgressView.tsx";

describe("time left", () => {
  test("from the pace of this run, after 5 s and a file", () => {
    const start = { at: 0, done: 10 };
    expect(remaining(start, 4_000, 20, 100)).toBeNull();
    expect(remaining(start, 10_000, 10, 100)).toBeNull();
    // 50 files in 60 s: 50 per minute, 40 left.
    expect(remaining(start, 60_000, 60, 100)).toEqual({ minutes: 0 });
    expect(remaining(start, 60_000, 60, 300)).toEqual({ minutes: 4 });
    expect(remaining(start, 60_000, 100, 100)).toBeNull();
  });
});
