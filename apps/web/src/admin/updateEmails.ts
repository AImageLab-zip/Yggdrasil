/**
 * Emails about updates as a superadmin writes them (spec §13): the server keeps the text it sent as
 * a test, and only a kept text goes to people. The draft lives in this tab.
 */
import { queryOptions } from "@tanstack/react-query";
import { api, type Schemas, unwrap } from "../api/client.ts";

export type UpdateEmailText = Required<Schemas["UpdateEmailText"]>;
export type UpdateEmail = Schemas["UpdateEmailOut"];

export const updateEmailsQuery = queryOptions({
  queryKey: ["admin", "update-emails"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/update-emails")),
});

export async function testUpdateEmail(body: UpdateEmailText): Promise<UpdateEmail> {
  return unwrap(await api.POST("/v1/admin/update-emails/test", { body }));
}

export async function sendUpdateEmail(id: string, recipients: number): Promise<UpdateEmail> {
  return unwrap(
    await api.POST("/v1/admin/update-emails/{email_id}/send", {
      params: { path: { email_id: id } },
      body: { recipients },
    }),
  );
}

export interface UpdateEmailDraft {
  readonly subject: string;
  readonly text: string;
  /** Written in Italian too. */
  readonly italian: boolean;
  readonly subjectIt: string;
  readonly textIt: string;
  /** The last test: the message the server keeps, the exact text it had, and when. */
  readonly test?: { readonly id: string; readonly of: string; readonly at: string } | undefined;
}

export const EMPTY_DRAFT: UpdateEmailDraft = {
  subject: "",
  text: "",
  italian: false,
  subjectIt: "",
  textIt: "",
};

/** What the server takes, or null while something is missing. */
export function messageOf(draft: UpdateEmailDraft): UpdateEmailText | null {
  const subject = draft.subject.trim();
  const text = draft.text.trim();
  const subjectIt = draft.subjectIt.trim();
  const textIt = draft.textIt.trim();
  if (!subject || !text) return null;
  if (!draft.italian) return { subject, text, subjectIt: null, textIt: null };
  return subjectIt && textIt ? { subject, text, subjectIt, textIt } : null;
}

/** The message a test of exactly this text left on the server, which may go to people. */
export function testedId(draft: UpdateEmailDraft): string | undefined {
  const message = messageOf(draft);
  return message && draft.test?.of === JSON.stringify(message) ? draft.test.id : undefined;
}

/**
 * How each version ends, in its own language whatever the Console's: the words of the email
 * (`ygg_api.instance.update_emails.TEXTS`; test_update_emails.py compares them).
 */
export const EMAIL_END = {
  en: {
    why: "You get this email because you asked to be told about updates to Yggdrasil.",
    stop: "Stop these emails",
  },
  it: {
    why: "Ricevi questa email perché hai chiesto di essere avvisato degli aggiornamenti di Yggdrasil.",
    stop: "Non ricevere più queste email",
  },
} as const;

/** A piece of a line: words, or an address that becomes a link. */
export interface Piece {
  readonly text: string;
  readonly link: boolean;
}

/** The text's paragraphs, their lines and the links in them, as the server lays the email out. */
export function paragraphs(text: string): Piece[][][] {
  return text
    .trim()
    .split(/\n[^\S\n]*(?:\n[^\S\n]*)+/)
    .map((paragraph) => paragraph.split("\n").map(pieces));
}

function pieces(line: string): Piece[] {
  const out: Piece[] = [];
  let end = 0;
  const words = (to: number) => {
    if (to > end) out.push({ text: line.slice(end, to), link: false });
  };
  for (const match of line.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    let url = match[0].replace(/[.,;:!?]+$/, "");
    if (url.endsWith(")") && !url.includes("(")) url = url.replace(/[).,;:!?]+$/, "");
    words(match.index);
    out.push({ text: url, link: true });
    end = match.index + url.length;
  }
  words(line.length);
  return out;
}

const KEY = "ygg.update-email.draft";

export function readDraft(): UpdateEmailDraft {
  try {
    const kept: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    if (typeof kept === "object" && kept !== null) return { ...EMPTY_DRAFT, ...kept };
  } catch {
    // Nothing kept, or not readable.
  }
  return EMPTY_DRAFT;
}

export function keepDraft(draft: UpdateEmailDraft): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(draft));
  } catch {
    // Storage refused: it lasts as long as the page.
  }
}
