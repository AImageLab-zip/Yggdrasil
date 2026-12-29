import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { cn, type GuideProps } from "../cn.ts";
import { Loader } from "./Loader.tsx";
import { Strip } from "./Strip.tsx";

/** Bytes read of what is being loaded. */
export interface LoadProgress {
  readonly loaded: number;
  readonly total: number;
}

/**
 * Where a load stands, for the spinners below it (a series' viewer: its bytes downloaded and
 * decrypted). `get` returns the same object until the progress changes; `describe` words it
 * ("12 of 40 MB"), so this package needs no catalog.
 */
export interface LoadProgressSource {
  subscribe(listener: () => void): () => void;
  get(): LoadProgress | undefined;
  describe(progress: LoadProgress): string;
}

/** Provided around a viewer whose bytes are counted; spinners inside show a determinate bar. */
export const LoadProgressContext = createContext<LoadProgressSource | null>(null);

export interface SpinnerProps extends GuideProps {
  /** What is loading, for screen readers, and on screen unless `quips` stand in for it there. */
  label: string;
  className?: string;
  /** Shows the bytes of a `LoadProgressContext` above it (default); off where reads are partial. */
  showProgress?: boolean;
  /** The loader's size: `lg` (44 px, the default: viewers) or `sm` (22 px: smaller places). */
  size?: "sm" | "lg";
  /**
   * Playful status lines shown on screen instead of the label, one at a time (a viewer's, from
   * the caller's catalog, so this package needs none). Hidden from screen readers, which hear
   * the label once.
   */
  quips?: readonly string[];
}

/** How long a quip stays on screen, in milliseconds; longer, without a fade, with reduced motion. */
export const QUIP_MS = 3000;
export const QUIP_REDUCED_MS = 8000;

/** Draws quip indexes: `next(count)` gives the index to show now. */
export interface QuipDeck {
  next(count: number): number;
}

/**
 * Deals quips in a random order and repeats none until all have been shown; then reshuffles,
 * never starting the new round with the line just shown. A new count starts a new deck.
 */
export function createQuipDeck(random: () => number = Math.random): QuipDeck {
  let size = -1;
  let order: number[] = [];
  let last = -1;
  return {
    next(count) {
      if (count <= 0) return -1;
      if (count !== size) {
        size = count;
        order = [];
        last = -1;
      }
      if (order.length === 0) {
        order = Array.from({ length: count }, (_, index) => index);
        for (let index = count - 1; index > 0; index--) {
          const other = Math.floor(random() * (index + 1));
          [order[index], order[other]] = [order[other] as number, order[index] as number];
        }
        // `pop` deals from the end: keep the line just shown away from it.
        if (count > 1 && order[count - 1] === last) {
          [order[0], order[count - 1]] = [order[count - 1] as number, order[0] as number];
        }
      }
      last = order.pop() as number;
      return last;
    },
  };
}

/** One deck for the session: each viewer's spinner goes on where the last one stopped. */
const sessionDeck = createQuipDeck();

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(REDUCED_MOTION).matches
  );
}

/** The quip to show now, as an index (`-1` without quips), changing every few seconds. */
function useQuip(count: number, deck: QuipDeck): { index: number; reduced: boolean } {
  const reduced = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
  const [index, setIndex] = useState(-1);
  useEffect(() => {
    if (count <= 0) {
      setIndex(-1);
      return;
    }
    setIndex((shown) => (shown >= 0 && shown < count ? shown : deck.next(count)));
    const timer = setInterval(
      () => setIndex(deck.next(count)),
      reduced ? QUIP_REDUCED_MS : QUIP_MS,
    );
    return () => clearInterval(timer);
  }, [count, reduced, deck]);
  return { index, reduced };
}

/** The bytes loaded so far, as a strip with the same in words. */
function Bytes({ source, label }: { source: LoadProgressSource; label: string }) {
  const progress = useSyncExternalStore(source.subscribe, source.get);
  // Nothing until the first bytes arrive (the viewer's code may still be loading).
  if (!progress || progress.total <= 0 || progress.loaded <= 0) return null;
  const loaded = Math.min(progress.loaded, progress.total);
  const text = source.describe({ loaded, total: progress.total });
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={loaded}
      aria-valuetext={text}
      className="flex w-48 max-w-full flex-col items-center gap-1"
      data-part="bytes"
    >
      <Strip share={loaded / progress.total} smooth />
      <span aria-hidden className="max-w-[80vw] text-xs text-fg-muted tabular-nums">
        {text}
      </span>
    </div>
  );
}

/**
 * Something loading (a series downloading and decrypting into a viewer): the loader (a line
 * running round a square; still, and pulsing, with reduced motion), what is loading in words, and,
 * inside a `LoadProgressContext`, a determinate strip of the bytes read. The words are a polite live region, read once; with
 * `quips`, they are for screen readers only and a rotating quip, hidden from them, shows instead.
 * The bar is a progressbar, so its changes are not read out on every step.
 */
export function Spinner({
  label,
  className,
  showProgress = true,
  size = "lg",
  quips,
  ...props
}: SpinnerProps) {
  const source = useContext(LoadProgressContext);
  const { index, reduced } = useQuip(quips?.length ?? 0, sessionDeck);
  const quip = index >= 0 ? quips?.[index] : undefined;
  return (
    <div
      className={cn("flex flex-col items-center justify-center gap-3 p-2 text-center", className)}
      data-part="spinner"
      {...props}
    >
      <Loader size={size} />
      <p
        role="status"
        aria-live="polite"
        className={cn("max-w-full wrap-break-word text-xs text-fg-muted", quips && "sr-only")}
      >
        {label}
      </p>
      {quip !== undefined && (
        <p
          key={reduced ? undefined : index}
          aria-hidden
          className="max-w-full wrap-break-word text-sm text-fg-muted animate-quip motion-reduce:animate-none"
          data-part="quip"
        >
          {quip}
        </p>
      )}
      {showProgress && source && <Bytes source={source} label={label} />}
    </div>
  );
}
