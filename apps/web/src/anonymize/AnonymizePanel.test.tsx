import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { show, shownFiles } from "@yggdrasil/cornerstone/shown";
import { ShellContext, type ShellContextValue, ShortcutRegistry } from "@yggdrasil/viewer-shell";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../i18n/en.json";
import { AnonymizePanel } from "./AnonymizePanel.tsx";
import { filesDigest, type PictureRow } from "./data.ts";
import type { Anonymize } from "./useAnonymize.ts";

afterEach(cleanup);

const PICTURE = { seriesId: "s", patientId: "p", folderId: null, covers: 0, checked: null };

function open(over: Partial<Anonymize>, props: { onNext?: () => void } = {}) {
  const onDone = vi.fn(async () => {});
  const anonymize = {
    armed: false,
    arm: () => {},
    covers: [],
    suggestions: [],
    selected: null,
    unsupported: null,
    kind: null,
    unreadable: false,
    unread: [],
    removeUnread: vi.fn(async () => {}),
    shown: ["file"],
    ...over,
  } as unknown as Anonymize;
  render(
    <IntlProvider locale="en" messages={messages}>
      <ShellContext.Provider value={{ shortcuts: new ShortcutRegistry() } as ShellContextValue}>
        <AnonymizePanel
          anonymize={anonymize}
          picture={PICTURE as unknown as PictureRow}
          open
          scope={null}
          nameOf={() => undefined}
          processorName={(id) => id}
          onDone={onDone}
          onUncheck={async () => {}}
          onPatient={{}}
          {...props}
        />
      </ShellContext.Provider>
    </IntlProvider>,
  );
  return { onDone, anonymize };
}

describe("the Anonymize panel", () => {
  it("lets nobody check a picture that is not on screen", async () => {
    open({ shown: undefined });
    expect(screen.getByRole("button", { name: "Nothing else to hide" })).toHaveProperty(
      "disabled",
      true,
    );
    cleanup();
    const { onDone } = open({});
    await userEvent.click(screen.getByRole("button", { name: "Nothing else to hide" }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("offers to remove a box nobody can read, to those who may", async () => {
    const { anonymize } = open({
      unreadable: true,
      shown: undefined,
      unread: [
        { id: "mine", removable: true },
        { id: "theirs", removable: false },
      ],
    });
    expect(screen.getAllByText("Damaged box")).toHaveLength(2);
    expect(screen.getByText(/the picture is not shown/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(anonymize.removeUnread).toHaveBeenCalledWith("mine");
    expect(screen.getByRole("button", { name: "Nothing else to hide" })).toHaveProperty(
      "disabled",
      true,
    );
  });
});

describe("on what Anonymize does not support", () => {
  it("says one line, names the kind, and goes on to the next picture", async () => {
    const onNext = vi.fn();
    open({ unsupported: "video", shown: undefined }, { onNext });
    expect(screen.getByRole("status").textContent).toBe("Anonymize does not support videos.");
    expect(screen.queryByRole("button", { name: /Cover with a box/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Nothing else to hide" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Next picture to check" }));
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});

describe("what was on screen", () => {
  it("is known while a viewer shows it, and no longer", () => {
    expect(shownFiles("s")).toBeUndefined();
    const close = show("s", [{ id: "a" }, { id: "b" }]);
    expect(shownFiles("s")).toEqual(["a", "b"]);
    expect(shownFiles("other")).toBeUndefined();
    close();
    expect(shownFiles("s")).toBeUndefined();
  });

  it("is stated by the digest the server computes, whatever the order", async () => {
    const [a, b] = ["0190a000-0000-7000-8000-000000000001", "0190a000-0000-7000-8000-000000000002"];
    const bytes = Buffer.from([a, b].join("").replaceAll("-", ""), "hex");
    const expected = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    expect(await filesDigest([b ?? "", a ?? ""])).toBe(expected);
  });
});
