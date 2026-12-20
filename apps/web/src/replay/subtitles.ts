/**
 * The agent's words as subtitles under the viewer, made to read on a screen recording: short
 * pieces that fit the caption's line, shown one after the other for a few seconds each. A long
 * narration is split at sentence ends (else between words), never cut: each piece is shown whole.
 */

/** The most characters of one subtitle by default: about one line of a wide player. */
export const SUBTITLE_CHARS = 90;
/** How long a subtitle stays on screen at least, in seconds of wall time. */
export const SUBTITLE_SECONDS = 3.5;
/** How long the words of one step stay on screen at least, in seconds of wall time. */
export const CAPTION_SECONDS = 6;

/** Splits `text` into subtitles of at most `max` characters, at sentence ends where it can. */
export function subtitleChunks(text: string, max = SUBTITLE_CHARS): string[] {
  const words = text.replace(/\s+/g, " ").trim();
  if (words === "") return [];
  const sentences = words.match(/[^.!?…]+(?:[.!?…]+["'”’)]*|$)\s*/g) ?? [words];
  const chunks: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim() !== "") chunks.push(current.trim());
    current = "";
  };
  for (const sentence of sentences) {
    if (`${current}${sentence}`.trim().length <= max) {
      current += sentence;
      continue;
    }
    push();
    if (sentence.trim().length <= max) {
      current = sentence;
      continue;
    }
    // A sentence longer than a subtitle: split after a comma, a colon, a semicolon or a dash
    // where one falls in the subtitle's second half, else between words (a word longer than a
    // subtitle stays whole).
    let rest = sentence.trim();
    while (rest.length > max) {
      const head = rest.slice(0, max + 1);
      const clause = Math.max(
        ...[", ", "; ", ": ", " – ", " — "].map((mark) => head.lastIndexOf(mark)),
      );
      const space = head.lastIndexOf(" ");
      const at = clause >= max * 0.5 ? clause + 1 : space > 0 ? space : rest.indexOf(" ", max);
      if (at <= 0) break;
      chunks.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    current = rest;
    push();
  }
  push();
  return chunks;
}

/**
 * The subtitle on screen at display time `time`: of the latest `say` step (`say`, its display
 * time in `times`), the piece its age reaches, while it is shown; null before the first words and
 * once they are over. `max` is the most characters of a piece (what fits the line). The display
 * clock runs at `speed`, so ages are divided by it: a piece lasts
 * the same on screen at any speed, in compressed and in real time alike.
 */
export function subtitleAt(
  say: number | null,
  text: string,
  times: readonly number[],
  time: number,
  speed: number,
  max = SUBTITLE_CHARS,
): { readonly step: number; readonly piece: number; readonly text: string } | null {
  if (say === null) return null;
  const chunks = subtitleChunks(text, max);
  if (chunks.length === 0) return null;
  const age = (time - (times[say] ?? 0)) / Math.max(speed, 1e-6);
  const total = Math.max(CAPTION_SECONDS, chunks.length * SUBTITLE_SECONDS);
  if (age < 0 || age > total) return null;
  const piece = Math.min(chunks.length - 1, Math.floor(age / (total / chunks.length)));
  return { step: say, piece, text: chunks[piece] as string };
}
