import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { Project } from "../projects/data.ts";
import { LIST_PAGE, SEARCH_FROM } from "../projects/home.ts";
import { ProjectList } from "./Projects.tsx";

// The list renders without the server: whatever a card asks for stays pending.
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  return { ...actual, api: { GET: () => new Promise(() => undefined) } };
});

afterEach(() => {
  cleanup();
});

function projects(count: number): Project[] {
  return Array.from({ length: count }, (_, i) => ({
    anonymize: false,
    checkFirst: false,
    bannerAssetId: null,
    createdAt: "2026-01-01T00:00:00Z",
    demo: false,
    epoch: 0,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    manifestVersion: null,
    membership: null,
    notes: null,
    open: false,
    encryption: "e2e",
    serverAdmin: false,
    protocol: null,
    publicTasks: [],
    quotas: {} as Project["quotas"],
    slug: `study-${i}`,
    status: "shell",
    summary: i === 3 ? "Hepatic lesions" : "",
    title: `Study ${i}`,
    updatedAt: "2026-01-01T00:00:00Z",
  }));
}

function renderList(list: Project[]) {
  const rootRoute = createRootRoute({ component: () => <ProjectList projects={list} /> });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory() });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

/** The table's body rows: one per project shown. */
const cards = async () =>
  within(await screen.findByRole("table", { name: "Your projects" }))
    .getAllByRole("row")
    .slice(1);

describe("the projects list", () => {
  test("a few projects: no search box, no Show more", async () => {
    renderList(projects(SEARCH_FROM - 1));
    expect(await cards()).toHaveLength(SEARCH_FROM - 1);
    expect(screen.queryByRole("searchbox", { name: "Search projects" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
  });

  test("many projects: the first page, Show more, and a search over them", async () => {
    const user = userEvent.setup();
    renderList(projects(LIST_PAGE + 5));
    expect(await cards()).toHaveLength(LIST_PAGE);
    expect(screen.getByText(`Showing ${LIST_PAGE} of ${LIST_PAGE + 5}`)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show 5 more" }));
    expect(await cards()).toHaveLength(LIST_PAGE + 5);
    expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();

    const search = screen.getByRole("searchbox", { name: "Search projects" });
    await user.type(search, "hepatic");
    expect((await cards()).map((card) => within(card).getByRole("link").textContent)).toEqual([
      "Study 3",
    ]);
    expect(screen.getByRole("status").textContent).toBe(`1 project of ${LIST_PAGE + 5} matches`);
    await user.clear(search);
    await user.type(search, "nothing like it");
    expect(screen.getByText("No project matches “nothing like it”")).toBeTruthy();
  });

  test("sorting by a column, then the other way", async () => {
    const user = userEvent.setup();
    renderList(projects(3));
    const titles = async () =>
      (await cards()).map((card) => within(card).getByRole("link").textContent);
    expect(await titles()).toEqual(["Study 0", "Study 1", "Study 2"]);
    await user.click(screen.getByRole("button", { name: "Project" }));
    expect(await titles()).toEqual(["Study 0", "Study 1", "Study 2"]);
    expect(screen.getByRole("columnheader", { name: "Project" }).getAttribute("aria-sort")).toBe(
      "ascending",
    );
    await user.click(screen.getByRole("button", { name: "Project" }));
    expect(await titles()).toEqual(["Study 2", "Study 1", "Study 0"]);
    // A third click goes back to the server's order.
    await user.click(screen.getByRole("button", { name: "Project" }));
    expect(screen.getByRole("columnheader", { name: "Project" }).getAttribute("aria-sort")).toBe(
      "none",
    );
  });

  test("columns: project, status, role and required tasks; no site, no protection", async () => {
    renderList(projects(1));
    await cards();
    const headers = screen.getAllByRole("columnheader").map((header) => header.textContent);
    expect(headers).toEqual(["Project", "Status", "Role", "Required tasks", "Next step"]);
    expect(screen.queryByText("All sites")).toBeNull();
    expect(screen.queryByText("Protection")).toBeNull();
  });
});
