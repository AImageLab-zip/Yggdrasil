/**
 * What the Feedback dialog attaches to feedback (`POST /v1/feedback`), and the prefilled GitHub
 * issue the console opens from it. Pure functions: the dialog gathers the facts, the tests check
 * what is kept. Only where the user was as a route pattern (`/projects/$projectId/workspace`:
 * never the concrete path, whose IDs name patients or items, nor a query string, nor the page's
 * title or content), the app's version, and their browser.
 */
import type { Schemas } from "../api/client.ts";

export type FeedbackContext = Schemas["FeedbackContext"];
export type FeedbackKind = Schemas["FeedbackKind"];
export type FeedbackItem = Schemas["FeedbackOut"];

/** What the dialog reads from the page, the build and the browser. */
export interface PageFacts {
  /** The route pattern (`/projects/$projectId/workspace`). */
  route: string;
  version: string;
  commit: string;
  locale: string;
  userAgent: string;
  viewport: { width: number; height: number };
  /** The project on screen, on a project's pages. */
  project?: { slug: string; title: string } | undefined;
}

/** `path` without its query string or fragment. */
export function withoutQuery(path: string): string {
  return path.split(/[?#]/, 1)[0] ?? "";
}

const clip = (text: string, length = 200) => text.slice(0, length);

/** The context sent with feedback, within the server's limits. */
export function feedbackContext(facts: PageFacts): FeedbackContext {
  return {
    route: clip(withoutQuery(facts.route)),
    // Never the concrete page or its title: a path's IDs name patients or items.
    path: "",
    title: "",
    version: clip(facts.version),
    commit: clip(facts.commit),
    locale: clip(facts.locale),
    browser: clip(facts.userAgent),
    viewport: {
      width: Math.max(0, Math.round(facts.viewport.width)),
      height: Math.max(0, Math.round(facts.viewport.height)),
    },
    ...(facts.project && {
      project: { slug: clip(facts.project.slug), title: clip(facts.project.title) },
    }),
  };
}

/** The labels of the issue's context table, in the console's language. */
export interface IssueLabels {
  kind: string;
  heading: string;
  page: string;
  route: string;
  title: string;
  project: string;
  version: string;
  locale: string;
  browser: string;
  viewport: string;
  sentBy: string;
  sentAt: string;
  /** The heading of a problem's "what was expected". */
  expected: string;
}

/** A table cell: no pipe or line break may end it early. */
function cell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim() || "–";
}

/** The longest text an issue body carries (GitHub refuses very long URLs). */
const ISSUE_TEXT = 3000;

/** The member's text as a Markdown quotation: mentions, issue links and HTML stay inert text. */
function quoted(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      // A zero-width joiner after `@` and `#` keeps GitHub from notifying an account or linking
      // an unrelated issue; `<` is escaped so HTML stays text.
      const inert = line.replace(/([@#])(?=\w)/g, "$1\u200d").replace(/</g, "&lt;");
      return inert ? `> ${inert}` : ">";
    })
    .join("\n");
}

/**
 * GitHub's "new issue" page in `sourceUrl`, prefilled with the feedback: its kind and text (a
 * quotation), and its context as a table. Issues are public, so by default the context says
 * where (the route pattern), the version and the browser only: who sent it, the project and the
 * concrete page come only `withSender` (and the sender's email only `withEmail` too).
 */
export function issueUrl(
  sourceUrl: string,
  item: Pick<FeedbackItem, "kind" | "text" | "context" | "createdAt"> & {
    expected?: string | null | undefined;
  },
  labels: IssueLabels,
  options: { withSender?: boolean; withEmail?: boolean } = {},
): string {
  const { context } = item;
  const trimmed = item.text.trim();
  const firstLine = trimmed.split("\n", 1)[0] ?? "";
  const title = `${labels.kind}: ${firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine}`;
  const text = trimmed.length > ISSUE_TEXT ? `${trimmed.slice(0, ISSUE_TEXT)}\n\n[…]` : trimmed;
  // A one-line text is the title already.
  const oneLine = !trimmed.includes("\n") && firstLine.length <= 80;
  const who = options.withSender ?? false;
  const sender =
    who && context.user
      ? options.withEmail
        ? `${context.user.name} <${context.user.email}>`
        : context.user.name
      : "";
  const rows: [string, string][] = [
    [labels.page, who && context.path ? `\`${context.path}\`` : ""],
    [labels.route, context.route ? `\`${context.route}\`` : ""],
    [labels.title, who ? (context.title ?? "") : ""],
    [
      labels.project,
      who && context.project ? `${context.project.title} (${context.project.slug})` : "",
    ],
    [
      labels.version,
      [context.version, context.commit && context.commit !== "unknown" ? context.commit : ""]
        .filter(Boolean)
        .join(" "),
    ],
    [labels.locale, context.locale ?? ""],
    [labels.browser, context.browser ?? ""],
    [
      labels.viewport,
      context.viewport ? `${context.viewport.width}×${context.viewport.height}` : "",
    ],
    [labels.sentBy, sender],
    [labels.sentAt, item.createdAt],
  ];
  const table = [
    `| | |`,
    `| --- | --- |`,
    ...rows
      .filter(([, value]) => value)
      .map(([name, value]) => `| ${cell(name)} | ${cell(value)} |`),
  ].join("\n");
  const expected = item.expected?.trim().slice(0, ISSUE_TEXT) ?? "";
  const body = [
    oneLine ? "" : `${quoted(text)}\n\n`,
    expected ? `### ${labels.expected}\n\n${quoted(expected)}\n\n` : "",
    `### ${labels.heading}\n\n${table}\n`,
  ].join("");
  const query = new URLSearchParams({ title, body, labels: "feedback" });
  return `${sourceUrl.replace(/\/+$/, "")}/issues/new?${query.toString()}`;
}
