import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  claimFeedbackDraft,
  EMPTY_DRAFT,
  openFeedback,
  setFeedbackDraft,
  setFeedbackOpen,
  useFeedbackState,
} from "./store.ts";

describe("feedback draft", () => {
  it("keeps the text across closing, and clears it for another account", () => {
    claimFeedbackDraft("ada");
    const { result } = renderHook(() => useFeedbackState());
    act(() => {
      openFeedback();
      setFeedbackDraft({ kind: "idea", text: "Wider table", expected: "" });
      setFeedbackOpen(false);
    });
    expect(result.current.open).toBe(false);
    expect(result.current.draft.text).toBe("Wider table");
    act(() => openFeedback());
    expect(result.current.open).toBe(true);
    expect(result.current.draft.text).toBe("Wider table");
    act(() => claimFeedbackDraft("bob"));
    expect(result.current.draft).toEqual(EMPTY_DRAFT);
    expect(result.current.open).toBe(false);
  });
});
