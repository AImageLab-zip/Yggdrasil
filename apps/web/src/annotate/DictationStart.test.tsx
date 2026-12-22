import { cleanup, render } from "@testing-library/react";
import { IntlProvider } from "react-intl";
import { afterEach, expect, test } from "vitest";
import { messages } from "../i18n/index.ts";
import { DictationBar } from "./DictationPanel.tsx";
import { type Dictation, LevelMeter } from "./dictation.ts";

afterEach(cleanup);

/** The line beside the button while the session waits, its processor last seen `seen` ms ago. */
function line(seen: number): string | null | undefined {
  const dictation = {
    listening: true,
    finishing: false,
    status: { kind: "waiting" },
    processors: [
      {
        processor: {
          id: "p",
          status: "active",
          created: "2026-01-01T00:00:00Z",
          lastSeenAt: new Date(Date.now() - seen).toISOString(),
        },
      },
    ],
    processorId: "p",
    seconds: 1,
    error: null,
    level: new LevelMeter(),
  } as unknown as Dictation;
  const { container } = render(
    <IntlProvider locale="en" messages={messages}>
      <DictationBar dictation={dictation} refused={false} keepError={null} />
    </IntlProvider>,
  );
  return container.querySelector('[data-guide="dictation-status"]')?.textContent;
}

test("a dictation whose processor starts on demand says so, and that the words are kept", () => {
  expect(line(5_000)).toBe("Starting the processor… Keep speaking: the text follows.");
});

test("one not heard of for minutes is only waited for", () => {
  expect(line(3_600_000)).toBe("Waiting for the processor…");
});
