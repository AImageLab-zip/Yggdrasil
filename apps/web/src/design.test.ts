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
    "pages/LinkPage.tsx",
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
  // Solid accent is for progress and for small marks only: the tick box, the radio's dot, a slider's
  // fill and thumb, a playhead. A start bar (`before:`) is a mark of where you are, not a fill.
  const exempt = [
    "packages/ui/src/components/Checkbox.tsx",
    "packages/ui/src/components/RadioGroup.tsx",
    "packages/ui/src/components/Slider.tsx",
    "packages/cornerstone/src/PhaseTimeline.tsx",
    "packages/cornerstone/src/SignalViewer.tsx",
    "packages/cornerstone/src/VideoBar.tsx",
    "apps/web/src/replay/ReplayPlayer.tsx",
    "apps/web/src/wizard/guided/Answers.tsx",
    "apps/web/src/wizard/guided/StageList.tsx",
  ];
  expect(
    strays(/(?<![\w-]|before:)bg-signal-[5-9]00(?![\w/])/).filter(
      (place) => !exempt.includes(place.split(":")[0] ?? ""),
    ),
  ).toEqual([]);
});

test("every bar and meter is the one flat strip, every loader the one square (DESIGN.md, Progress, meters and loading)", () => {
  // The cell tracks and the lit-cell animation are gone; a bar is `Strip`, never its own divs.
  expect(
    strays(/\b(cell-track|cell-width|cell-fill|animate-cell|animate-indeterminate)\b/),
  ).toEqual([]);
  const repository = join(root, "../../..");
  const styles = readFileSync(join(repository, "packages/ui/src/styles.css"), "utf8");
  expect(styles).not.toMatch(/cell-track|cell-width|cell-fill|ygg-cell|ygg-indeterminate/);
  // The strip is 6 px high and square; the loader's line runs 1.5 s, linear.
  expect(styles).toMatch(/@utility strip \{[^}]*height: 0\.375rem/);
  expect(styles).toMatch(/--animate-trace: ygg-trace 1\.5s linear infinite/);
  // Only the strip, and its parent components, draw a fill; a role="progressbar" or "meter" of
  // another make would be a second look.
  const own = strays(/role=["']?(?:progressbar|meter)["']?/).filter(
    (place) =>
      !["packages/ui/src/components/Meter.tsx", "packages/ui/src/components/Spinner.tsx"].includes(
        place.split(":")[0] ?? "",
      ),
  );
  expect(own).toEqual([]);
});

test("what is selected or current is the accent, never an ink cell (DESIGN.md, the One Accent Rule)", () => {
  // The states with their own classes, then an ink fill given to a state in code: solid ink is the
  // primary action, a count, a tooltip, a done task's cell and a few drawn marks.
  expect(
    strays(
      /(?:data-\[?selected\]?|data-indeterminate|aria-\[current=\w+\]):(?:[\w-]+:)*(?:bg|border|outline)-(?:fg|ink-\d+|subtle|white)(?![\w-])/,
    ),
  ).toEqual([]);
  const ink = [
    "packages/ui/src/components/Badge.tsx",
    "packages/ui/src/components/Button.tsx",
    "packages/ui/src/components/DateField.tsx",
    "packages/ui/src/components/Tooltip.tsx",
    "packages/viewer-shell/src/panels.tsx",
    "apps/web/src/admin/charts.tsx",
    "apps/web/src/annotate/TaskSwitcher.tsx",
    "apps/web/src/replay/ReplayPlayer.tsx",
  ];
  expect(
    strays(/(?<![\w-])bg-fg(?![\w-])/).filter((place) => !ink.includes(place.split(":")[0] ?? "")),
  ).toEqual([]);
});
