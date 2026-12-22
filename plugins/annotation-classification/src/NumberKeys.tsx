import { cn, Kbd } from "@yggdrasil/ui";
import type { KeyboardEvent, ReactNode } from "react";

/** How many options number keys reach: 1–9, then 0 for the tenth. */
const NUMBER_KEYS = 10;

/** The number key that selects option `index`, if any. */
export function numberKey(index: number): string | undefined {
  return index < NUMBER_KEYS ? String((index + 1) % 10) : undefined;
}

export interface NumberKeysProps {
  /** How many options there are; digits beyond them do nothing. */
  count: number;
  /** Picks option `index` (0 for the key 1). */
  onPick: (index: number) => void;
  disabled?: boolean;
  /** The host's digits act on this field too (`InputProps.takesKeys`). */
  active?: boolean | undefined;
  children: ReactNode;
}

/**
 * While focus is inside `children`, digits pick the option with that number (spec §12). Keys
 * with a modifier pass through, so browser and app shortcuts keep working.
 */
export function NumberKeys({ count, onPick, disabled, active, children }: NumberKeysProps) {
  const onKeyDown = (event: KeyboardEvent) => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!/^[0-9]$/.test(event.key)) return;
    const index = (Number(event.key) + 9) % 10;
    if (index >= count) return;
    event.preventDefault();
    onPick(index);
  };
  // The controls inside stay fully operable without this shortcut, so the wrapper needs no role.
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a keyboard shortcut for the group inside
    <div className="group/keys" onKeyDown={onKeyDown} data-keys={active || undefined}>
      {children}
    </div>
  );
}

/**
 * Option `index`'s number key, shown while digits pick it: inside `NumberKeys` that has the focus
 * or the host's keys. Its room is kept otherwise, so nothing moves when another question takes
 * them. Screen readers skip it: the cheat sheet lists the keys.
 */
export function KeyBadge({ index, className }: { index: number; className?: string }) {
  const key = numberKey(index);
  if (!key) return null;
  return (
    <Kbd
      aria-hidden
      className={cn(
        "invisible shrink-0 group-focus-within/keys:visible group-data-keys/keys:visible",
        className,
      )}
    >
      {key}
    </Kbd>
  );
}
