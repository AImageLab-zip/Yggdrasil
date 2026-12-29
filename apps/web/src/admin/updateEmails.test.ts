import { describe, expect, it } from "vitest";
import { EMPTY_DRAFT, messageOf, paragraphs, testedId } from "./updateEmails.ts";

const english = { ...EMPTY_DRAFT, subject: " News ", text: "Hello\n" };

describe("messageOf", () => {
  it("needs the English version, and all of the Italian one when it is written", () => {
    expect(messageOf(EMPTY_DRAFT)).toBeNull();
    expect(messageOf({ ...english, text: " " })).toBeNull();
    expect(messageOf(english)).toEqual({
      subject: "News",
      text: "Hello",
      subjectIt: null,
      textIt: null,
    });
    expect(messageOf({ ...english, italian: true, subjectIt: "Novità" })).toBeNull();
    expect(
      messageOf({ ...english, italian: true, subjectIt: "Novità", textIt: "Ciao" }),
    ).toMatchObject({ subjectIt: "Novità", textIt: "Ciao" });
    // Written, then left out.
    expect(messageOf({ ...english, subjectIt: "Novità", textIt: "Ciao" })?.textIt).toBeNull();
  });
});

describe("testedId", () => {
  const test = { id: "m1", of: JSON.stringify(messageOf(english)), at: "2026-12-29T10:00:00Z" };
  it("holds for the text that was tested and no other", () => {
    expect(testedId(english)).toBeUndefined();
    expect(testedId({ ...english, test })).toBe("m1");
    expect(testedId({ ...english, text: "Hello!", test })).toBeUndefined();
    expect(
      testedId({ ...english, italian: true, subjectIt: "Novità", textIt: "Ciao", test }),
    ).toBeUndefined();
  });
});

describe("paragraphs", () => {
  it("lays the text out as the server does", () => {
    const [first, second, ...rest] = paragraphs(
      "<b>Hi</b>\nsee https://a.example/x?y=1 (or https://b.example/).\n \n\nBye",
    );
    expect(rest).toEqual([]);
    expect(first).toEqual([
      [{ text: "<b>Hi</b>", link: false }],
      [
        { text: "see ", link: false },
        { text: "https://a.example/x?y=1", link: true },
        { text: " (or ", link: false },
        { text: "https://b.example/", link: true },
        { text: ").", link: false },
      ],
    ]);
    expect(second).toEqual([[{ text: "Bye", link: false }]]);
  });
});
