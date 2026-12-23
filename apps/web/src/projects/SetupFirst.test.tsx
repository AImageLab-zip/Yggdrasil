import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { projectQuery } from "./data.ts";
import { setupGated } from "./SetupFirst.tsx";

const calls = vi.hoisted(() => ({ count: 0, status: 404 }));

// Every project request fails with `calls.status`.
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  return {
    ...actual,
    api: {
      GET: async (path: string) => {
        // Not the reads that tell an invited account from any other (`standing.ts`).
        if (path === "/v1/projects/{project_id}") calls.count++;
        return { error: { title: "No" }, response: new Response(null, { status: calls.status }) };
      },
    },
  };
});

// The crypto worker does not run in jsdom: nothing was kept for the project.
vi.mock("./trust.ts", async (original) => {
  const actual = await original<typeof import("./trust.ts")>();
  return {
    ...actual,
    forgetProjectQuery: (projectId: string) => ({
      queryKey: ["forget", projectId],
      queryFn: async () => false,
    }),
  };
});

afterEach(() => {
  cleanup();
  calls.count = 0;
});

/** A gated page that, as the real ones, asks for the project itself. */
function Page() {
  const project = useQuery(projectQuery("p1"));
  return <p>{project.isError ? "page error" : "page"}</p>;
}

const Gated = setupGated(Page) as () => ReactNode;

function renderGated() {
  const root = createRootRoute();
  const route = createRoute({
    getParentRoute: () => root,
    path: "projects/$projectId/statistics",
    component: Gated,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ["/projects/p1/statistics"] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <IntlProvider locale="en" messages={messages}>
        {/* biome-ignore lint/suspicious/noExplicitAny: a test router outside the app's Register. */}
        <RouterProvider router={router as any} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe("setupGated", () => {
  test("a project the account cannot read: one request and the no-access state", async () => {
    calls.status = 404;
    renderGated();
    expect(await screen.findByRole("heading", { name: "No access to this project" })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls.count).toBe(1);
    expect(screen.queryByText("page")).toBeNull();
  });

  test("another error goes to the page, which asks once more and stops", async () => {
    calls.status = 500;
    renderGated();
    expect(await screen.findByText("page error")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls.count).toBeLessThanOrEqual(2);
  });
});
