import { describe, expect, it } from "vitest";
import type { AdminUser } from "./data.ts";
import {
  EMPTY_DRAFT,
  EVERYBODY,
  KINDS,
  kindsOf,
  matches,
  messageOf,
  paragraphs,
  sameText,
  type UpdateEmail,
} from "./updateEmails.ts";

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

function account(fields: Partial<AdminUser>): AdminUser {
  return {
    email: "ada@example.org",
    tier: "standard",
    isSuperadmin: false,
    projects: [],
    updates: "none",
    profile: null,
    ...fields,
  } as AdminUser;
}

const project = (id: string, role: string) => ({ id, title: id, role });

describe("matches", () => {
  const ada = account({
    isSuperadmin: true,
    projects: [project("knee", "admin"), project("brain", "viewer")],
    updates: "asked",
    profile: { givenName: "Ada", familyName: "Verdi", affiliation: null, institution: "I" },
  });

  it("finds an account under each thing it is", () => {
    expect(kindsOf(ada)).toEqual(["superadmin", "admin", "viewer"]);
    expect(kindsOf(account({ tier: "demo" }))).toEqual(["demo"]);
    expect(KINDS.filter((kind) => matches(ada, { ...EVERYBODY, kind }))).toEqual(kindsOf(ada));
  });

  it("takes a name or an email, a project and what they said, all at once", () => {
    expect(matches(ada, { ...EVERYBODY, text: " a verd" })).toBe(true);
    expect(matches(ada, { ...EVERYBODY, text: "EXAMPLE.org" })).toBe(true);
    expect(matches(ada, { ...EVERYBODY, text: "bob" })).toBe(false);
    expect(matches(ada, { ...EVERYBODY, project: "brain", updates: "asked" })).toBe(true);
    expect(matches(ada, { ...EVERYBODY, project: "brain", updates: "stopped" })).toBe(false);
    expect(matches(ada, { ...EVERYBODY, project: "spine" })).toBe(false);
  });
});

describe("sameText", () => {
  it("compares the English version as the server keeps it", () => {
    const sent = [{ subject: "News", text: "Hello\nyou" }] as UpdateEmail[];
    const written = { subject: "News", text: "Hello  \nyou", subjectIt: "x", textIt: "y" };
    expect(sameText(sent, written)).toEqual(sent);
    expect(sameText(sent, { ...written, text: "Hello" })).toEqual([]);
    expect(sameText(sent, null)).toEqual([]);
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
