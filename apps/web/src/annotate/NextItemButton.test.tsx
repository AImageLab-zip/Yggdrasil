import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WorkspaceShell } from "@yggdrasil/viewer-shell";
import { useState } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { NextItem } from "./api.ts";
import { NextItemButton } from "./NextItemButton.tsx";
import type { AnnotationSession } from "./session.ts";

const queue = vi.hoisted(() => ({ items: [] as (NextItem | null)[] }));
vi.mock("./api.ts", () => ({ nextItem: async () => queue.items.shift() ?? null }));

afterEach(cleanup);

const item = (id: string) => ({ target: { kind: "series", id }, after: id }) as unknown as NextItem;
const place = { after: "a", optional: false };
const session = { flush: async () => {} } as unknown as AnnotationSession;

const settle = vi.fn(async () => {});

function Host({ missing }: { missing: number }) {
  const [current, setCurrent] = useState("a");
  return (
    <WorkspaceShell header={null} worklist={null} taskPanel={null}>
      <p>On {current}</p>
      <NextItemButton
        projectId="p"
        session={session}
        place={place}
        screen={current}
        isOnScreen={(next) => next.target.id === current && next.reading !== 2}
        settle={settle}
        onOpen={(next) => setCurrent(next.target.id)}
        primary
        missing={missing}
        current={current}
        onReturn={setCurrent}
      />
    </WorkspaceShell>
  );
}

const renderHost = (missing: number) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <Host missing={missing} />
    </IntlProvider>,
  );

describe("NextItemButton", () => {
  it("says when it leaves required tasks undone, with the way back", async () => {
    queue.items = [item("b")];
    renderHost(1);
    await userEvent.click(screen.getByRole("button", { name: /Next item/ }));
    expect(await screen.findByText("On b")).toBeDefined();
    expect(screen.getByText("A required task was left undone on the previous item.")).toBeDefined();
    await userEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(screen.getByText("On a")).toBeDefined();
  });

  it("moves past the item on screen when the queue names it (its optional work)", async () => {
    queue.items = [item("a"), item("c")];
    renderHost(0);
    await userEvent.click(screen.getByRole("button", { name: /Next item/ }));
    expect(await screen.findByText("On c")).toBeDefined();
  });

  it("opens the item on screen again for its second reading", async () => {
    queue.items = [{ ...item("a"), reading: 2 } as NextItem, item("c")];
    renderHost(0);
    await userEvent.click(screen.getByRole("button", { name: /Next item/ }));
    await waitFor(() => expect(queue.items).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(queue.items).toHaveLength(1);
    expect(screen.getByText("On a")).toBeDefined();
  });

  it("says when the only item left is the one on screen, once its work is saved", async () => {
    // Asked past its place, then from the start; both again once saved.
    queue.items = [null, item("a"), null, null, item("a"), null];
    renderHost(0);
    await userEvent.click(screen.getByRole("button", { name: /Next item/ }));
    expect(await screen.findByText("Only this item is left in your queue.")).toBeDefined();
    expect(settle).toHaveBeenCalledOnce();
    expect(screen.queryByText("Nothing left in your queue.")).toBeNull();
    // Its last answer reached the server meanwhile: nothing is left.
    queue.items = [null, item("a"), null];
    await userEvent.click(screen.getByRole("button", { name: /Next item/ }));
    expect(await screen.findByText("Nothing left in your queue.")).toBeDefined();
  });

  it("says plainly when the queue is empty", async () => {
    queue.items = [];
    renderHost(0);
    await userEvent.click(screen.getByRole("button", { name: /Next item/ }));
    expect(await screen.findByText("Nothing left in your queue.")).toBeDefined();
    expect(screen.queryByText(/left undone/)).toBeNull();
  });
});
