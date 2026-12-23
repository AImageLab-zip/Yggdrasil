import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AnnotationOrigin, Task } from "@yggdrasil/specs";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FORMAT_LOCALES, messages } from "../i18n/index.ts";
import italian from "../i18n/it.json";
import { registry } from "../plugins.ts";
import type { OpenedAnnotation } from "./api.ts";
import { ImportedAnswers, ImportedBy, importedAnswers } from "./Origin.tsx";

afterEach(cleanup);

const PERSON: AnnotationOrigin = {
  system: "Yggdrasil 3",
  authorKind: "person",
  author: "Federico Rizzo",
  created: "2025-11-02T09:14:07Z",
};
const report = {
  id: "report",
  name: "Report",
  type: "ygg.value.text@1",
  level: "study",
  config: {},
} as unknown as Task;
const outline = { ...report, id: "teeth", type: "ygg.geometry.polygon@1" } as Task;

let count = 0;
const imported = (
  origin: AnnotationOrigin | undefined,
  extra: Partial<OpenedAnnotation> = {},
  task = "report",
): OpenedAnnotation => {
  const body = { text: "Class I on both sides." };
  return {
    row: {
      id: `a${++count}`,
      task: `${task}@3`,
      target: { kind: "study", id: "s1" },
      dataset: "Yggdrasil 3: FR",
      status: "submitted",
      created: "2026-12-24T10:00:00Z",
      deletedAt: null,
      provenance: { actor: { kind: "user", id: "importer" } },
    },
    body,
    payload: { body, ...(origin && { origin }) },
    authorship: { verified: true, signer: "importer", current: true },
    ...extra,
  } as unknown as OpenedAnnotation;
};
const NAMES = new Map([["importer", "Lorenzo Borghi"]]);

const show = (
  items: OpenedAnnotation[],
  {
    onUse,
    task = report,
    locale = "en",
  }: { onUse?: () => void; task?: Task; locale?: "en" | "it" } = {},
) =>
  render(
    <IntlProvider
      locale={FORMAT_LOCALES[locale]}
      messages={locale === "it" ? italian : messages}
      timeZone="UTC"
    >
      <ImportedAnswers
        task={task}
        items={items}
        registry={registry}
        names={NAMES}
        {...(task === report && { onUse: { enabled: onUse !== undefined, use: onUse ?? vi.fn() } })}
      />
    </IntlProvider>,
  );
const text = (guide: string) =>
  document.querySelector(`[data-guide="${guide}"]`)?.textContent ?? "";

describe("imported answers", () => {
  it("name who made them, when and where, and beneath it who imported them", () => {
    show([imported({ ...PERSON, modified: "2025-11-05T16:20:00Z", editedBy: ["Elena Vergine"] })]);
    expect(text("imported-origin")).toBe("Federico Rizzo, 2 November 2025, from Yggdrasil 3");
    expect(text("imported-by")).toBe(
      "Edited by Elena Vergine, 5 November 2025." +
        "Imported by Lorenzo Borghi on 24 December 2026. The author did not sign it here.",
    );
    expect(screen.getByText("Class I on both sides.")).toBeTruthy();
    // Never the dataset's plain name, nor any mark of a verified author.
    expect(document.body.textContent).not.toContain("Ground truth");
    expect(document.body.textContent).not.toMatch(/verified/i);
  });

  it("say it in Italian", () => {
    show([imported(PERSON)], { locale: "it" });
    expect(text("imported-origin")).toBe("Federico Rizzo, 2 novembre 2025, da Yggdrasil 3");
    expect(text("imported-by")).toBe(
      "Importata da Lorenzo Borghi il 24 dicembre 2026. L’autore non l’ha firmata qui.",
    );
  });

  it.each<[AnnotationOrigin, string, string]>([
    [
      { ...PERSON, authorKind: "algorithm", author: "Claude" },
      "Claude (algorithm), 2 November 2025, from Yggdrasil 3",
      "Made by an algorithm, not by a person.",
    ],
    [
      { ...PERSON, authorKind: "import-script", author: "llumetti" },
      "Loaded by a script of llumetti, 2 November 2025, from Yggdrasil 3",
      "Who read the item is not known.",
    ],
    [
      { system: "BraTS-GLI", authorKind: "unknown" },
      "Author unknown, from BraTS-GLI",
      "Who read the item is not known.",
    ],
  ])("never pass an algorithm or a script for a person: %o", (origin, name, note) => {
    show([imported(origin)]);
    expect(text("imported-origin")).toBe(name);
    expect(text("imported-by")).toContain(note);
    expect(text("imported-by")).not.toContain("did not sign");
  });

  it("show the dataset's name when there is no origin", () => {
    show([imported(undefined)]);
    expect(text("imported-origin")).toBe("Ground truth: Yggdrasil 3: FR");
    expect(text("imported-by")).toBe("Imported by Lorenzo Borghi on 24 December 2026.");
  });

  it("claim no author when the importer's signature does not verify", () => {
    show([imported(PERSON, { authorship: { verified: false, reason: "invalid" } })]);
    expect(document.body.textContent).not.toContain("Federico Rizzo");
    expect(screen.getByText("Author not verified")).toBeTruthy();
  });

  it("start the reader's own answer, when the reader may write", () => {
    const onUse = vi.fn();
    const item = imported(PERSON);
    show([item], { onUse });
    fireEvent.click(within(document.body).getByRole("button", { name: "Use" }));
    expect(onUse).toHaveBeenCalledWith(item);
    cleanup();
    show([item]);
    expect(screen.queryByRole("button", { name: "Use" })).toBeNull();
  });

  it("name a drawn task's shapes once for each origin, and none without one", () => {
    const shape = (origin: AnnotationOrigin | undefined) => imported(origin, {}, "teeth");
    show(
      [
        shape(PERSON),
        shape({ ...PERSON, created: "2025-11-02T18:00:00Z" }),
        shape({ ...PERSON, author: "Elena Vergine" }),
        shape(undefined),
      ],
      { task: outline },
    );
    expect(
      [...document.querySelectorAll('[data-guide="imported-origin"]')].map((el) => el.textContent),
    ).toEqual([
      "Federico Rizzo, 2 November 2025, from Yggdrasil 3 (2 shapes)",
      "Elena Vergine, 2 November 2025, from Yggdrasil 3 (1 shape)",
    ]);
    cleanup();
    expect(show([shape(undefined)], { task: outline }).container.textContent).toBe("");
  });

  it("are a dataset's live annotations of the task on the item", () => {
    const here = imported(PERSON);
    const own = { ...imported(PERSON), row: { ...here.row, dataset: null } };
    const elsewhere = { ...here, row: { ...here.row, target: { kind: "study", id: "s2" } } };
    const items = [here, own, elsewhere, imported(PERSON, {}, "other")] as OpenedAnnotation[];
    expect(importedAnswers(items, "report", "s1")).toEqual([here]);
  });

  it("say nothing beneath a reader's own annotation, whatever its payload claims", () => {
    const own = imported(PERSON);
    const { container } = render(
      <IntlProvider locale="en-GB" messages={messages}>
        <ImportedBy item={{ ...own, row: { ...own.row, dataset: null } }} names={NAMES} />
      </IntlProvider>,
    );
    expect(container.textContent).toBe("");
  });
});
