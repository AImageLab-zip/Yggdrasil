/**
 * Emails about updates as a superadmin writes them (spec §13), and the accounts they pick for each.
 * The server decides again who can get one. The draft and the picks live in this tab.
 */
import { queryOptions } from "@tanstack/react-query";
import { api, type Schemas, unwrap } from "../api/client.ts";
import type { AdminUser } from "./data.ts";

export type UpdateEmailText = Required<Schemas["UpdateEmailText"]>;
export type UpdateEmail = Schemas["UpdateEmailOut"];
export type UpdateEmailPerson = Schemas["UpdateEmailPerson"];

export const updateEmailsQuery = queryOptions({
  queryKey: ["admin", "update-emails"],
  queryFn: async () => unwrap(await api.GET("/v1/admin/update-emails")),
});

/** Who an email was for, and whether theirs went out. */
export function updateEmailPeopleQuery(id: string) {
  return queryOptions({
    queryKey: [...updateEmailsQuery.queryKey, id],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/update-emails/{email_id}/people", {
          params: { path: { email_id: id } },
        }),
      ),
  });
}

const ACCOUNTS_PAGE = 500;

/** Every active account, by name: picking and filtering among hundreds asks the server once. */
export const activeAccountsQuery = queryOptions({
  queryKey: ["admin", "users", "active"],
  queryFn: async () => {
    const all: AdminUser[] = [];
    for (;;) {
      const after = all.at(-1)?.id;
      const page = unwrap(
        await api.GET("/v1/admin/users", {
          params: {
            query: { limit: ACCOUNTS_PAGE, status: "active", ...(after && { after }) },
          },
        }),
      );
      all.push(...page);
      if (page.length < ACCOUNTS_PAGE) break;
    }
    const key = (user: AdminUser) => `${nameOf(user)} ${user.email}`.trim();
    return all.sort((a, b) => key(a).localeCompare(key(b)));
  },
});

export async function testUpdateEmail(body: UpdateEmailText): Promise<void> {
  unwrap(await api.POST("/v1/admin/update-emails/test", { body }));
}

export async function sendUpdateEmail(
  text: UpdateEmailText,
  userIds: string[],
): Promise<Schemas["UpdateEmailSent"]> {
  return unwrap(await api.POST("/v1/admin/update-emails/send", { body: { ...text, userIds } }));
}

// --- Who can be picked ---------------------------------------------------------------------------

export function nameOf({ profile }: Pick<AdminUser, "profile">): string {
  return profile ? `${profile.givenName} ${profile.familyName}` : "";
}

export const KINDS = ["superadmin", "admin", "annotator", "viewer", "demo"] as const;
export type Kind = (typeof KINDS)[number];

/** Everything an account is: several at once, or nothing yet. */
export function kindsOf(user: Pick<AdminUser, "isSuperadmin" | "projects" | "tier">): Kind[] {
  return KINDS.filter((kind) => {
    if (kind === "superadmin") return user.isSuperadmin;
    if (kind === "demo") return user.tier === "demo";
    return user.projects.some((project) => project.role === kind);
  });
}

export interface PeopleFilter {
  readonly text: string;
  readonly kind: Kind | "all";
  /** A project's ID, or `all`. */
  readonly project: string;
  readonly updates: AdminUser["updates"] | "all";
}

export const EVERYBODY: PeopleFilter = { text: "", kind: "all", project: "all", updates: "all" };

export function matches(user: AdminUser, filter: PeopleFilter): boolean {
  const text = filter.text.trim().toLowerCase();
  return (
    (!text || `${nameOf(user)}\n${user.email}`.toLowerCase().includes(text)) &&
    (filter.kind === "all" || kindsOf(user).includes(filter.kind)) &&
    (filter.project === "all" || user.projects.some(({ id }) => id === filter.project)) &&
    (filter.updates === "all" || user.updates === filter.updates)
  );
}

/** The emails sent with this English text: the server sends it to nobody twice. */
export function sameText(sent: readonly UpdateEmail[], message: UpdateEmailText | null) {
  if (!message) return [];
  const plain = (text: string) => text.replace(/[^\S\n]+$/gm, "").replaceAll("\t", " ");
  return sent.filter(
    (email) => email.subject === message.subject && email.text === plain(message.text),
  );
}

// --- What is being written -----------------------------------------------------------------------

export interface UpdateEmailDraft {
  readonly subject: string;
  readonly text: string;
  /** Written in Italian too. */
  readonly italian: boolean;
  readonly subjectIt: string;
  readonly textIt: string;
  /** The IDs of the accounts picked. */
  readonly people: readonly string[];
}

export const EMPTY_DRAFT: UpdateEmailDraft = {
  subject: "",
  text: "",
  italian: false,
  subjectIt: "",
  textIt: "",
  people: [],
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

/**
 * How each version ends, in its own language whatever the Console's: the words of the email
 * (`ygg_api.instance.update_emails.TEXTS`; test_update_emails.py compares them).
 */
export const EMAIL_END = {
  en: {
    why: "You get this email because you asked to be told about updates to Yggdrasil.",
    whyAccount: "You get this email because you have an account on Yggdrasil.",
    stop: "Stop these emails",
  },
  it: {
    why: "Ricevi questa email perché hai chiesto di essere avvisato degli aggiornamenti di Yggdrasil.",
    whyAccount: "Ricevi questa email perché hai un account su Yggdrasil.",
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
