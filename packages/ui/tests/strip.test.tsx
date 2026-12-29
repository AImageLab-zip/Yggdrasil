import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { Strip, wholePieces } from "../src/components/Strip.tsx";
import { Meter, ProgressBar } from "../src/index.ts";

const fill = (root: Element) => root.querySelector(".strip-fill");
const share = (el: Element | null | undefined) =>
  (el as HTMLElement | null)?.style.getPropertyValue("--share");
const pieces = (root: Element) => [...root.querySelectorAll('[data-part="strip"] > .strip')];

describe("a strip's length", () => {
  test("is the true share, with nothing drawn at 0", () => {
    const { container, rerender } = render(<Strip share={0.425} />);
    expect(share(fill(container))).toBe("0.425");
    rerender(<Strip share={0} />);
    expect(fill(container)).toBeNull();
    rerender(<Strip share={-3} />);
    expect(fill(container)).toBeNull();
  });

  test("is never short of 2 px nor within 2 px of the end before it is full", () => {
    // The clamp is the CSS's: jsdom cannot lay out, so the rule itself is checked.
    const css = readStyles();
    expect(css).toMatch(
      /@utility strip-share\s*\{\s*width: clamp\(2px, calc\(var\(--share\) \* 100%\), calc\(100% - 2px\)\);\s*&\[data-full\]\s*\{\s*width: 100%;/,
    );
  });

  test("looks full only when it is", () => {
    const { container, rerender } = render(<Strip share={0.999} />);
    expect(fill(container)?.hasAttribute("data-full")).toBe(false);
    rerender(<Strip share={1} />);
    expect(fill(container)?.hasAttribute("data-full")).toBe(true);
    rerender(<Strip share={1.4} />);
    expect(share(fill(container))).toBe("1");
    expect(fill(container)?.hasAttribute("data-full")).toBe(true);
  });

  test("a tiny share is still drawn", () => {
    const { container } = render(<Strip share={0.0004} />);
    expect(share(fill(container))).toBe("0.0004");
  });

  test("has no known end: a running piece, no share", () => {
    const { container } = render(<Strip indeterminate />);
    expect(container.querySelector(".strip-run")).not.toBeNull();
    expect(container.querySelector(".strip-share")).toBeNull();
  });
});

describe("the strip's styles", () => {
  const css = readStyles();

  test("is flat: 6 px, as wide as its place, no outline and no cells", () => {
    const strip = /@utility strip \{([^}]*)\}/s.exec(css)?.[1] ?? "";
    expect(strip).toContain("height: 0.375rem");
    expect(strip).toContain("width: 100%");
    expect(strip).not.toMatch(/mask|radius|repeating-linear-gradient/);
    expect(css).not.toMatch(/cell-track|cell-width|cell-fill|animate-cell|ygg-cell/);
  });

  test("a piece of 28 % runs, and with reduced motion the whole strip stands, striped", () => {
    const run = /@utility strip-run \{(.*?)\n\}\n/s.exec(css)?.[1] ?? "";
    expect(run).toContain("width: 28%");
    expect(run).toMatch(/prefers-reduced-motion: reduce[\s\S]*animation: none[\s\S]*width: 100%/);
    expect(run).toContain("repeating-linear-gradient(");
    // It starts at the reading side, so RTL runs the other way.
    expect(css).toMatch(/@keyframes ygg-strip-run \{\s*from \{\s*inset-inline-start: -28%/);
  });

  test("track and fill stay visible in forced colours", () => {
    expect(/@utility strip \{(.*?)\n\}\n/s.exec(css)?.[1]).toMatch(
      /forced-colors: active[\s\S]*border: 1px solid CanvasText/,
    );
    expect(/@utility strip-fill \{(.*?)\n\}\n/s.exec(css)?.[1]).toMatch(
      /forced-colors: active[\s\S]*Highlight/,
    );
  });
});

describe("whole small counts", () => {
  test("2 to 6 whole things are pieces; anything else is not", () => {
    expect(wholePieces(2, 0, 3)).toEqual({ count: 3, filled: 2 });
    expect(wholePieces(0, 0, 6)).toEqual({ count: 6, filled: 0 });
    expect(wholePieces(9, 0, 4)).toEqual({ count: 4, filled: 4 });
    expect(wholePieces(1, 0, 1)).toBeUndefined();
    expect(wholePieces(3, 0, 7)).toBeUndefined();
    expect(wholePieces(64, 0, 100)).toBeUndefined();
    expect(wholePieces(1.5, 0, 3)).toBeUndefined();
    expect(wholePieces(1, 0, 2.5)).toBeUndefined();
    expect(wholePieces(2, 1, 4)).toBeUndefined();
    expect(wholePieces(5e9, 0, 2e10)).toBeUndefined();
  });

  test("a counting meter and a progress bar cut 2 of 3 into three pieces, two filled", () => {
    const { container } = render(
      <>
        <Meter aria-label="Readers" value={2} maxValue={3} warnAt={2} errorAt={2} />
        <ProgressBar aria-label="Photos" value={2} maxValue={3} />
      </>,
    );
    for (const root of container.children) {
      const cut = pieces(root);
      expect(cut).toHaveLength(3);
      expect(cut.map((piece) => piece.querySelector(".strip-fill") !== null)).toEqual([
        true,
        true,
        false,
      ]);
      expect(root.querySelector('[data-part="strip"]')?.getAttribute("data-pieces")).toBe("3");
    }
  });

  test("a quota meter is never cut, even of 5 whole things", () => {
    const { container } = render(
      <>
        <Meter aria-label="Members" value={3} maxValue={5} />
        <Meter aria-label="Members" value={5} maxValue={5} warnLabel="Nearly full" />
      </>,
    );
    expect(container.querySelectorAll("[data-pieces]")).toHaveLength(0);
    expect(container.querySelectorAll(".strip-share")).toHaveLength(2);
  });

  test("a percentage, bytes and a count that is not whole are never cut", () => {
    const { container } = render(
      <>
        <ProgressBar aria-label="Percent" value={3} />
        <ProgressBar aria-label="Bytes" value={3} maxValue={5_000_000_000} />
        <ProgressBar aria-label="Half" value={1.5} maxValue={3} />
        <Meter aria-label="Tasks" value={3} maxValue={100} warnAt={2} errorAt={2} />
      </>,
    );
    expect(container.querySelectorAll("[data-pieces]")).toHaveLength(0);
  });
});

describe("a quota meter's levels", () => {
  const words = { warnLabel: "Nearly full", errorLabel: "Full" };
  const level = (root: Element) => root.querySelector('[data-part="level"]');

  test("say a word with a sign beside the value, and announce it", () => {
    const { container } = render(
      <>
        <Meter aria-label="A" value={50} valueLabel="1 GiB of 2 GiB" showValue {...words} />
        <Meter aria-label="B" value={85} valueLabel="1.7 GiB of 2 GiB" showValue {...words} />
        <Meter aria-label="C" value={100} valueLabel="2 GiB of 2 GiB" showValue {...words} />
      </>,
    );
    const [ok, near, full] = [...container.children] as HTMLElement[];
    expect(ok && level(ok)).toBeNull();
    expect(near && level(near)?.textContent).toBe("Nearly full");
    expect(near && level(near)?.querySelector("svg")).not.toBeNull();
    expect(full && level(full)?.textContent).toBe("Full");
    expect(ok?.getAttribute("aria-valuetext")).toBe("1 GiB of 2 GiB");
    expect(near?.getAttribute("aria-valuetext")).toBe("1.7 GiB of 2 GiB, Nearly full");
    expect(full?.getAttribute("aria-valuetext")).toBe("2 GiB of 2 GiB, Full");
    expect(near?.querySelector('[data-part="strip"]')?.getAttribute("data-tone")).toBe("warn");
    expect(full?.querySelector('[data-part="strip"]')?.getAttribute("data-tone")).toBe("error");
  });

  test("stay silent when the caller gives no words", () => {
    const { container } = render(<Meter aria-label="A" value={100} showValue />);
    expect(level(container)).toBeNull();
    expect(container.firstElementChild?.getAttribute("aria-valuetext")).toBe("100%");
  });
});

function readStyles(): string {
  return readFileSync(join(process.cwd(), "src/styles.css"), "utf8");
}
