import { cleanup, render, screen } from "@testing-library/react";
import { uuidv7 } from "@yggdrasil/crypto";
import type { Manifest } from "@yggdrasil/specs";
import { IntlProvider } from "react-intl";
import { afterEach, expect, it } from "vitest";
import { messages } from "../i18n/index.ts";
import { AnnotationSession, type Backend, encodeDraft, SaveError, slotKey } from "./session.ts";
import { DraftSync } from "./sync.ts";
import { summarize } from "./syncState.ts";
import { problemEntry, UnsavedDrafts, type UnsavedEntry } from "./UnsavedDrafts.tsx";

afterEach(cleanup);

const show = (entries: UnsavedEntry[]) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <UnsavedDrafts entries={entries} />
    </IntlProvider>,
  );

it("keeps an offline draft whose patient moved to others' folder, and says why", async () => {
  const [id, patient] = [uuidv7(), uuidv7()];
  const target = { kind: "patient" as const, id: patient };
  const refuse = async () => {
    throw new SaveError(
      "not-a-reader",
      "This patient is in a folder that other members read.",
      true,
    );
  };
  const deleted: string[] = [];
  const session = new AnnotationSession({
    create: refuse,
    revise: refuse,
    submit: refuse,
    remove: async () => {},
    fetchMine: async () => null,
    saveLocal: async () => {},
    deleteLocal: async (draft: string) => void deleted.push(draft),
  } as unknown as Backend);
  const text = encodeDraft({
    id,
    taskId: "note",
    target,
    base: 0,
    body: { text: "small effusion" },
    savedAt: "2026-12-28T10:00:00Z",
  });
  const sync = new DraftSync(session, {
    loadAnswers: async () => [{ annotationId: id, text }],
    loadMasks: async () => [],
    deleteAnswer: async () => {},
    deleteMask: async () => {},
    fetchMine: async () => null,
  });
  await sync.run({
    manifest: {
      manifestVersion: 1,
      tasks: [{ id: "note", name: "Note", type: "ygg.value.text@1", level: "patient" }],
    } as unknown as Manifest,
    isShape: () => false,
    selectorOf: () => undefined,
  });

  // Back online: the server refused it for good. It is kept, not retried and not dropped.
  const slot = session.get(slotKey("note", patient));
  expect(slot).toMatchObject({
    stuck: true,
    error: "not-a-reader",
    value: { text: "small effusion" },
  });
  expect(deleted).toEqual([]);
  // The sync cloud turns to a problem and lists it, with the way out.
  const state = { slots: session.getSnapshot().values(), masks: [], problems: 1 };
  expect(summarize({ ...state, online: true, running: false }).kind).toBe("problem");
  show([
    {
      key: "slot",
      taskId: "note",
      target,
      reason: { kind: "refused", code: slot?.error ?? "" },
      text: JSON.stringify(slot?.value),
      discard: () => {},
    },
  ]);
  expect(screen.getByText(/other people read this patient's folder now/)).toBeTruthy();
  expect(screen.getByText(/small effusion/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
  session.dispose();
});

it("says the same of a mask on such a patient", () => {
  const problem = {
    kind: "mask" as const,
    store: "mask" as const,
    id: uuidv7(),
    taskId: "liver",
    target: { kind: "series" as const, id: uuidv7() },
    savedAt: "2026-12-28T10:00:00Z",
  };
  show([problemEntry(problem, () => {}, undefined, true)]);
  expect(screen.getByText(/other people read this patient's folder now/)).toBeTruthy();
});
