// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const root = new URL(".", import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx$/.test(entry.name) && !entry.name.includes(".test.") ? [path] : [];
  });
}

/** What marks a confirmation: a dialog, the console's dialog footer, an inline alert dialog. */
const CONFIRMATION = /<Dialog\b|<ActionDialog\b|<Footer\b|<Actions\b|role="alertdialog"/;

test("danger buttons only confirm, inside a confirmation (the trigger is a normal button)", () => {
  const strays: string[] = [];
  for (const file of sources(root)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!/variant=\{?[^}\n]*"danger"/.test(line)) return;
      const before = lines.slice(Math.max(0, i - 60), i).join("\n");
      if (!CONFIRMATION.test(before)) strays.push(`${file.slice(root.length)}:${i + 1}`);
    });
  }
  expect(strays).toEqual([]);
});

test("pages use the shared page header, not a hand-rolled h1", () => {
  const strays = sources(root)
    .filter((file) => /<h1\b/.test(readFileSync(file, "utf8")))
    .map((file) => file.slice(root.length));
  // Public pages (sign-in, sign-up, request, download), the first-run welcome and the page being
  // removed keep their own centred titles.
  const exempt = [
    "pages/SignIn.tsx",
    "pages/SignUp.tsx",
    "pages/RequestProject.tsx",
    "pages/Download.tsx",
    "pages/KeyChanges.tsx",
    "account/Welcome.tsx",
  ];
  expect(strays.filter((file) => !exempt.includes(file))).toEqual([]);
});

test("text wraps, never cut with an ellipsis (the app, the design system and the plugins)", () => {
  const cut = /(?<=["'`\s(])(truncate|line-clamp-\d|text-ellipsis)(?=["'`\s)])/;
  const repository = `${join(root, "../../..")}/`;
  const trees = [
    root,
    join(repository, "packages/ui/src"),
    ...readdirSync(join(repository, "plugins"), { withFileTypes: true })
      .map((entry) => join(repository, "plugins", entry.name, "src"))
      .filter((tree) => existsSync(tree)),
  ];
  const strays = trees.flatMap((tree) =>
    sources(tree).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          cut.test(line) ? [`${file.slice(repository.length)}:${i + 1}`] : [],
        ),
    ),
  );
  // The project's protocol and notes fold to three lines behind "Show all".
  const exempt = ["apps/web/src/pages/Project.tsx"];
  expect(strays.filter((place) => !exempt.includes(place.split(":")[0] ?? ""))).toEqual([]);
});

/** The app, the design system, the viewer packages and the plugins: every tree the rules cover. */
function designTrees(): string[] {
  const repository = join(root, "../../..");
  return [
    root,
    join(repository, "packages/ui/src"),
    join(repository, "packages/viewer-shell/src"),
    join(repository, "packages/cornerstone/src"),
    ...readdirSync(join(repository, "plugins"), { withFileTypes: true })
      .map((entry) => join(repository, "plugins", entry.name, "src"))
      .filter((tree) => existsSync(tree)),
  ];
}

/** Each `file:line` of the trees whose line matches `pattern`, the repository's path first. */
function strays(pattern: RegExp): string[] {
  const repository = `${join(root, "../../..")}/`;
  return designTrees().flatMap((tree) =>
    sources(tree).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, i) =>
          pattern.test(line) ? [`${file.slice(repository.length)}:${i + 1}`] : [],
        ),
    ),
  );
}

test("corners are square: no radius but the radio button's (DESIGN.md, Shapes)", () => {
  // `rounded-control` and `rounded-panel` (and their sides) are the tokens, 0 px; so is `rounded-none`.
  const round =
    /(?<=["'`\s:])rounded-(?!(?:[a-z]{1,2}-)?(?:control|panel|none)\b)[\w[\]-]+(?=["'`\s])/;
  const exempt = ["packages/ui/src/components/RadioGroup.tsx"];
  expect(strays(round).filter((place) => !exempt.includes(place.split(":")[0] ?? ""))).toEqual([]);
});

test("text sizes are on the type scale (DESIGN.md, Typography)", () => {
  expect(strays(/(?<=["'`\s:])text-\[\d[\d.]*(px|rem|em)\]/)).toEqual([]);
});

test("the accent never fills a button, nav item or count (DESIGN.md, the Ink Action Rule)", () => {
  // Progress fill is the accent by rule: the progress bar and the meter's accent. (The replay's track
  // marks the run so far by dimming the steps to come, not with a fill.) The current page's start
  // bar in the rail (`before:`) is a mark of where you are, not a fill.
  const exempt = [
    "packages/ui/src/components/ProgressBar.tsx",
    "packages/ui/src/components/Meter.tsx",
  ];
  expect(
    strays(/(?<![\w-]|before:)bg-signal-[5-9]00(?![\w/])/).filter(
      (place) => !exempt.includes(place.split(":")[0] ?? ""),
    ),
  ).toEqual([]);
});
