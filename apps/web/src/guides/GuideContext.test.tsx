import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Tour } from "@yggdrasil/specs";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { meQuery } from "../auth/session.ts";
import { GuideButton, GuideOffer, GuideProvider, usePageGuide } from "./GuideContext.tsx";
import {
  type GuideChange,
  type GuideRemote,
  type GuideState,
  mergeGuideStates,
  readGuideState,
  unseenNews,
  withNewsSeen,
  withSeen,
  writeGuideState,
} from "./store.ts";
import type { WhatsNew } from "./whatsNew.ts";

const page: Tour = { id: "test", steps: [{ anchor: "thing", body: [{ text: "The thing." }] }] };
const news: WhatsNew[] = [
  { id: "one", tour: { id: "n1", steps: [{ anchor: "thing", body: [{ text: "First news." }] }] } },
  { id: "two", tour: { id: "n2", steps: [{ anchor: "thing", body: [{ text: "Second news." }] }] } },
];

beforeEach(() => {
  localStorage.clear();
  // jsdom has no layout: give every element a box so the walkthrough finds it.
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => {
    const list = [new DOMRect(0, 0, 10, 10)];
    return Object.assign(list, { item: (i: number) => list[i] ?? null }) as unknown as DOMRectList;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const node of document.querySelectorAll(".driver-popover, .driver-overlay")) node.remove();
});

describe("guide state", () => {
  it("records offers and starts a new account at the latest news", () => {
    expect(readGuideState("u1")).toEqual({ seen: [] });
    const first = unseenNews(readGuideState("u1"), news);
    expect(first).toEqual({ unseen: [], start: { seen: [], whatsNew: "two" } });
    expect(unseenNews({ seen: [], whatsNew: "one" }, news).unseen.map((e) => e.id)).toEqual([
      "two",
    ]);
    expect(unseenNews({ seen: [], whatsNew: "unknown" }, news).unseen).toEqual([]);
    writeGuideState("u1", withNewsSeen(withSeen({ seen: [] }, "projects"), news));
    expect(readGuideState("u1")).toEqual({ seen: ["projects"], whatsNew: "two" });
    expect(readGuideState("u2")).toEqual({ seen: [] });
    localStorage.setItem("ygg-guides:u3", "{not json");
    expect(readGuideState("u3")).toEqual({ seen: [] });
  });

  it("merges this device's copy with the server's: every key, the later entry", () => {
    expect(
      mergeGuideStates({ seen: ["a"], whatsNew: "one" }, { seen: ["b"], whatsNew: "two" }, news),
    ).toEqual({ seen: ["b", "a"], whatsNew: "two" });
    expect(mergeGuideStates({ seen: [], whatsNew: "two" }, { seen: [] }, news)).toEqual({
      seen: [],
      whatsNew: "two",
    });
    // An entry this build does not know was written by a newer one.
    expect(
      mergeGuideStates({ seen: [], whatsNew: "two" }, { seen: [], whatsNew: "three" }, news)
        .whatsNew,
    ).toBe("three");
  });
});

function Page({ firstRun, autoStart }: { firstRun?: string; autoStart?: boolean }) {
  usePageGuide(page, firstRun, { autoStart: autoStart ?? false });
  return (
    <div>
      <GuideOffer />
      <GuideButton />
      <p data-guide="thing">Thing</p>
    </div>
  );
}

/** A server that keeps the account's state in memory, as `/v1/me/guides` does. */
function fakeServer(initial: GuideState | null = { seen: [] }) {
  // null: the server cannot say (offline); its changes are still recorded.
  let state = initial ?? undefined;
  const changes: GuideChange[] = [];
  const remote: GuideRemote = {
    read: async () => state,
    change: async (change) => {
      changes.push(change);
      const base = state ?? { seen: [] };
      state = {
        seen: [...new Set([...base.seen, ...(change.tours ?? [])])],
        ...((change.news ?? base.whatsNew) !== undefined && {
          whatsNew: change.news ?? base.whatsNew,
        }),
      };
    },
  };
  return { remote, changes, state: () => state };
}

let server = fakeServer();

beforeEach(() => {
  server = fakeServer();
});

function renderPage(firstRun?: string, entries: readonly WhatsNew[] = news, autoStart = false) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(meQuery.queryKey, { id: "u1" } as never);
  const rootRoute = createRootRoute({
    component: () => (
      <GuideProvider news={entries} remote={server.remote}>
        <Page firstRun={firstRun} autoStart={autoStart} />
      </GuideProvider>
    ),
  });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory() });
  return render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en">
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe("GuideProvider", () => {
  it("starts the page's tour from the Guide button", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Guide" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("The thing.");
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers a page's first-run tour once, then remembers it", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPage("test.admin");
    await user.click(await screen.findByRole("button", { name: "Take the tour" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("The thing.");
    expect(screen.queryByRole("button", { name: "Take the tour" })).toBeNull();
    expect(readGuideState("u1").seen).toEqual(["test.admin", "taken.test.admin"]);
    unmount();
    renderPage("test.admin");
    await screen.findByRole("button", { name: "Guide" });
    expect(screen.queryByRole("button", { name: "Take the tour" })).toBeNull();
  });

  it("starts a page's first-run tour by itself, once, where the page asks for it", async () => {
    const user = userEvent.setup();
    const { unmount } = renderPage("test.reader", news, true);
    // No offer to take: the tour is on screen as soon as the account's state is known.
    expect((await screen.findByRole("dialog")).textContent).toContain("The thing.");
    expect(screen.queryByRole("button", { name: "Take the tour" })).toBeNull();
    expect(readGuideState("u1").seen).toEqual(["test.reader", "taken.test.reader"]);
    // Left at any step, it does not come back by itself; the Guide button still shows it.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    unmount();
    renderPage("test.reader", news, true);
    await screen.findByRole("button", { name: "Guide" });
    await waitFor(() => expect(server.state()?.seen).toContain("test.reader"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Guide" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("The thing.");
  });

  it("does not start a tour the account saw on another device", async () => {
    server = fakeServer({ seen: ["test.reader"], whatsNew: "two" });
    renderPage("test.reader", news, true);
    await screen.findByRole("button", { name: "Guide" });
    await waitFor(() => expect(readGuideState("u1").seen).toEqual(["test.reader"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("declines a first-run offer for good; the Guide button keeps a dot until the tour", async () => {
    const user = userEvent.setup();
    const { container } = renderPage("test.viewer");
    await user.click(await screen.findByRole("button", { name: "No thanks" }));
    expect(screen.queryByRole("button", { name: "Take the tour" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readGuideState("u1").seen).toEqual(["test.viewer"]);
    const dot = () =>
      container.querySelector('[data-guide="guide-button"] [data-guide="guide-dot"]');
    expect(dot()).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Guide" }));
    await screen.findByRole("dialog");
    expect(readGuideState("u1").seen).toEqual(["test.viewer", "taken.test.viewer"]);
    await waitFor(() => expect(dot()).toBeNull());
  });

  it("shows what is new since the last visit, before any first-run offer", async () => {
    const user = userEvent.setup();
    writeGuideState("u1", { seen: [], whatsNew: "one" });
    renderPage("test.admin");
    await user.click(await screen.findByRole("button", { name: "Show me" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Second news.");
    expect(dialog.textContent).not.toContain("First news.");
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(readGuideState("u1").whatsNew).toBe("two");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Take the tour" })).toBeDefined(),
    );
  });

  it("does not offer a tour the account saw on another device", async () => {
    server = fakeServer({ seen: ["test.admin"], whatsNew: "two" });
    renderPage("test.admin");
    await screen.findByRole("button", { name: "Guide" });
    await waitFor(() => expect(readGuideState("u1").seen).toEqual(["test.admin"]));
    expect(screen.queryByRole("button", { name: "Take the tour" })).toBeNull();
  });

  it("sends the server what this device saw, and every new offer", async () => {
    const user = userEvent.setup();
    writeGuideState("u1", { seen: ["projects"], whatsNew: "two" });
    renderPage("test.viewer");
    await waitFor(() => expect(server.changes).toEqual([{ tours: ["projects"], news: "two" }]));
    await user.click(await screen.findByRole("button", { name: "No thanks" }));
    await waitFor(() => expect(server.state()?.seen).toEqual(["projects", "test.viewer"]));
  });

  it("falls back to this device's copy when the server cannot say", async () => {
    server = fakeServer(null);
    writeGuideState("u1", { seen: ["test.admin"], whatsNew: "two" });
    renderPage("test.admin");
    await screen.findByRole("button", { name: "Guide" });
    await waitFor(() => expect(readGuideState("u1").seen).toEqual(["test.admin"]));
    expect(screen.queryByRole("button", { name: "Take the tour" })).toBeNull();
    // Nothing to compare with: what this device learned goes up with the next change.
    expect(server.changes).toEqual([]);
  });

  it("shows no news to a new account", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Guide" });
    await waitFor(() => expect(readGuideState("u1").whatsNew).toBe("two"));
    expect(screen.queryByRole("button", { name: "Show me" })).toBeNull();
  });
});
