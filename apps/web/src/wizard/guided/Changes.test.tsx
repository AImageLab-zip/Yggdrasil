// The list of what the draft changes: plain words, what happens to the saved annotations each
// change concerns, and "Take back" named by its change.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { IntlProvider, useIntl } from "react-intl";
import { afterEach, expect, it, vi } from "vitest";
import { registry } from "../../plugins.ts";
import { serialize } from "../canonical.ts";
import { draftChanges } from "../changes.ts";
import type { Decisions, Group } from "../migration.ts";
import { ChangesPanel } from "./Changes.tsx";
import { changeText } from "./changeText.ts";
import { DecisionsStrip } from "./Decisions.tsx";
import { changeStates } from "./decisions.ts";

afterEach(cleanup);

const manifest = (labels: readonly string[], readers?: number) =>
  serialize({
    manifestVersion: 1,
    modalities: [{ id: "ct", plugin: "ygg.volume@1", name: "CT" }],
    tasks: [
      {
        id: "lesions",
        name: "Lesions",
        type: "ygg.geometry.point@1",
        level: "series",
        modality: "ct",
        config: { labels: labels.map((id) => ({ id, name: id.toUpperCase() })) },
        ...(readers && { readers, split: { design: "balanced" } }),
      },
    ],
  });
const BEFORE = manifest(["nodule", "cyst"]);
const AFTER = manifest(["cyst"], 2);
const changes = draftChanges(BEFORE, AFTER);
const group: Group = {
  key: "task:lesions:nodule",
  holder: "task",
  holderId: "lesions",
  type: "ygg.geometry.point@1",
  reason: "item",
  id: "nodule",
  count: 3,
  targets: ["cyst"],
};

function panel(decisions: Decisions, onTakeBack = vi.fn(), onTakeBackAll = vi.fn()) {
  render(
    <IntlProvider locale="en-GB">
      <IntlWords decisions={decisions} onTakeBack={onTakeBack} onTakeBackAll={onTakeBackAll} />
    </IntlProvider>,
  );
  return { onTakeBack, onTakeBackAll };
}

function IntlWords(props: {
  decisions: Decisions;
  onTakeBack: () => void;
  onTakeBackAll: () => void;
}) {
  const intl = useIntl();
  return (
    <ChangesPanel
      version={1}
      changes={changes}
      describe={(change) => changeText(change, registry, intl, String)}
      groups={[group]}
      text={AFTER}
      disabled={false}
      {...props}
    />
  );
}

it("lists each change with what happens to the saved annotations it concerns", () => {
  const { onTakeBack, onTakeBackAll } = panel(new Map());
  expect(screen.getByRole("heading").textContent).toBe("2 changes from version 1");
  const [removed, readers] = screen.getAllByRole("listitem");
  expect(removed?.textContent).toContain("Removed “NODULE” from “Lesions”");
  expect(removed?.textContent).toContain("3 saved annotations: to decide");
  expect(readers?.textContent).toContain("Reading of “Lesions”: 2 readers per item, independently");
  expect(readers?.textContent).not.toContain("saved annotation");
  fireEvent.click(
    screen.getByRole("button", { name: "Take back: Removed “NODULE” from “Lesions”" }),
  );
  expect(onTakeBack).toHaveBeenCalledWith(changes[0]);
  fireEvent.click(screen.getByRole("button", { name: "Take back all" }));
  expect(onTakeBackAll).toHaveBeenCalledOnce();
});

it("says what was decided", () => {
  panel(new Map([[group.key, "cyst"]]));
  expect(screen.getByText("3 saved annotations: changed to “CYST”")).toBeTruthy();
  cleanup();
  panel(new Map([[group.key, null]]));
  expect(screen.getByText("3 saved annotations: archived")).toBeTruthy();
});

it("marks in the strip what the draft changes, and shows what stays as it is", () => {
  const states = changeStates({ entries: [], problems: [], changes, undecided: false });
  render(
    <IntlProvider locale="en-GB">
      <DecisionsStrip
        states={states}
        facts={{ images: "CT", marks: "1 task" }}
        current={undefined}
        onSelect={() => {}}
        readOnly={false}
      />
    </IntlProvider>,
  );
  expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
    "Images: CT",
    "What to mark: 1 task, 1 change",
    "Who reads, 1 change",
    "Models",
    "Privacy",
  ]);
  cleanup();
  // What needs an answer is said beside the count, not instead of it.
  const waiting = changeStates({ entries: [], problems: [], changes, undecided: true });
  render(
    <IntlProvider locale="en-GB">
      <DecisionsStrip states={waiting} current={undefined} onSelect={() => {}} readOnly={false} />
    </IntlProvider>,
  );
  expect(
    screen.getByRole("button", { name: "What to mark, 1 change, needs attention" }),
  ).toBeTruthy();
});
