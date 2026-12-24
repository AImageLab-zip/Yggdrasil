import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import { DownloadPage } from "./Download.tsx";

const TOKEN = `ygx_${"A".repeat(43)}`;
const STORED = "https://s3.example.org/part-0001.zip?X-Amz-Signature=abc";

const server = vi.hoisted(() => ({
  asked: [] as string[],
  answer: (_path: string): Response => new Response(null, { status: 500 }),
}));

vi.mock("../api/client.ts", async (original) => ({
  ...(await original<typeof import("../api/client.ts")>()),
  api: { GET: () => new Promise(() => undefined) },
  authFetch: async (request: Request) => {
    const { pathname } = new URL(request.url);
    server.asked.push(`${request.credentials} ${pathname}`);
    return server.answer(pathname);
  },
}));

const problem = (status: number, slug: string) =>
  Response.json({ type: `urn:ygg:problem:${slug}`, title: "", status }, { status });

const index = (internal: boolean) =>
  Response.json({
    export: "e1",
    project: "Hepatic lesions",
    internal,
    expires: "2027-01-01T00:00:00Z",
    size: 10,
    parts: [{ number: 1, size: 10, sha256: "00", url: `/x/${TOKEN}/1` }],
  });

function open(answer: (path: string) => Response) {
  server.answer = answer;
  window.location.hash = TOKEN;
  const root = createRootRoute();
  const page = (path: string, component: () => React.ReactNode) =>
    createRoute({ getParentRoute: () => root, path, component });
  const router = createRouter({
    routeTree: root.addChildren([
      page("/download", DownloadPage),
      page("/sign-in", () => "sign-in page"),
      page("/", () => "home page"),
    ]),
    history: createMemoryHistory({ initialEntries: ["/download"] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages}>
        <RouterProvider router={router as never} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => {
  cleanup();
  window.location.hash = "";
  server.asked.length = 0;
});

describe("an internal release's link", () => {
  test("signed out: goes to sign-in, which comes back here", async () => {
    const router = open(() => problem(401, "unauthenticated"));
    await screen.findByText("sign-in page");
    expect(router.state.location.search).toEqual({ redirect: `/download#${TOKEN}` });
  });

  test("an admin who has to set the second step up first: goes to the app", async () => {
    open(() => problem(403, "second-step-setup"));
    await screen.findByText("home page");
  });

  test.each([
    ["link-members-only", "Only members of its project can open this release."],
    [
      "link-beyond-access",
      "This release holds data you cannot see in the project. Ask a project admin.",
    ],
  ])("%s: says so and names nothing", async (slug, text) => {
    open(() => problem(403, slug));
    await screen.findByText(text);
    expect(screen.queryByText(/From the project/)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  test("a member: no lasting address, a command for curl on request", async () => {
    open((path) => (path.endsWith("/1") ? Response.json({ url: STORED }) : index(true)));
    await screen.findByText("From the project Hepatic lesions.");
    // A plain link would open without refreshing the session; the link's command has none.
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    expect(document.body.innerHTML).not.toContain("curl -L");
    await userEvent.click(screen.getByText("Download with curl"));
    await userEvent.click(screen.getByRole("button", { name: "Get the command" }));
    const command = await screen.findByRole("textbox", { name: "Download with curl" });
    expect((command as HTMLInputElement).value).toBe(
      `curl -f -C - -o export-e1-part-0001.zip '${STORED}'`,
    );
    expect(server.asked).toEqual([`same-origin /x/${TOKEN}`, `same-origin /x/${TOKEN}/1`]);
  });

  test("a member removed while the page was open: the next download says why", async () => {
    let removed = false;
    open(() => (removed ? problem(403, "link-members-only") : index(true)));
    const download = await screen.findByRole("button", { name: "Download" });
    removed = true;
    await userEvent.click(download);
    await screen.findByText("Only members of its project can open this release.");
    expect(screen.queryByText(/From the project/)).toBeNull();
  });
});

describe("a release to share", () => {
  test("downloads through its plain link, with its curl command", async () => {
    open(() => index(false));
    const link = await screen.findByRole("link", { name: "Download" });
    expect(link.getAttribute("href")).toBe(`/x/${TOKEN}/1`);
    const command = screen.getByRole("textbox", { name: "Download with curl" });
    await waitFor(() =>
      expect((command as HTMLInputElement).value).toBe(
        `curl -L -C - -o export.zip '${window.location.origin}/x/${TOKEN}'`,
      ),
    );
  });
});
