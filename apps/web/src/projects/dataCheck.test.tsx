import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExportRow } from "../export/api.ts";
import { ExportsList } from "../export/ExportsList.tsx";
import { messages } from "../i18n/index.ts";
import type { Project } from "./data.ts";
import { DemoChoice } from "./demo.tsx";

const server = vi.hoisted(() => ({
  put: [] as { path: string; body: unknown }[],
  lists: {} as Record<string, unknown>,
}));

vi.mock("../api/client.ts", async (original) => {
  const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
  return {
    ...(await original<typeof import("../api/client.ts")>()),
    api: {
      GET: async (path: string) => ok(server.lists[path] ?? []),
      PUT: async (path: string, { body }: { body: { demo: boolean } }) => {
        server.put.push({ path, body });
        return ok({ ...PROJECT, demo: body.demo });
      },
    },
  };
});

const PROJECT = {
  id: "p1",
  open: true,
  demo: false,
  publicTasks: [],
  membership: { permissions: ["members.manage", "data.export"] },
} as unknown as Project;

function show(children: ReactNode) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        {children}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  Object.assign(server, { put: [], lists: {} });
});

describe("making a project a public demo", () => {
  test("waits for the statement, and sends the version of its text", async () => {
    show(<DemoChoice project={PROJECT} />);
    await userEvent.click(screen.getByRole("checkbox", { name: /^Demo/ }));
    const button = screen.getByRole("button", { name: "Show to visitors" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(server.put).toEqual([]);
    await userEvent.click(screen.getByRole("checkbox", { name: /^I have checked what visitors/ }));
    await userEvent.click(button);
    await waitFor(() => expect(server.put).toHaveLength(1));
    expect(server.put[0]?.body).toEqual({ demo: true, dataCheck: 1 });
  });

  test("ends as it is unticked, with nothing to state", async () => {
    show(<DemoChoice project={{ ...PROJECT, demo: true }} />);
    await userEvent.click(screen.getByRole("checkbox", { name: /^Demo/ }));
    await waitFor(() => expect(server.put).toHaveLength(1));
    expect(server.put[0]?.body).toEqual({ demo: false });
  });
});

test("a release says who checked its data, or that nobody did; one from before says nothing", async () => {
  const row = (id: string, purpose: string | null, dataCheck: number | null) =>
    ({
      id,
      worker: "w1",
      status: "failed",
      destination: "worker",
      createdBy: "ada",
      created: "2026-12-24T10:00:00Z",
      updated: "2026-12-24T10:00:00Z",
      progress: { objects: 0, bytes: 0 },
      totals: { objects: 1, bytes: 1 },
      parts: [],
      title: null,
      snapshot: null,
      link: null,
      purpose,
      dataCheck,
    }) as unknown as ExportRow;
  server.lists = {
    "/v1/projects/{project_id}/exports": {
      items: [row("new", "sharing", 1), row("own", "internal", null), row("old", null, null)],
      next: null,
    },
    "/v1/projects/{project_id}/members": [
      { userId: "ada", email: "ada@example.org", givenName: "Ada", familyName: "Neri" },
    ],
  };
  show(<ExportsList project={PROJECT} />);
  const checked = await screen.findAllByText(/^Checked by/);
  expect(checked).toHaveLength(1);
  await waitFor(() => expect(checked[0]?.textContent).toMatch(/^Checked by Ada Neri, /));
  expect(checked[0]?.closest("[data-export]")?.getAttribute("data-export")).toBe("new");
  const marks = screen.getAllByText("Internal, not checked: may contain personal data");
  expect(marks.map((mark) => mark.closest("[data-export]")?.getAttribute("data-export"))).toEqual([
    "own",
  ]);
});
