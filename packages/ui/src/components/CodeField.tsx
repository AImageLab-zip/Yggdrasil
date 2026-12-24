import {
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  FieldError,
  Input,
  TextField as RACTextField,
  type TextFieldProps as RACTextFieldProps,
  Text,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { FieldLabel } from "./FieldLabel.tsx";
import { descriptionClasses, errorClasses, fieldClasses } from "./fields.ts";

/**
 * The digits of a typed or pasted code. A run of exactly `length` digits is the code, whatever
 * stands around it ("Valid 10 minutes: 1234 5678"); otherwise the first digits there are.
 */
export function codeDigits(text: string, length: number): string {
  const plain = text.normalize("NFKC");
  const whole = plain.match(new RegExp(`(?<!\\d)\\d(?:[\\s-]?\\d){${length - 1}}(?!\\d)`));
  return (whole?.[0] ?? plain).replace(/\D/g, "").slice(0, length);
}

/**
 * What tells password managers whose code this is. `one-time-code` is right for both: phones and
 * Safari offer the code of a message or an email by it. But they also offer the authenticator's
 * code by it, which is wrong where the code was sent. So that field opts out in the ways they read:
 * 1Password by its attribute; Bitwarden by its own only for who turned that on, and otherwise by
 * the word "recovery" in any attribute, which it takes for a recovery code's field.
 */
const FROM = {
  authenticator: { name: "totp" },
  message: {
    name: "code",
    "data-1p-ignore": "true",
    "data-bwignore": "true",
    "data-not-authenticator": "like a recovery code",
  },
} as const;

export interface CodeFieldProps
  extends Omit<RACTextFieldProps, "children" | "value" | "onChange" | "name" | "type">,
    GuideProps {
  /** For a code sent by email, no "email" in it: password managers would fill the address in. */
  label: string;
  description?: string | undefined;
  errorMessage?: string | undefined;
  /** How many digits. */
  length: number;
  /** Who shows the person this code: their authenticator app, or a message sent to them. */
  from: keyof typeof FROM;
  /** The digits so far. */
  value: string;
  onChange: (digits: string) => void;
  /**
   * The last digit came, typed, pasted or filled in: once for each whole code. Not for a digit put
   * right before the last: there may be another to put right.
   */
  onComplete?: ((digits: string) => void) | undefined;
}

/**
 * A numeric code, a box for each digit. It is one real text input under drawn boxes, so paste,
 * undo, password managers, phones' code suggestions and screen readers meet an ordinary field.
 * The selection is always a digit (typing replaces it), the empty place after the last one, or a
 * range the person made.
 */
export function CodeField({
  label,
  description,
  errorMessage,
  length,
  from,
  value,
  onChange,
  onComplete,
  className,
  isInvalid = false,
  ...props
}: CodeFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  const boxes = useRef<HTMLSpanElement>(null);
  /** The last key was Backspace. */
  const removed = useRef(false);
  const [focused, setFocused] = useState(false);
  const [[start, end], setSelection] = useState<readonly [number, number]>([0, 0]);

  /** Selects the digit at `index`; at or past the last one, the place after it. */
  const goTo = (index: number, digits = value) => {
    const at = Math.max(0, Math.min(index, digits.length));
    const to = Math.min(at + 1, digits.length);
    input.current?.setSelectionRange(at, to);
    setSelection([at, to]);
  };

  // Refused: back to the field, a whole code selected, so the next one is typed over it.
  useEffect(() => {
    const field = input.current;
    if (!isInvalid || !field) return;
    const last = field.value.length;
    const first = last === length ? 0 : last;
    field.focus();
    field.setSelectionRange(first, last);
    setSelection([first, last]);
  }, [isInvalid, length]);

  const typed = () => {
    const field = input.current;
    if (!field) return;
    const raw = field.value;
    const caret = field.selectionStart ?? raw.length;
    let next = codeDigits(raw, length);
    let at = raw === next ? caret : codeDigits(raw.slice(0, caret), length).length;
    if (/\D/.test(raw) && next.length < value.length) {
      // A letter over a digit: nothing typed.
      next = value;
      at = start;
    } else if (raw.length < value.length && caret < raw.length && removed.current) {
      // Backspace on a digit in the middle goes back to the one before.
      at = Math.max(0, caret - 1);
    }
    if (raw !== next) field.value = next;
    goTo(at, next);
    if (next === value) return;
    onChange(next);
    if (at === length) onComplete?.(next);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    removed.current = event.key === "Backspace";
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const to = {
      ArrowLeft: start - 1,
      ArrowRight: start + 1,
      ArrowUp: 0,
      Home: 0,
      ArrowDown: value.length,
      End: value.length,
    }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    goTo(to);
  };

  const onPaste = (event: ClipboardEvent) => {
    // A whole code takes the place of what is there, wherever the caret is.
    const pasted = codeDigits(event.clipboardData.getData("text"), length);
    if (pasted.length === length) input.current?.select();
  };

  const onClick = (event: MouseEvent) => {
    // The text under the boxes does not line up with them: the box says which digit. A click a
    // password manager or a screen reader makes has no place.
    if (event.detail === 0) return;
    if (event.detail > 1) return input.current?.select();
    const after = [...(boxes.current?.children ?? [])].findIndex(
      (box) => event.clientX < box.getBoundingClientRect().right,
    );
    goTo(after < 0 ? value.length : after);
  };

  const onSelect = () => {
    const field = input.current;
    if (!field) return;
    const from = field.selectionStart ?? 0;
    const to = field.selectionEnd ?? from;
    if (from === to && from < field.value.length) goTo(from, field.value);
    else setSelection([from, to]);
  };

  return (
    <RACTextField
      {...props}
      isInvalid={isInvalid}
      value={value}
      className={withClassName(className, fieldClasses)}
    >
      <FieldLabel label={label} required={props.isRequired} />
      <div className="relative">
        <Input
          {...FROM[from]}
          ref={input}
          inputMode="numeric"
          autoComplete="one-time-code"
          autoCorrect="off"
          spellCheck={false}
          onChange={typed}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onClick={onClick}
          onSelect={onSelect}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          // As wide as the field, the boxes at its start: a password manager's button at its end
          // covers no digit. Its text and selection are the boxes' to draw; hidden by colour, as
          // password managers take a transparent field for one that is not there.
          className="absolute inset-0 size-full cursor-text border-0 bg-transparent p-0 text-base text-transparent caret-transparent outline-none forced-color-adjust-none [-webkit-text-fill-color:transparent] selection:bg-transparent selection:text-transparent"
        />
        <span
          ref={boxes}
          aria-hidden
          translate="no"
          data-code-boxes
          className="pointer-events-none relative flex gap-1.5"
        >
          {Array.from({ length }, (_, index) => {
            const digit = value[index];
            const inRange = focused && index >= start && index < end;
            const here = focused && index === Math.min(start, length - 1);
            return (
              <span
                key={index}
                className={cn(
                  "flex h-11 min-w-0 max-w-10 flex-1 items-center justify-center rounded-control border border-line-strong bg-surface font-mono text-lg text-fg",
                  // Halves to read by: 1234 5678.
                  index === length / 2 && "ms-1.5",
                  isInvalid && "border-error",
                  inRange && "bg-signal-200 text-ink-900 forced-colors:border-[Highlight]",
                  // A refused code is selected whole: not in the green of what is right.
                  inRange && isInvalid && "bg-error/15 text-fg",
                  here && "focus-ring",
                  props.isDisabled && "opacity-50",
                )}
              >
                {digit}
                {here && start === end && <span className="h-5 border-s border-fg" />}
              </span>
            );
          })}
        </span>
      </div>
      {description && (
        <Text slot="description" className={descriptionClasses}>
          {description}
        </Text>
      )}
      {/* Whole codes send themselves: the answer comes while the person is still in the field. */}
      <div aria-live="assertive" className="empty:-mt-1">
        <FieldError className={errorClasses}>{errorMessage}</FieldError>
      </div>
    </RACTextField>
  );
}
