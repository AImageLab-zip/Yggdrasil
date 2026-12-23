import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { projectQuery } from "./data.ts";
import { ProjectUnavailable, projectUnavailable } from "./ProjectState.tsx";
import { standingQuery } from "./standing.ts";

const server = vi.hoisted(() => ({
  invitations: [] as unknown[] | null,
  /** What each read of the project gives in turn, the last one from then on; null: a 404. */
  projects: [null] as unknown[],
  forgotten: 0,
}));

vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const answer = (data: unknown, status: number) =>
    data === null
      ? { error: { title: "No" }, response: new Response(null, { status }) }
      : { data, response: new Response(null, { status: 200 }) };
  return {
    ...actual,
    api: {
      GET: async (path: string) => {
        if (path === "/v1/me/invitations") return answer(server.invitations, 500);
        if (path === "/v1/projects/{project_id}") {
          const [next] =
            server.projects.length > 1 ? server.projects.splice(0, 1) : server.projects;
          return answer(next, 404);
        }
        if (path === "/v1/me") return answer({ id: "u1", email: "me@example.org" }, 401);
        return answer([], 404);
      },
    },
  };
});

vi.mock("./trust.ts", async (original) => ({
  ...(await original<typeof import("./trust.ts")>()),
  forgetProjectQuery: (projectId: string) => ({
    queryKey: ["forget", projectId],
    queryFn: async () => {
      server.forgotten++;
      return true;
    },
  }),
}));

const invitation = (projectId: string, title: string, open = false) => ({
  projectId,
  slug: title.toLowerCase(),
  title,
  role: "annotator",
  state: "awaiting_key",
  open,
  updatedAt: "2026-12-23T10:00:00Z",
  admins: [{ email: "ada@example.org", keys: { userId: "u2", fingerprint: "f" } }],
});

function Page() {
  const project = useQuery(projectQuery("p1"));
  if (projectUnavailable(project.error)) {
    return <ProjectUnavailable projectId="p1" error={project.error} />;
  }
  return <p>{project.data ? `open: ${project.data.title}` : "loading"}</p>;
}

function show(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createRouter({
    routeTree: createRootRoute({ component: Page }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        {/* biome-ignore lint/suspicious/noExplicitAny: a test router outside the app's Register. */}
        <RouterProvider router={router as any} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  Object.assign(server, { invitations: [], projects: [null], forgotten: 0 });
});
afterEach(cleanup);

describe("a project that answers 404", () => {
  test("to someone invited says what the invitation waits for, then opens by itself", async () => {
    server.invitations = [invitation("p1", "Knees")];
    const client = show();
    await screen.findByRole("heading", { name: "Waiting for access to Knees" });
    expect(document.body.textContent).toContain("Admins who can let you in: ada@example.org");
    expect(document.body.textContent).not.toContain("No access");
    expect(server.forgotten).toBe(0);
    const { refetchInterval } = standingQuery("p1");
    const query = client.getQueryCache().find({ queryKey: standingQuery("p1").queryKey });
    // biome-ignore lint/suspicious/noExplicitAny: the cache's query, untyped.
    expect((refetchInterval as any)(query)).toBe(15_000);

    // An admin's app let them in.
    server.invitations = [];
    server.projects = [{ id: "p1", title: "Knees" }];
    await client.refetchQueries({ queryKey: standingQuery("p1").queryKey });
    await screen.findByText("open: Knees");
    expect(server.forgotten).toBe(0);
  });

  test("in a project whose key the server holds: nothing about keys, codes or admins", async () => {
    server.invitations = [invitation("p1", "Knees", true)];
    show();
    await screen.findByRole("heading", { name: "Waiting for access to Knees" });
    expect(document.body.textContent).toContain("Your access is being set up");
    expect(document.body.textContent).not.toMatch(/admin|key|numbers/i);
  });

  test("to someone let in since then opens", async () => {
    // The server admits an open project's invitee as they list their invitations.
    server.projects = [null, { id: "p1", title: "Knees" }];
    show();
    await screen.findByText("open: Knees");
    expect(server.forgotten).toBe(0);
  });

  test("to anyone else says no more than before, and with which account they are here", async () => {
    server.invitations = [invitation("p2", "Hips")];
    show();
    await screen.findByRole("heading", { name: "No access to this project" });
    expect(document.body.textContent).toContain("It does not exist, or you are not in it.");
    expect(document.body.textContent).not.toContain("Hips");
    await screen.findByText(/You are signed in as me@example.org/);
    await screen.findByText("This browser has deleted what it kept for this project.");
  });

  test("forgets nothing while the invitations cannot be read", async () => {
    server.invitations = null;
    show();
    await screen.findByRole("heading", { name: "No access to this project" });
    expect(server.forgotten).toBe(0);
  });
});
