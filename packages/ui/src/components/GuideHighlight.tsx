import { type Config, type Driver, type DriveStep, driver } from "driver.js";
import { useEffect, useRef } from "react";

/** One step of a walkthrough: the element with `data-guide="anchor"` and what to say about it. */
export interface GuideStep {
  /** The `data-guide` value of the element to highlight. */
  readonly anchor: string;
  /** An anchor the element lies inside, for anchors that repeat on a page. */
  readonly within?: string;
  readonly title?: string;
  /** Paragraphs, in order. Plain text: it is escaped, never read as HTML. */
  readonly body: readonly string[];
  readonly side?: "top" | "right" | "bottom" | "left";
  readonly align?: "start" | "center" | "end";
}

/** The walkthrough's own words, localized by the host. */
export interface GuideLabels {
  readonly next: string;
  readonly previous: string;
  readonly done: string;
  readonly close: string;
  /** Progress, with `{{current}}` and `{{total}}` where the numbers go ("{{current}} of {{total}}"). */
  readonly progress: string;
  /** The popover's accessible name for steps without a title ("Guide"). */
  readonly name: string;
}

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Text made safe for `innerHTML`, which is how Driver.js writes popover content. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

const selector = (anchor: string) => `[data-guide="${CSS.escape(anchor)}"]`;

function visible(element: Element): boolean {
  if (element.closest("[hidden], [inert]")) return false;
  return element.getClientRects().length > 0;
}

/**
 * The element a step highlights: the first visible one with its anchor (inside `within`, when
 * given), or null when the page does not show it.
 */
export function guideElement(
  step: Pick<GuideStep, "anchor" | "within">,
  root: ParentNode = document,
): Element | null {
  const scopes = step.within ? [...root.querySelectorAll(selector(step.within))] : [root];
  for (const scope of scopes) {
    for (const element of scope.querySelectorAll(selector(step.anchor))) {
      if (visible(element)) return element;
    }
  }
  return null;
}

/** The steps whose elements are on the page, each with its element. */
export function presentSteps(
  steps: readonly GuideStep[],
  root: ParentNode = document,
): { step: GuideStep; element: Element }[] {
  return steps.flatMap((step) => {
    const element = guideElement(step, root);
    return element ? [{ step, element }] : [];
  });
}

function driveSteps(steps: readonly GuideStep[]): DriveStep[] {
  return presentSteps(steps).map(({ step, element }, index) => ({
    element,
    popover: {
      // No disabled "Previous" on the first step.
      ...(index === 0 && { showButtons: ["next", "close"] as const }),
      ...(step.title && { title: escapeHtml(step.title) }),
      description: step.body.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join(""),
      ...(step.side && { side: step.side }),
      ...(step.align && { align: step.align }),
    },
  }));
}

/** Roles that may say they open a popup (WAI-ARIA `aria-expanded`, `aria-haspopup`). */
const POPUP_ROLES = new Set([
  "application",
  "button",
  "checkbox",
  "combobox",
  "gridcell",
  "link",
  "menuitem",
  "row",
  "tab",
  "treeitem",
]);

function mayOpenPopup(element: Element): boolean {
  const role = element.getAttribute("role");
  if (role) return POPUP_ROLES.has(role);
  const tag = element.tagName.toLowerCase();
  return tag === "button" || tag === "summary" || (tag === "a" && element.hasAttribute("href"));
}

/**
 * Driver.js marks the highlighted element as opening the popover (`aria-haspopup`,
 * `aria-expanded`, `aria-controls`), which ARIA forbids on most roles (a panel, a list): those
 * elements lose the marks again. Driver.js puts back what the element had when the step ends.
 */
function unmarkPopup(element: Element | undefined): void {
  if (!element || mayOpenPopup(element)) return;
  for (const name of ["aria-haspopup", "aria-expanded", "aria-controls"]) {
    element.removeAttribute(name);
  }
}

function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Starts a walkthrough with Driver.js (MIT) over the steps whose elements are on the page,
 * styled with the guide-amber highlight. Returns null when none is. `onClose` runs when the reader
 * ends it (done, close, Escape), not when the caller calls `destroy()`.
 */
export function startGuide(
  steps: readonly GuideStep[],
  labels: GuideLabels,
  onClose?: () => void,
): Driver | null {
  const driveable = driveSteps(steps);
  if (driveable.length === 0) return null;
  const config: Config = {
    steps: driveable,
    animate: !reducedMotion(),
    overlayColor: "#0b0f0e",
    overlayOpacity: 0.55,
    stagePadding: 4,
    stageRadius: 6,
    // The highlighted control is shown, not used: a click could leave the page mid-tour.
    disableActiveInteraction: true,
    allowKeyboardControl: true,
    showProgress: driveable.length > 1,
    progressText: escapeHtml(labels.progress),
    nextBtnText: escapeHtml(labels.next),
    prevBtnText: escapeHtml(labels.previous),
    doneBtnText: escapeHtml(labels.done),
    closeBtnLabel: labels.close,
    popoverClass: "ygg-guide",
    onHighlighted: unmarkPopup,
    // Driver.js names the dialog by its title, which a step may not have (it then hides the
    // title element, which keeps a placeholder text).
    onPopoverRender: (popover) => {
      if (popover.title.style.display !== "none" && popover.title.textContent) {
        popover.wrapper.removeAttribute("aria-label");
      } else {
        popover.wrapper.removeAttribute("aria-labelledby");
        popover.wrapper.setAttribute("aria-label", labels.name);
        popover.title.textContent = "";
      }
      // Driver.js focuses the first button, the close "×": start on Next (or Done) instead,
      // once it has.
      requestAnimationFrame(() => {
        if (popover.wrapper.isConnected) popover.nextButton.focus();
      });
    },
    // Every way the reader ends it (done, close, Escape) asks first; `destroy()` does not.
    onDestroyStarted: () => {
      guide.destroy();
      onClose?.();
    },
  };
  const guide: Driver = driver(config);
  guide.drive();
  return guide;
}

/**
 * The control to give focus back to: the focused element, or, when that is an item of a menu
 * (Help's "Guide to this page", the workspace's More), the button that opened the menu, since the
 * item leaves the page with its menu.
 */
function openerOf(focused: Element | null): HTMLElement | null {
  if (!(focused instanceof HTMLElement)) return null;
  const menu = focused.closest('[role="menu"]');
  if (!menu) return focused;
  const trigger =
    (menu.id && document.querySelector(`[aria-controls~="${CSS.escape(menu.id)}"]`)) ||
    (menu.getAttribute("aria-labelledby") &&
      document.getElementById(menu.getAttribute("aria-labelledby")?.split(" ")[0] ?? "")) ||
    document.querySelector('[aria-haspopup][aria-expanded="true"]');
  return trigger instanceof HTMLElement ? trigger : focused;
}

export interface GuideHighlightProps {
  /** The walkthrough to show, or null for none. A new array starts it again from the first step. */
  steps: readonly GuideStep[] | null;
  labels: GuideLabels;
  /** The walkthrough ended, or none of its elements is on the page. */
  onClose: () => void;
}

/**
 * A walkthrough over the page's `data-guide` anchors (spec §12), drawn by Driver.js: the page
 * dims, the element of each step is cut out with a guide-amber outline, and a popover says what
 * it is. Keyboard: arrows move between steps, Escape closes, focus stays in the popover and
 * returns where it was. It renders nothing itself and stops when it unmounts.
 */
export function GuideHighlight({ steps, labels, onClose }: GuideHighlightProps) {
  const latest = useRef({ labels, onClose });
  latest.current = { labels, onClose };
  useEffect(() => {
    if (!steps) return;
    let closed = false;
    // Where focus was when the walkthrough started (the Help button): it goes back there.
    const opener = openerOf(document.activeElement);
    const close = () => {
      if (closed) return;
      closed = true;
      if (opener?.isConnected) opener.focus();
      latest.current.onClose();
    };
    const guide = startGuide(steps, latest.current.labels, close);
    if (!guide) {
      close();
      return;
    }
    return () => {
      closed = true;
      guide.destroy();
    };
  }, [steps]);
  return null;
}
