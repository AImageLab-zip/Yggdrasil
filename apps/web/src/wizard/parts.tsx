/** Pieces the wizard's steps share: the wizard state, sections, failures and step names. */
import { Link, useParams } from "@tanstack/react-router";
import { Popover, PopoverTrigger, Tooltip } from "@yggdrasil/ui";
import { CircleHelp } from "lucide-react";
import type { ReactNode } from "react";
import { Pressable } from "react-aria-components";
import { defineMessage, defineMessages, type MessageDescriptor, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import type { Project } from "../projects/data.ts";
import type { DraftProblem } from "./manifest.ts";
import type { StepId } from "./steps.ts";

/** What every step gets from the wizard frame. */
export interface WizardState {
  readonly project: Project;
  /**
   * The manifest draft as exact JSON text. Once there is a version and no draft, the published
   * one, with the names and guidelines this app could decrypt in plaintext.
   */
  readonly text: string;
  /** The exact text: the draft, or the published manifest's bytes as the server holds them. */
  readonly exact: string;
  /**
   * The published version as members read it (names and guidelines opened), which an edit
   * starts from and the review step compares the draft with; undefined before version 1.
   */
  readonly base: string | undefined;
  /** Replaces the draft (canonical text from `editManifest`, or an imported file's text). */
  readonly setText: (text: string) => void;
  /** The encrypted-text switch; for a published manifest, whether it encrypts its text. */
  readonly encryptText: boolean;
  readonly setEncryptText: (on: boolean) => void;
  /** The note to the project's people, emailed with version 2 or later; kept with the draft. */
  readonly note: string;
  readonly setNote: (note: string) => void;
  /** The new project gets dictation when the installation offers it; kept with the draft. */
  readonly dictation: boolean;
  readonly setDictation: (on: boolean) => void;
  /**
   * What the client finds in the draft, then the refusals of the last attempt to publish this
   * very text (`server` and `uses` problems, which do not block publishing it again).
   */
  readonly problems: readonly DraftProblem[];
  /**
   * The problems the steps show next to their fields and items: those of what the admin edited
   * or left (`touched.ts`), or all of them once the admin reached Review. Review and the step
   * list use `problems`.
   */
  readonly shown: readonly DraftProblem[];
  /** Records that focus left the fields or items at `pointers` (`true`: deeply, `touched.ts`). */
  readonly touch: (pointers: ReadonlyMap<string, boolean>) => void;
  /** Records the refusals of an attempt to publish the current text. */
  readonly refuse: (problems: readonly DraftProblem[]) => void;
  /** The project has a published manifest. */
  readonly published: boolean;
  /** A draft of the next version exists over the published one (edits after publishing). */
  readonly editing: boolean;
  /** Published and not being edited: the steps show the published version. */
  readonly readOnly: boolean;
  /** Starts the next version's draft from the published one. */
  readonly startEditing: () => void;
  /** Forgets the next version's draft. */
  readonly discardEdits: () => void;
  /** The admin's declarations are recorded. */
  readonly declared: boolean;
}

export const stepMessages = defineMessages({
  basics: { id: "wizard.step.basics", defaultMessage: "Basics" },
  keys: { id: "wizard.step.keys", defaultMessage: "Declarations and encryption" },
  structure: { id: "wizard.step.structure", defaultMessage: "Data structure" },
  modalities: { id: "wizard.step.modalities", defaultMessage: "Modalities" },
  tasks: { id: "wizard.step.tasks", defaultMessage: "Annotation tasks" },
  processors: { id: "wizard.step.processors", defaultMessage: "Processors" },
  members: { id: "wizard.step.members", defaultMessage: "People" },
  guides: { id: "wizard.step.guides", defaultMessage: "Guides" },
  review: { id: "wizard.step.review", defaultMessage: "Review and publish" },
}) satisfies Record<StepId, MessageDescriptor>;

const summaryMessage = defineMessage({ id: "wizard.step.summary", defaultMessage: "Summary" });

/** A step's name: in Settings with nothing being edited, the last one is the version's summary. */
export function stepLabel(step: StepId, readOnly: boolean): MessageDescriptor {
  return readOnly && step === "review" ? summaryMessage : stepMessages[step];
}

/** A link to another step, for a note that says what that step must do first. */
export function GoToStep({ step }: { step: StepId }) {
  const intl = useIntl();
  const { projectId } = useParams({ strict: false }) as { projectId?: string };
  if (!projectId) return null;
  return (
    <>
      {" "}
      <Link
        to="/projects/$projectId/setup"
        params={{ projectId }}
        search={{ step }}
        className="rounded-control underline outline-none focus-visible:focus-ring"
      >
        {intl.formatMessage(goToMessage, { step: intl.formatMessage(stepMessages[step]) })}
      </Link>
    </>
  );
}

const goToMessage = defineMessage<{ step: string }>({
  id: "wizard.goToStep",
  defaultMessage: "Go to {step}",
});

export function Failure({ error }: { error: unknown }) {
  const intl = useIntl();
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-error-fg">
      {errorMessage(intl, error)}
    </p>
  );
}

const helpMessage = defineMessage<{ topic: string }>({
  id: "wizard.help",
  defaultMessage: "About {topic}",
});

/**
 * A "?" button whose popover holds a longer explanation, so the page keeps at most one line of
 * help in view. It is a span with the button role, not a native button: a read-only step's
 * disabled fieldset would disable a button, and the help must stay open to read-only Settings.
 */
export function HelpTip({ topic, children }: { topic: string; children: ReactNode }) {
  const intl = useIntl();
  const label = intl.formatMessage(helpMessage, { topic });
  return (
    <PopoverTrigger>
      <Tooltip content={label}>
        <Pressable>
          {/* biome-ignore lint/a11y/useSemanticElements: a disabled fieldset disables a button */}
          <span
            role="button"
            tabIndex={0}
            aria-label={label}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-control text-fg-muted outline-none hover:bg-subtle hover:text-fg focus-visible:focus-ring [&_svg]:size-4"
          >
            <CircleHelp aria-hidden />
          </span>
        </Pressable>
      </Tooltip>
      <Popover title={topic} placement="bottom start">
        <div className="flex flex-col gap-2 text-sm">{children}</div>
      </Popover>
    </PopoverTrigger>
  );
}

export function Section({
  title,
  guide,
  pointer,
  deep = true,
  help,
  children,
}: {
  title: string;
  guide: string;
  /** A longer explanation, behind the title's "?" button. */
  help?: ReactNode;
  /** The part of the manifest the section edits: leaving it shows its problems (`touched.ts`). */
  pointer?: string;
  /** False for a list whose items are cards, which show their own problems once left. */
  deep?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-4"
      data-guide={guide}
      data-pointer={pointer}
      data-pointer-deep={pointer === undefined || deep ? undefined : "false"}
      aria-label={title}
    >
      <div className="flex min-h-7 items-center gap-1">
        <h3 className="text-base font-semibold">{title}</h3>
        {help && <HelpTip topic={title}>{help}</HelpTip>}
      </div>
      {children}
    </section>
  );
}

export function Notice({
  tone = "info",
  guide,
  children,
}: {
  tone?: "info" | "warn" | "ok";
  guide?: string;
  children: ReactNode;
}) {
  const tones = {
    info: "border-line bg-subtle",
    warn: "border-warn/40 bg-warn/10 text-warn-fg",
    ok: "border-ok/40 bg-ok/10 text-ok-fg",
  };
  return (
    <p
      role="status"
      className={`rounded-panel border p-3 text-sm ${tones[tone]}`}
      data-guide={guide}
    >
      {children}
    </p>
  );
}

/** A step's sections, disabled while the published manifest is not being edited. */
export function ReadOnly({
  wizard,
  columns = false,
  children,
}: {
  wizard: WizardState;
  /** Two columns of sections on wide screens. */
  columns?: boolean;
  children: ReactNode;
}) {
  return (
    <fieldset
      disabled={wizard.readOnly}
      className={
        columns
          ? "m-0 grid min-w-0 items-start gap-4 border-0 p-0 xl:grid-cols-2"
          : "m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
      }
    >
      {children}
    </fieldset>
  );
}
