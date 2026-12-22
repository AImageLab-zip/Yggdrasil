import {
  cloneElement,
  type ReactElement,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Tooltip as RACTooltip,
  type TooltipProps as RACTooltipProps,
  TooltipTrigger,
} from "react-aria-components";

export interface TooltipProps extends Pick<RACTooltipProps, "placement" | "offset"> {
  /** What the tooltip says: a short description of the control, never the only way to learn it. */
  content: ReactNode;
  /**
   * The control it describes: a React Aria control (or one wrapped in its `Focusable`, which must
   * have an interactive role), so keyboard users see the tooltip too.
   */
  children: ReactElement<{ ref?: Ref<HTMLElement> }>;
  /** Milliseconds of hover before it shows; focus shows it at once. */
  delay?: number;
  isDisabled?: boolean;
}

/** Where `element` is on the page, or null once it is not laid out (removed, hidden). */
function placeOf(element: HTMLElement | null): string | null {
  if (!element?.isConnected) return null;
  const { left, top, width, height } = element.getBoundingClientRect();
  return width === 0 && height === 0 ? null : `${left},${top},${width},${height}`;
}

/**
 * A short text shown on hover and keyboard focus (spec §17), in place of the browser's `title`,
 * which keyboard and touch users never see. Escape hides it. It closes once its control moves or
 * leaves the page (a toolbar laid out again under a still pointer): it would stay where the
 * control was, or in the page's corner.
 */
export function Tooltip({
  content,
  children,
  placement = "top",
  offset = 6,
  delay = 600,
  isDisabled,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  const own = children.props.ref;
  const ref = useCallback(
    (element: HTMLElement | null) => {
      trigger.current = element;
      if (typeof own === "function") own(element);
      else if (own) own.current = element;
    },
    [own],
  );
  useEffect(() => {
    if (!open) return;
    const at = placeOf(trigger.current);
    let frame = 0;
    const follow = () => {
      if (placeOf(trigger.current) !== at) {
        setOpen(false);
        return;
      }
      frame = requestAnimationFrame(follow);
    };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, [open]);
  return (
    <TooltipTrigger
      delay={delay}
      closeDelay={0}
      isDisabled={isDisabled}
      isOpen={open}
      onOpenChange={setOpen}
    >
      {cloneElement(children, { ref })}
      {/* Rendered only while open: states snap, so there is no exit to play, and React Aria can
          keep a tooltip that closed while another opened in its exit state and draw it
          later, unplaced, over the page's top corner. */}
      {open && (
        <RACTooltip
          placement={placement}
          offset={offset}
          // It never takes a click: what lies under it stays usable.
          className="pointer-events-none max-w-xs rounded-control bg-fg px-2 py-1 text-xs text-surface shadow-overlay"
        >
          {content}
        </RACTooltip>
      )}
    </TooltipTrigger>
  );
}
