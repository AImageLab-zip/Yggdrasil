import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  Button,
  EmptyState,
  escapeHtml,
  GuideHighlight,
  type GuideStep,
  guideElement,
  Menu,
  MenuItem,
  MenuTrigger,
  PageState,
} from "../src/index.ts";
import { expectNoAxeViolations } from "./axe.ts";

const LABELS = {
  next: "Next",
  previous: "Previous",
  done: "Done",
  close: "Close the guide",
  progress: "{{current}} of {{total}}",
  name: "Guide",
};

// jsdom has no layout: every element gets one box, except those under `[hidden]`.
beforeEach(() => {
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (this: Element) {
    const list = this.closest("[hidden]") ? [] : [new DOMRect(0, 0, 10, 10)];
    return Object.assign(list, { item: (i: number) => list[i] ?? null }) as unknown as DOMRectList;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const node of document.querySelectorAll(".driver-popover, .driver-overlay")) node.remove();
});

describe("EmptyState", () => {
  test("says what is empty and what to do next, with an action", async () => {
    render(
      <EmptyState
        icon={FolderOpen}
        title="No patients yet."
        description="Uploaders add patients from the upload page."
        action={<Button>Upload data</Button>}
        data-guide="empty"
      />,
    );
    const status = screen.getByRole("status");
    expect(status.dataset.guide).toBe("empty");
    expect(status.textContent).toContain("No patients yet.");
    expect(status.textContent).toContain("Uploaders add patients");
    expect(screen.getByRole("button", { name: "Upload data" })).toBeDefined();
    await expectNoAxeViolations();
  });
});

describe("PageState", () => {
  test("is the page's heading, the reason and the way on", async () => {
    render(
      <PageState
        title="No access to this project"
        description="Ask a project admin."
        action={<Button>Back to projects</Button>}
        data-guide="state"
      />,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No access to this project");
    expect(screen.getByRole("button", { name: "Back to projects" })).toBeDefined();
    await expectNoAxeViolations();
  });
});

describe("guideElement", () => {
  test("finds the first visible anchor, inside another anchor when asked", () => {
    render(
      <div>
        <span data-guide="label-core" hidden>
          hidden
        </span>
        <div data-guide="task-a">
          <span data-guide="label-core">a</span>
        </div>
        <div data-guide="task-b">
          <span data-guide="label-core">b</span>
        </div>
      </div>,
    );
    expect(guideElement({ anchor: "label-core" })?.textContent).toBe("a");
    expect(guideElement({ anchor: "label-core", within: "task-b" })?.textContent).toBe("b");
    expect(guideElement({ anchor: "label-core", within: "task-c" })).toBeNull();
    expect(guideElement({ anchor: 'x"]' })).toBeNull();
  });
});

describe("GuideHighlight", () => {
  test("escapes text", () => {
    expect(escapeHtml(`<img src=x onerror="a()">&'`)).toBe(
      "&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;",
    );
  });

  test("walks the steps on the page, skipping missing ones, and reports the end", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const steps: GuideStep[] = [
      { anchor: "first", title: "First <b>", body: ["One.", "<script>x</script>"] },
      { anchor: "missing", body: ["Never shown."] },
      { anchor: "second", body: ["Two."] },
    ];
    render(
      <div>
        <button type="button" data-guide="first">
          A
        </button>
        <button type="button" data-guide="second">
          B
        </button>
        <GuideHighlight steps={steps} labels={LABELS} onClose={onClose} />
      </div>,
    );
    const popover = await screen.findByRole("dialog");
    expect(popover.querySelector(".driver-popover-title")?.textContent).toBe("First <b>");
    expect(popover.querySelector("script")).toBeNull();
    expect(popover.querySelector(".driver-popover-description")?.textContent).toBe(
      "One.<script>x</script>",
    );
    expect(popover.querySelector(".driver-popover-progress-text")?.textContent).toBe("1 of 2");
    expect(document.querySelector('[data-guide="first"]')?.classList).toContain(
      "driver-active-element",
    );
    expect(popover.getAttribute("aria-labelledby")).toBe("driver-popover-title");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("dialog", { name: "Guide" }).textContent).toContain("Two.");
    expect(screen.getByRole("dialog").textContent).not.toContain("Never shown.");
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("marks only controls as opening the popover, and restores them after", async () => {
    const user = userEvent.setup();
    const steps: GuideStep[] = [
      { anchor: "panel", body: ["A panel."] },
      { anchor: "button", body: ["A button."] },
    ];
    render(
      <div>
        <section data-guide="panel" aria-label="Panel">
          Panel
        </section>
        <button type="button" data-guide="button" aria-expanded="false">
          B
        </button>
        <GuideHighlight steps={steps} labels={LABELS} onClose={() => {}} />
      </div>,
    );
    await screen.findByRole("dialog");
    const panel = document.querySelector('[data-guide="panel"]');
    const button = document.querySelector('[data-guide="button"]');
    expect(panel?.classList).toContain("driver-active-element");
    // Driver.js marks it when the step is drawn; the step's end of transition unmarks it.
    await waitFor(() => expect(panel?.hasAttribute("aria-expanded")).toBe(false));
    expect(panel?.hasAttribute("aria-haspopup")).toBe(false);
    await expectNoAxeViolations();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(button?.getAttribute("aria-expanded")).toBe("false"));
  });

  test("closes with Escape and ends at once when nothing is on the page", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { rerender } = render(
      <div>
        <span data-guide="only">X</span>
        <GuideHighlight
          steps={[{ anchor: "only", body: ["Only."] }]}
          labels={LABELS}
          onClose={onClose}
        />
      </div>,
    );
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    const none = vi.fn();
    rerender(
      <div>
        <GuideHighlight
          steps={[{ anchor: "absent", body: ["No."] }]}
          labels={LABELS}
          onClose={none}
        />
      </div>,
    );
    expect(none).toHaveBeenCalledTimes(1);
  });

  test("starts on Next with no Previous, and gives focus back to the opener", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <div>
        <button type="button">Help</button>
        <span data-guide="a">A</span>
        <span data-guide="b">B</span>
      </div>,
    );
    screen.getByRole("button", { name: "Help" }).focus();
    const steps: GuideStep[] = [
      { anchor: "a", body: ["First."] },
      { anchor: "b", body: ["Second."] },
    ];
    rerender(
      <div>
        <button type="button">Help</button>
        <span data-guide="a">A</span>
        <span data-guide="b">B</span>
        <GuideHighlight steps={steps} labels={LABELS} onClose={() => undefined} />
      </div>,
    );
    const dialog = await screen.findByRole("dialog");
    const previous = dialog.querySelector<HTMLElement>(".driver-popover-prev-btn");
    expect(!previous || previous.style.display === "none").toBe(true);
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Next"));
    await user.keyboard("{Escape}");
    expect(document.activeElement?.textContent).toBe("Help");
  });

  test("started from a menu item, gives focus back to the menu's button", async () => {
    const user = userEvent.setup();
    const steps: GuideStep[] = [{ anchor: "a", body: ["First."] }];
    function Page() {
      const [running, setRunning] = useState<GuideStep[] | null>(null);
      return (
        <div>
          <MenuTrigger>
            <Button>Help</Button>
            <Menu onAction={() => setRunning(steps)}>
              <MenuItem id="guide">Guide to this page</MenuItem>
            </Menu>
          </MenuTrigger>
          <span data-guide="a">A</span>
          <GuideHighlight steps={running} labels={LABELS} onClose={() => setRunning(null)} />
        </div>
      );
    }
    render(<Page />);
    screen.getByRole("button", { name: "Help" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog");
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Done"));
    await user.keyboard("{Escape}");
    expect(document.activeElement?.textContent).toBe("Help");
  });

  test("stops without reporting when it unmounts", async () => {
    const onClose = vi.fn();
    const { unmount } = render(
      <div>
        <span data-guide="only">X</span>
        <GuideHighlight
          steps={[{ anchor: "only", body: ["Only."] }]}
          labels={LABELS}
          onClose={onClose}
        />
      </div>,
    );
    await screen.findByRole("dialog");
    act(() => unmount());
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector(".driver-popover")).toBeNull();
  });
});
