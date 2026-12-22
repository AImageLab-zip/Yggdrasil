import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { PanelSection } from "./PanelSection.tsx";
import { SECTIONS_KEY, setSectionOpen } from "./sectionsOpen.ts";

afterEach(() => {
  cleanup();
  setSectionOpen("test-display", false);
  setSectionOpen("test-proposals", false);
  localStorage.clear();
});

const body = () => screen.getByText("Opacity").closest("div[hidden], div") as HTMLElement;

describe("a section that opens in place", () => {
  it("is one row until opened, and remembers its state on this device", async () => {
    const { unmount } = render(
      <PanelSection title="Display" disclosure={{ id: "test-display", summary: "60%" }}>
        <p>Opacity</p>
      </PanelSection>,
    );
    const toggle = screen.getByRole("button", { name: /Display/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body().hidden).toBe(true);
    // Closed, it still says what it is set to.
    expect(toggle.textContent).toContain("60%");
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(body().hidden).toBe(false);
    expect(JSON.parse(localStorage.getItem(SECTIONS_KEY) ?? "{}")).toEqual({
      "test-display": true,
    });
    // The same section of the next task opens the same way.
    unmount();
    render(
      <PanelSection title="Display" disclosure={{ id: "test-display" }}>
        <p>Opacity</p>
      </PanelSection>,
    );
    expect(screen.getByRole("button", { name: /Display/ }).getAttribute("aria-expanded")).toBe(
      "true",
    );
  });

  it("opens itself for what needs the reader, without changing their choice", async () => {
    const section = (attention: boolean) => (
      <PanelSection title="Proposals" disclosure={{ id: "test-proposals", attention }}>
        <p>Opacity</p>
      </PanelSection>
    );
    const { rerender } = render(section(true));
    const toggle = screen.getByRole("button", { name: /Proposals/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // Dealt with, it does not fold under the reader.
    rerender(section(false));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // Closed by hand, it stays closed on this task; the device's choice is untouched.
    await userEvent.click(toggle);
    rerender(section(true));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(localStorage.getItem(SECTIONS_KEY)).toBeNull();
  });

  it("is a plain section without a disclosure", () => {
    render(
      <PanelSection title="Labels">
        <p>Opacity</p>
      </PanelSection>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("heading", { name: "Labels" })).toBeDefined();
  });
});
