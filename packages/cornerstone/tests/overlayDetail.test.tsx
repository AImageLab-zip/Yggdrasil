// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DETAIL_LINGER_MS,
  OverlayDetail,
  OverlayPosition,
  setViewerDetails,
  toggleViewerDetails,
  VIEWER_DETAILS_KEY,
  viewerDetails,
} from "../src/overlayDetail.tsx";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setViewerDetails(false);
  localStorage.clear();
});

const detail = (container: HTMLElement) =>
  container.querySelector('[data-guide="voi"]')?.getAttribute("data-detail");

describe("the details choice", () => {
  it("is off until the reader turns it on, and is kept on this device", () => {
    expect(viewerDetails()).toBe(false);
    expect(localStorage.getItem(VIEWER_DETAILS_KEY)).toBeNull();
    toggleViewerDetails();
    expect(viewerDetails()).toBe(true);
    expect(localStorage.getItem(VIEWER_DETAILS_KEY)).toBe("on");
    toggleViewerDetails();
    expect(viewerDetails()).toBe(false);
    expect(localStorage.getItem(VIEWER_DETAILS_KEY)).toBeNull();
  });

  it("follows the choice made in another tab", () => {
    localStorage.setItem(VIEWER_DETAILS_KEY, "on");
    window.dispatchEvent(new StorageEvent("storage", { key: VIEWER_DETAILS_KEY }));
    expect(viewerDetails()).toBe(true);
  });

  it("shows every detail while it is on", () => {
    const { container } = render(
      <OverlayDetail value="W 400 L 40" data-guide="voi">
        W 400 L 40
      </OverlayDetail>,
    );
    expect(detail(container)).toBe("off");
    act(() => toggleViewerDetails());
    expect(detail(container)).toBe("on");
    act(() => toggleViewerDetails());
    expect(detail(container)).toBe("off");
  });
});

describe("OverlayDetail", () => {
  it("stays in the page while hidden, with its text", () => {
    const { container } = render(
      <OverlayDetail value="W 400 L 40" data-guide="voi" className="end-2">
        W 400 L 40
      </OverlayDetail>,
    );
    const element = container.querySelector('[data-guide="voi"]');
    expect(element?.textContent).toBe("W 400 L 40");
    expect(element?.className).toContain("opacity-0");
    expect(element?.className).toContain("end-2");
    // The pointer and the keyboard focus of its view show it, with no script.
    expect(element?.className).toContain("group-hover/view:opacity-100");
    expect(element?.className).toContain("group-focus-visible/view:opacity-100");
    expect(element?.className).toContain("motion-reduce:transition-none");
  });

  it("shows for a moment after its value changes, not when the value arrives", () => {
    const show = (value?: string) => (
      <OverlayDetail value={value} data-guide="voi">
        {value}
      </OverlayDetail>
    );
    const { container, rerender } = render(show());
    expect(detail(container)).toBe("off");
    // The view opens: its first window is not a change.
    rerender(show("W 400 L 40"));
    expect(detail(container)).toBe("off");
    rerender(show("W 1500 L -600"));
    expect(detail(container)).toBe("on");
    act(() => {
      vi.advanceTimersByTime(DETAIL_LINGER_MS - 1);
    });
    expect(detail(container)).toBe("on");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(detail(container)).toBe("off");
  });

  it("stays while the value keeps changing, then a moment more", () => {
    const show = (value: number) => (
      <OverlayDetail value={value} data-guide="voi">
        {value}
      </OverlayDetail>
    );
    const { container, rerender } = render(show(100));
    for (const zoom of [110, 120, 130]) {
      rerender(show(zoom));
      act(() => {
        vi.advanceTimersByTime(DETAIL_LINGER_MS - 100);
      });
      expect(detail(container)).toBe("on");
    }
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(detail(container)).toBe("off");
  });

  it("does not show for a render that leaves its value as it was", () => {
    const show = (slice: number) => (
      <OverlayDetail value="W 400 L 40" data-guide="voi">
        {slice}
      </OverlayDetail>
    );
    const { container, rerender } = render(show(1));
    // Scrolling the slices redraws the texts: the window is the same.
    rerender(show(2));
    expect(detail(container)).toBe("off");
  });
});

describe("OverlayPosition", () => {
  it("reads as the sentence and draws the short form", () => {
    const { container } = render(
      <OverlayPosition label="Slice 45 of 89" index={45} count={89} data-guide="position" />,
    );
    const element = container.querySelector('[data-guide="position"]');
    // The element's text is the sentence alone: the short form is drawn from an attribute.
    expect(element?.textContent).toBe("Slice 45 of 89");
    const short = element?.querySelector("[data-compact]");
    expect(short?.getAttribute("data-compact")).toBe("45 / 89");
    expect(short?.getAttribute("aria-hidden")).toBe("true");
    expect(element?.className).toContain("font-pixel");
    // Never one of a view's details: it has no hidden state.
    expect(element?.hasAttribute("data-detail")).toBe(false);
    expect(element?.className).not.toContain("opacity-0");
  });

  it("draws nothing for a single image, which still reads as the sentence", () => {
    const { container } = render(
      <OverlayPosition label="Image 1 of 1" index={1} count={1} data-guide="position" />,
    );
    const element = container.querySelector('[data-guide="position"]');
    expect(element?.textContent).toBe("Image 1 of 1");
    expect(element?.querySelector("[data-compact]")).toBeNull();
  });
});
