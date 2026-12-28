import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../i18n/en.json";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import type { ExportWorker } from "./api.ts";
import { exportWorkersQuery, ownWorkerQuery } from "./api.ts";
import { Disclosure, NewExport } from "./NewExport.tsx";

vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => ({ loadDraft: async () => null, saveDraft: async () => undefined }),
}));

afterEach(cleanup);

const PROJECT = { id: "p", encryption: "server", protocol: null } as unknown as Project;

/** The New release form of a project whose verified log is `open` or not, its queries answered. */
function show(open: boolean, running: boolean) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const log = { alert: null, epoch: 1, open };
  client.setQueryData(projectKeysQuery("p").queryKey, { log, epochs: [] } as never);
  client.setQueryData(exportWorkersQuery("p").queryKey, []);
  client.setQueryData(ownWorkerQuery("p").queryKey, running);
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <NewExport project={PROJECT} manifest={undefined} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe("New release without a usable exporter", () => {
  it("says in one sentence that releases are not available in a server-encrypted project", async () => {
    show(true, false);
    await waitFor(() => screen.getByText(/^Releases are not available right now/));
    expect(document.body.textContent).not.toMatch(/worker/i);
  });

  it("asks for an export worker in an end-to-end encrypted one, whatever the server calls it", async () => {
    show(false, false);
    await waitFor(() => screen.getByText("Register an export worker first."));
  });
});

describe("Disclosure", () => {
  const worker = {
    deployment: "bundled",
    descriptorDocument: { name: "Export" },
  } as unknown as ExportWorker;
  const text = (encryption: "server" | "e2e") => {
    render(
      <IntlProvider locale="en" messages={messages}>
        <Disclosure
          worker={worker}
          check={undefined}
          destination="host"
          days={7}
          encryption={encryption}
        />
      </IntlProvider>,
    );
    const shown = document.body.textContent;
    cleanup();
    return shown;
  };

  it("says who decrypts only where that is a choice, and always who can read the archive", () => {
    expect(text("e2e")).toContain("The server's worker decrypts it");
    expect(text("server")).not.toMatch(/worker/i);
    for (const kind of ["server", "e2e"] as const) {
      expect(text(kind)).toContain("the operator can read it");
    }
  });
});
