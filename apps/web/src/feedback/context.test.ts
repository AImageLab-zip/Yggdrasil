import { describe, expect, it } from "vitest";
import {
  feedbackContext,
  type IssueLabels,
  issueUrl,
  type PageFacts,
  withoutQuery,
} from "./context.ts";

const facts: PageFacts = {
  route: "/projects/$projectId/workspace",
  version: "0.4.0",
  commit: "unknown",
  locale: "it",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
  viewport: { width: 1440.4, height: 900 },
};

const labels: IssueLabels = {
  kind: "Idea",
  heading: "Context",
  page: "Page",
  route: "Route",
  title: "Title",
  project: "Project",
  version: "Version",
  locale: "Language",
  browser: "Browser",
  viewport: "Window",
  sentBy: "Sent by",
  sentAt: "Sent at",
  expected: "Expected",
};

describe("feedback context", () => {
  it("names the route, never the concrete page, its query or its title", () => {
    expect(withoutQuery("/a/b?x=1#y")).toBe("/a/b");
    expect(withoutQuery("/a/b#y?x")).toBe("/a/b");
    expect(withoutQuery("/a")).toBe("/a");
    const context = feedbackContext({ ...facts, route: "/projects/$projectId/workspace?q=Rossi" });
    expect(context.route).toBe("/projects/$projectId/workspace");
    expect(context.path).toBe("");
    expect(context.title).toBe("");
    expect(JSON.stringify(context)).not.toContain("Rossi");
  });

  it("includes the project only on a project's pages", () => {
    expect(feedbackContext(facts).project).toBeUndefined();
    const context = feedbackContext({
      ...facts,
      project: { slug: "glioma", title: "Glioma follow-up" },
    });
    expect(context.project).toEqual({ slug: "glioma", title: "Glioma follow-up" });
  });

  it("keeps within the server's limits", () => {
    const context = feedbackContext({
      ...facts,
      userAgent: "u".repeat(900),
    });
    expect(context.browser).toHaveLength(200);
    expect(context.viewport).toEqual({ width: 1440, height: 900 });
    expect(context.route).toBe("/projects/$projectId/workspace");
    expect(context.locale).toBe("it");
  });
});

describe("GitHub issue", () => {
  const item = {
    kind: "idea" as const,
    text: "Wider table | please\nSecond line",
    createdAt: "2026-11-19T10:00:00Z",
    context: {
      ...feedbackContext({ ...facts, project: { slug: "glioma", title: "Glioma" } }),
      user: { name: "Ada Rossi", email: "ada@example.org" },
    },
  };

  it("prefills title, body and label, without who sent it or the project", () => {
    const url = new URL(issueUrl("https://github.com/AImageLab-zip/yggdrasil4/", item, labels));
    expect(url.origin + url.pathname).toBe(
      "https://github.com/AImageLab-zip/yggdrasil4/issues/new",
    );
    expect(url.searchParams.get("labels")).toBe("feedback");
    expect(url.searchParams.get("title")).toBe("Idea: Wider table | please");
    const body = url.searchParams.get("body") ?? "";
    expect(body).toContain("> Wider table | please\n> Second line");
    expect(body).toContain("| Route | `/projects/$projectId/workspace` |");
    expect(body).toContain("| Window | 1440×900 |");
    for (const hidden of ["Ada Rossi", "ada@example.org", "Glioma", "| Page |", "| Title |"]) {
      expect(body).not.toContain(hidden);
    }
    // An unknown commit is not shown.
    expect(body).toContain("| Version | 0.4.0 |");
  });

  it("adds who and which project, and the email, only when asked", () => {
    const named = new URL(issueUrl("https://github.com/o/r", item, labels, { withSender: true }));
    const body = named.searchParams.get("body") ?? "";
    expect(body).toContain("| Sent by | Ada Rossi |");
    expect(body).toContain("| Project | Glioma (glioma) |");
    expect(body).not.toContain("ada@example.org");
    const url = new URL(
      issueUrl("https://github.com/o/r", item, labels, { withSender: true, withEmail: true }),
    );
    expect(url.searchParams.get("body")).toContain("Ada Rossi <ada@example.org>");
  });

  it("quotes the text so mentions, issue links and HTML stay inert", () => {
    const url = new URL(
      issueUrl(
        "https://github.com/o/r",
        { ...item, text: "Ask @octocat\nsee #12 <b>x</b>" },
        labels,
      ),
    );
    const body = url.searchParams.get("body") ?? "";
    expect(body).toContain("> Ask @\u200doctocat\n> see #\u200d12 &lt;b>x&lt;/b>");
  });

  it("does not repeat a one-line text under its title", () => {
    const url = new URL(issueUrl("https://github.com/o/r", { ...item, text: "Short" }, labels));
    expect(url.searchParams.get("title")).toBe("Idea: Short");
    expect(url.searchParams.get("body")).not.toContain("Short");
  });

  it("escapes table cells and shortens long texts", () => {
    const url = new URL(
      issueUrl(
        "https://github.com/o/r",
        { ...item, text: "x".repeat(5000), context: { ...item.context, title: "a|b\nc" } },
        labels,
        { withSender: true },
      ),
    );
    const body = url.searchParams.get("body") ?? "";
    expect(body).toContain("| Title | a\\|b c |");
    expect(body.indexOf("[…]")).toBeGreaterThan(2999);
    expect((url.searchParams.get("title") ?? "").length).toBeLessThanOrEqual(86);
  });

  it("adds what a problem expected, quoted", () => {
    const url = new URL(
      issueUrl(
        "https://github.com/o/r",
        { ...item, kind: "problem", text: "Short", expected: "One slice per step @me" },
        { ...labels, kind: "Problem" },
      ),
    );
    const body = url.searchParams.get("body") ?? "";
    expect(body).toContain("### Expected\n\n> One slice per step @\u200dme");
    expect(body.indexOf("### Expected")).toBeLessThan(body.indexOf("### Context"));
  });
});
