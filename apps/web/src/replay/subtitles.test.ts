import { describe, expect, it } from "vitest";
import {
  CAPTION_SECONDS,
  SUBTITLE_CHARS,
  SUBTITLE_SECONDS,
  subtitleAt,
  subtitleChunks,
} from "./subtitles.ts";

const LONG =
  "Pharynx first pass: the main airway column looks good. But it leaks forward into the oral-cavity air above the tongue, which is not pharynx at all. I'm removing that part with a negative scribble.";

describe("subtitleChunks", () => {
  it("keeps short words whole", () => {
    expect(subtitleChunks("  Looking at the scan.  ")).toEqual(["Looking at the scan."]);
    expect(subtitleChunks("")).toEqual([]);
  });

  it("splits a narration at sentence ends, never cutting it", () => {
    const chunks = subtitleChunks(LONG);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(SUBTITLE_CHARS);
    expect(chunks.join(" ")).toBe(LONG);
    expect(chunks[0]).toBe("Pharynx first pass: the main airway column looks good.");
  });

  it("splits a long sentence after a comma where one falls late enough", () => {
    const sentence =
      "The main airway column looks good from the nasopharynx down to the epiglottis, but it leaks forward into the oral cavity.";
    const [first, second] = subtitleChunks(sentence, 90);
    expect(first).toBe(
      "The main airway column looks good from the nasopharynx down to the epiglottis,",
    );
    expect(second).toBe("but it leaks forward into the oral cavity.");
  });

  it("splits a sentence longer than a subtitle between words", () => {
    const sentence = `${"word ".repeat(40).trim()}.`;
    const chunks = subtitleChunks(sentence, 30);
    expect(chunks.every((chunk) => chunk.length <= 30)).toBe(true);
    expect(chunks.join(" ")).toBe(sentence);
  });
});

describe("subtitleAt", () => {
  const times = [0, 2, 30];
  it("shows the latest words for a few seconds on screen, at any speed", () => {
    expect(subtitleAt(null, "Hi.", times, 5, 1)).toBeNull();
    expect(subtitleAt(1, "Hi.", times, 1, 1)).toBeNull();
    expect(subtitleAt(1, "Hi.", times, 2 + CAPTION_SECONDS, 1)?.text).toBe("Hi.");
    expect(subtitleAt(1, "Hi.", times, 2 + CAPTION_SECONDS + 0.1, 1)).toBeNull();
    // At 4x the display clock runs four times faster: the words last as long on screen.
    expect(subtitleAt(1, "Hi.", times, 2 + 4 * CAPTION_SECONDS - 0.1, 4)).not.toBeNull();
    expect(subtitleAt(1, "Hi.", times, 2 + 4 * CAPTION_SECONDS + 0.1, 4)).toBeNull();
    expect(subtitleAt(1, "Hi.", times, 2 + CAPTION_SECONDS / 2 + 0.1, 0.5)).toBeNull();
  });

  it("goes through a long narration a piece at a time", () => {
    const chunks = subtitleChunks(LONG);
    const total = Math.max(CAPTION_SECONDS, chunks.length * SUBTITLE_SECONDS);
    const pieces = chunks.map((_, n) =>
      subtitleAt(1, LONG, times, 2 + (total / chunks.length) * (n + 0.5), 1),
    );
    expect(pieces.map((piece) => piece?.text)).toEqual(chunks);
    expect(pieces.map((piece) => piece?.piece)).toEqual(chunks.map((_, n) => n));
    expect(subtitleAt(1, LONG, times, 2 + total + 0.1, 1)).toBeNull();
  });
});
