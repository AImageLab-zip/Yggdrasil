import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test } from "vitest";
import { messages } from "../i18n/index.ts";
import { projectKeysQuery } from "./data.ts";
import { EncryptionNote } from "./ProjectBadges.tsx";

afterEach(cleanup);

/** What the note shows for a project the server calls `said`, whose verified log is `log`. */
function note(said: "server" | "e2e", log: unknown, epoch = 1): string {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } },
  });
  client.setQueryData(projectKeysQuery("p1").queryKey, { log, epochs: [1] } as never);
  const { container } = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <EncryptionNote project={{ id: "p1", epoch, encryption: said }} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  return container.textContent ?? "";
}

const log = (open: boolean) => ({ alert: null, epoch: 1, open });

describe("EncryptionNote", () => {
  test("says in one sentence who can read the files", () => {
    expect(note("server", log(true))).toBe(
      "Server encryptedFiles are stored encrypted. This server holds the key, so its operator can read them.",
    );
    expect(note("e2e", log(false))).toBe(
      "E2E encryptedOnly members' devices can read the files. The operator cannot, and cannot recover them.",
    );
  });

  test("claims what the verified log says, not what the server does", () => {
    expect(note("e2e", log(true))).toMatch(/^Server encrypted/);
    expect(note("server", log(false))).toMatch(/^E2E encrypted/);
  });

  test("claims nothing before a log is verified, or while it is not trusted", () => {
    expect(note("e2e", null)).toBe("");
    expect(note("e2e", { alert: "fork" })).toBe("");
  });

  test("says what a project was created as until it has its key", () => {
    expect(note("e2e", null, 0)).toMatch(/^E2E encrypted/);
  });
});
