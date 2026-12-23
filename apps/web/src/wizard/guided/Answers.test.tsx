// Where focus goes when the next question appears: its first answer, but for a question about saved
// annotations, which takes it itself so that no answer looks chosen (or is, with Enter); and never
// away from a composer someone is typing in.
import { cleanup, render, screen } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, expect, it } from "vitest";
import { AnswerArea } from "./Answers.tsx";
import type { Question } from "./driver.ts";

afterEach(cleanup);

const options = [
  { id: "keep", label: { plain: "Keep it" } },
  { id: "archive", label: { plain: "Archive them" } },
];

function show(key: string, wanted: boolean) {
  const question: Question = {
    key,
    decision: "marks",
    text: { plain: "What should happen to them?" },
    options,
  };
  render(
    <IntlProvider locale="en-GB">
      <AnswerArea
        question={{ id: "q", kind: "question", question }}
        pending={false}
        onAnswer={() => {}}
        onBack={() => {}}
        privacy={null}
        readOnly={false}
        focusKey={1}
        wanted={{ current: wanted }}
      />
    </IntlProvider>,
  );
}

it("goes to the first answer of an ordinary question", () => {
  show("marks.more", true);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep it" }));
});

it("goes to the question itself, not to an answer, for saved annotations", () => {
  show("existing:task:lesions:nodule", true);
  expect(document.activeElement).toBe(
    screen.getByRole("region", { name: "What should happen to them?" }),
  );
});

it("stays where it is when the person did not act on the screen", () => {
  show("marks.more", false);
  expect(document.activeElement).toBe(document.body);
});
