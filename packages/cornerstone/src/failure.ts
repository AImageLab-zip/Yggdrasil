/**
 * Why a series failed to load, in the classes a reader can act on (spec §12): the
 * connection (offline, a network error, the server or storage failing: try again), access (the
 * server refused: ask an admin), or a damaged file (it does not decrypt, decode or parse: trying
 * again will not help), or an image too large for a browser (upload it in parts). Read from the error and the errors it wraps (`cause`).
 */
import { defineMessages } from "react-intl";

export type FailureCause = "connection" | "access" | "damaged" | "tooLarge";

/** The class of `error`'s failure, or undefined when nothing says. */
export function failureCause(error: unknown): FailureCause | undefined {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "connection";
  const seen = new Set<unknown>();
  for (let at = error; at !== undefined && at !== null && !seen.has(at); ) {
    seen.add(at);
    if (typeof at !== "object") break;
    const { status, name, code } = at as { status?: unknown; name?: unknown; code?: unknown };
    if (typeof status === "number") {
      if (status === 401 || status === 403) return "access";
      if (status >= 500 || status === 0 || status === 408 || status === 429) return "connection";
    }
    // More pixels than a browser shows, or than it had memory for.
    if (code === "too-large" || (name === "RangeError" && /allocat/i.test(String(at)))) {
      return "tooLarge";
    }
    // fetch's network failure; an aborted or timed-out request.
    if (name === "TypeError" || name === "AbortError" || name === "TimeoutError") {
      return "connection";
    }
    // WebCrypto's failed decryption; a file the readers refused.
    if (name === "OperationError" || name === "VolumeLoadError" || name === "SyntaxError") {
      return "damaged";
    }
    if (code === "format" || code === "unsupported" || code === "geometry") return "damaged";
    at = (at as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Why a load failed, said after the viewer's own sentence ("Volume failed to load."). */
export const causeMessages = defineMessages({
  connection: { id: "viewer.cause.connection", defaultMessage: "The connection failed." },
  access: { id: "viewer.cause.access", defaultMessage: "No access to the file." },
  tooLarge: {
    id: "viewer.cause.tooLarge",
    defaultMessage:
      "It is too large for a browser (at most 268 million pixels, 32,767 a side). Upload it in smaller parts.",
  },
  damaged: { id: "viewer.cause.damaged", defaultMessage: "The file is damaged." },
});
