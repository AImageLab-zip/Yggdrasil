import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { messages } from "../i18n/index.ts";

const posted: { path: string; body: unknown }[] = [];

// The dialog's one request is recorded; reads stay pending.
vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  return {
    ...actual,
    api: {
      GET: () => new Promise(() => undefined),
      POST: (path: string, init: { body: unknown }) => {
        posted.push({ path, body: init.body });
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
});

describe("New project", () => {
  it("needs the first admin's email and a storage quota, then creates the project", async () => {
    const { NewProjectButton } = await import("./RequestPage.tsx");
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages}>
          <NewProjectButton />
        </IntlProvider>
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    await user.type(screen.getByRole("textbox", { name: /Project title/ }), "Knee MRI");
    expect((screen.getByRole("textbox", { name: /Slug/ }) as HTMLInputElement).value).toBe(
      "knee-mri",
    );
    await user.click(screen.getByRole("button", { name: "Create and invite" }));
    expect(posted).toEqual([]);
    expect(dialog).toBeTruthy();

    await user.type(
      screen.getByRole("textbox", { name: /First admin's email/ }),
      "ada@example.org",
    );
    await user.type(screen.getByRole("textbox", { name: /Storage quota/ }), "20");
    await user.click(screen.getByRole("button", { name: "Create and invite" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.path).toBe("/v1/admin/projects");
    expect(posted[0]?.body).toMatchObject({
      slug: "knee-mri",
      title: "Knee MRI",
      adminEmail: "ada@example.org",
      quotas: { storageBytes: 20 * 2 ** 30, members: 50, processors: 5 },
      encryption: "server",
    });
    // Typing through a whole form is slow under a full parallel run.
  }, 30_000);
});
