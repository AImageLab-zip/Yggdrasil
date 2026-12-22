/**
 * The agent page's replay section (see `components/pages/AgentPage.astro`). The player
 * (`scripts/replay.ts`) loads the run the pickers name; this keeps what is written around it in
 * step: what the agent was asked for, the run's summary, what it committed, the credit of the
 * case, and the run as text (with the current step marked).
 */

interface RunMeta {
  token: string;
  model: string;
  steps: number;
  shown: number;
  prompts: number;
  undos: number;
  duration: number;
  committed: { object: string; voxels: number }[];
}
interface CaseMeta {
  name: string;
  case: string;
  video: boolean;
  credit: string;
  targets: Record<string, string>;
  runs: Record<string, RunMeta>;
}
interface Frame {
  n: number;
  t: number;
  kind: string;
}

const clock = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));

for (const picker of document.querySelectorAll<HTMLFormElement>("form[data-replay-picker]")) {
  const id = picker.dataset.replayPicker ?? "";
  const player = document.getElementById(id);
  if (!player) continue;
  const catalog = JSON.parse(picker.dataset.catalog ?? "{}") as Record<string, CaseMeta>;
  const templates = JSON.parse(picker.dataset.templates ?? "{}") as Record<string, string>;
  const steps = document.querySelector<HTMLElement>(`[data-replay-steps="${id}"]`);
  const list = steps?.querySelector<HTMLOListElement>("[data-steps-list]");
  const note = steps?.querySelector<HTMLElement>("[data-steps-note]");
  const set = (selector: string, text: string) => {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) el.textContent = text;
  };
  picker.addEventListener("submit", (event) => event.preventDefault());

  player.addEventListener("replay:run", (event) => {
    const { run, sentences } = (
      event as CustomEvent<{
        run: { frames: Frame[]; steps: number; shown: number };
        sentences: string[];
      }>
    ).detail;
    const caseId =
      picker.querySelector<HTMLInputElement>('input[name$="case"]:checked')?.value ?? "";
    const token =
      picker.querySelector<HTMLInputElement>('input[name$="model"]:checked')?.value ?? "";
    const meta = catalog[caseId];
    const runMeta = meta?.runs[token];
    if (meta) set("[data-run-credit]", meta.credit);
    if (meta && runMeta) {
      set("[data-run-targets]", Object.values(meta.targets).join(", "));
      set(
        "[data-run-summary]",
        fill(templates.summary ?? "", {
          steps: runMeta.steps,
          prompts: runMeta.prompts,
          undos: runMeta.undos,
          seconds: clock(runMeta.duration),
        }),
      );
      set(
        "[data-run-committed]",
        runMeta.committed.length
          ? runMeta.committed
              .map(
                (c) =>
                  `${meta.targets[c.object] ?? c.object} (${c.voxels.toLocaleString(templates.locale)})`,
              )
              .join(", ")
          : (templates.nothing ?? ""),
      );
    }
    if (note)
      note.textContent = fill(templates.stepNote ?? "", { shown: run.shown, total: run.steps });
    if (list) {
      list.replaceChildren(
        ...run.frames.map((frame, k) => {
          const li = document.createElement("li");
          const n = document.createElement("span");
          n.className = "replay-steps-n";
          n.textContent = String(frame.n);
          const t = document.createElement("span");
          t.className = "replay-steps-t";
          t.textContent = clock(frame.t);
          const text = document.createElement("span");
          text.className = "replay-steps-text";
          text.textContent = sentences[k] ?? "";
          if (frame.kind === "say") text.lang = "en";
          li.append(n, t, text);
          return li;
        }),
      );
    }
  });

  player.addEventListener("replay:step", (event) => {
    const { index } = (event as CustomEvent<{ index: number }>).detail;
    if (!list) return;
    [...list.children].forEach((li, k) => {
      if (k === index) li.setAttribute("aria-current", "step");
      else li.removeAttribute("aria-current");
    });
  });
}

// A module, so its names do not collide with the other page scripts.
export {};
