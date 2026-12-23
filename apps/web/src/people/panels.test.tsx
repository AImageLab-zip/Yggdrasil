import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, test, vi } from "vitest";
import { messages } from "../i18n/index.ts";
import type { Project, ProjectKeys } from "../projects/data.ts";
import type { Member } from "../projects/members.ts";
import { ActivationNotice, PeopleBoard } from "./panels.tsx";

const admitted: unknown[] = [];

vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => ({
    reviewKey: async () => ({ kind: "confirm", reason: "known-person", safetyCode: "12345" }),
    admitMember: async (...args: unknown[]) => void admitted.push(args),
  }),
}));

const member = (
  userId: string,
  state: Member["state"],
  role = "annotator",
  back = false,
  heldBackSince: string | null = null,
) =>
  ({
    heldBackSince,
    needsConfirmation: back,
    userId,
    email: `${userId}@example.org`,
    role,
    state,
    flags: { canUpload: false, canRunProcessors: false },
    siteId: null,
    invitationId: `i-${userId}`,
    createdAt: "2026-12-23T10:00:00Z",
    keys: { x25519: "AA==", ed25519: "AA==", fingerprint: userId },
  }) as unknown as Member;

const project = (open: boolean) =>
  ({
    id: "p1",
    title: "Knees",
    encryption: open ? "server" : "e2e",
    status: "keyed",
    epoch: 1,
  }) as unknown as Project;

const keysOf = (open: boolean) =>
  ({
    log: { alert: null, open, epoch: 1, members: ["ada", "bruno"] },
    epochs: [1],
  }) as unknown as ProjectKeys;

/** The People page's board, with what the server says (`said`) and what the log does (`log`). */
async function board(said: boolean, log: boolean, back = false, held: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["me"], { id: "ada" });
  client.setQueryData(["keyed", "p1", "keys"], keysOf(log));
  const members = [
    member("ada", "active", "admin"),
    held
      ? member("bruno", "active", "admin", false, held)
      : member("bruno", "awaiting_key", back ? "admin" : "annotator", back),
  ];
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages}>
        <PeopleBoard project={project(said)} members={members} keys={keysOf(log)} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("bruno@example.org");
  // Whatever the review of a waiting person's keys leads to is on the page.
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const WAITING = /numbers|confirm it|call them|an admin has the app/i;

afterEach(cleanup);

describe("PeopleBoard", () => {
  test("shows numbers to compare in an end-to-end encrypted project", async () => {
    await board(false, false);
    expect(document.body.textContent).toMatch(/Confirm it's really bruno/);
    expect(document.body.textContent).toMatch(/while an admin has the app open/);
    await userEvent.click(screen.getByRole("button", { name: "Actions for bruno@example.org" }));
    expect(screen.getByRole("menuitem", { name: "Numbers to compare" })).toBeTruthy();
  });

  test("has nobody wait for anybody in a server-encrypted one", async () => {
    await board(true, true);
    expect(document.body.textContent).not.toMatch(WAITING);
    await userEvent.click(screen.getByRole("button", { name: "Actions for bruno@example.org" }));
    expect(screen.queryByRole("menuitem", { name: "Numbers to compare" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Remove" })).toBeTruthy();
  });

  test("asks who an admin of a server-encrypted one is before they are back, without numbers", async () => {
    await board(true, true, true);
    expect(document.body.textContent).toMatch(/Let bruno@example.org back in\?/);
    expect(document.body.textContent).not.toMatch(WAITING);
    await userEvent.click(screen.getAllByRole("button", { name: "Let back in" })[0] as HTMLElement);
    expect(admitted).toEqual([]);
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toMatch(/ask them first, by phone or in person/);
    expect(dialog.textContent).not.toMatch(/number|key|digit/i);
  });

  test.each([true, false])(
    "asks who an admin is whose second step nobody vouches for (server: %s)",
    async (server) => {
      await board(server, server, false, "2026-12-23T10:00:00Z");
      expect(document.body.textContent).toMatch(/Is it really bruno@example.org\?/);
      await userEvent.click(screen.getAllByRole("button", { name: "Confirm" })[0] as HTMLElement);
      const dialog = screen.getByRole("dialog");
      expect(dialog.textContent).toMatch(/ask them first, by phone or in person/);
      expect(dialog.textContent).not.toMatch(/number|digit/i);
    },
  );

  test("still compares numbers in an end-to-end encrypted log whose server only asks for a word", async () => {
    await board(true, false, true);
    expect(document.body.textContent).toMatch(/Confirm it's really bruno/);
    expect(screen.queryByRole("button", { name: "Let back in" })).toBeNull();
  });

  test("keeps every step of an end-to-end encrypted log the server calls its own", async () => {
    await board(true, false);
    expect(document.body.textContent).toMatch(/Confirm it's really bruno/);
  });
});

test("only an end-to-end encrypted project asks for a second admin", () => {
  const notice = (open: boolean) => {
    const client = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages}>
          <ActivationNotice project={project(open)} members={[member("ada", "active", "admin")]} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    return container.textContent;
  };
  expect(notice(false)).toMatch(/two admins/);
  expect(notice(true)).toBe("");
});
