import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";

const posted: { path: string; body: unknown }[] = [];
const navigated: unknown[] = [];
let superadmin = false;
let serverEncryption = true;
let creation: { allowed: boolean; created: number; limit: number | null } | null = null;
let refusal: { status: number; type: string } | null = null;

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => (to: unknown) => {
    navigated.push(to);
    return Promise.resolve();
  },
}));

vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  return {
    ...actual,
    api: {
      GET: (path: string) =>
        Promise.resolve({
          data:
            path === "/v1/me"
              ? {
                  id: "u1",
                  email: "ada@example.org",
                  isSuperadmin: superadmin,
                  projectCreation: creation,
                }
              : path === "/v1/admin/me"
                ? { serverEncryption }
                : { operatorEmail: null },
          response: new Response(null, { status: 200 }),
        }),
      POST: (path: string, init: { body: unknown }) => {
        posted.push({ path, body: init.body });
        if (refusal) {
          const body = { type: `urn:ygg:problem:${refusal.type}`, title: "x", status: 409 };
          return Promise.resolve({
            error: body,
            response: new Response(JSON.stringify(body), { status: refusal.status }),
          });
        }
        return Promise.resolve({
          data: { id: "p1" },
          response: new Response(null, { status: 201 }),
        });
      },
    },
  };
});

afterEach(() => {
  cleanup();
  posted.length = 0;
  navigated.length = 0;
  refusal = null;
  superadmin = false;
  serverEncryption = true;
});

async function show() {
  const { NewProjectAction } = await import("./NewProject.tsx");
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <NewProjectAction />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe("New project (an account allowed to create)", () => {
  it("creates a project from a title and opens its setup", async () => {
    creation = { allowed: true, created: 1, limit: 3 };
    await show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "New project" }));
    await screen.findByRole("dialog", { name: "New project" });
    expect(screen.getByText("1 of 3 projects used")).toBeTruthy();
    // Their project is server-encrypted: nothing asks, nothing says there was a choice.
    expect(screen.queryByRole("radio")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(posted).toEqual([]);
    await user.type(screen.getByRole("textbox", { name: /Title/ }), " Knee MRI ");
    await user.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(navigated).toHaveLength(1));
    const body = { title: "Knee MRI", summary: "", encryption: "server" };
    expect(posted).toEqual([{ path: "/v1/projects", body }]);
    expect(navigated[0]).toEqual({ to: "/projects/$projectId/setup", params: { projectId: "p1" } });
    // The first test also loads the dialog's modules: slow under a full parallel run.
  }, 30_000);

  it("lets a superadmin choose the encryption, server encryption chosen at first", async () => {
    creation = { allowed: true, created: 0, limit: null };
    superadmin = true;
    await show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "New project" }));
    await user.type(screen.getByRole("textbox", { name: /Title/ }), "Knee MRI");
    const server = screen.getByRole<HTMLInputElement>("radio", { name: /^Server encryption/ });
    expect(server.checked).toBe(true);
    await user.click(screen.getByRole("radio", { name: /^End-to-end encryption/ }));
    await user.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.body).toMatchObject({ encryption: "e2e" });
  });

  it("says why server encryption cannot be chosen on a server without a key for it", async () => {
    creation = { allowed: true, created: 0, limit: null };
    superadmin = true;
    serverEncryption = false;
    await show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "New project" }));
    const server = await screen.findByRole<HTMLInputElement>("radio", { name: /Not available/ });
    expect(server.disabled).toBe(true);
    const e2e = screen.getByRole<HTMLInputElement>("radio", { name: /^End-to-end encryption/ });
    expect(e2e.checked).toBe(true);
  });

  it("says why when the server refuses", async () => {
    creation = { allowed: true, created: 2, limit: 3 };
    refusal = { status: 409, type: "project-limit-reached" };
    await show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "New project" }));
    await user.type(screen.getByRole("textbox", { name: /Title/ }), "Knee MRI");
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Project limit reached. Ask a superadmin for more.",
    );
    expect(navigated).toEqual([]);
  });

  it("replaces the action with a line at the limit", async () => {
    creation = { allowed: true, created: 3, limit: 3 };
    await show();
    expect(
      await screen.findByText(
        "Limit reached: 3 of 3 projects created. For more, ask a superadmin of this installation.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New project" })).toBeNull();
  });

  it("shows nothing to an account without the right", async () => {
    creation = { allowed: false, created: 0, limit: 3 };
    await show();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("button")).toBeNull();
    expect(document.body.textContent).toBe("");
  });
});
