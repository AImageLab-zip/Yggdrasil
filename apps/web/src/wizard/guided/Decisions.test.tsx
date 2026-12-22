import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { DecisionMark } from "./Decisions.tsx";

afterEach(() => {
  cleanup();
});

test("a decided cell carries a check: its state is not told by colour alone", () => {
  const decided = render(<DecisionMark state="decided" />).container;
  const proposed = render(<DecisionMark state="proposed" />).container;
  expect(decided.querySelector("svg")).not.toBeNull();
  expect(proposed.querySelector("svg")).toBeNull();
});
