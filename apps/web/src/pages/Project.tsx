import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { Tour } from "@yggdrasil/specs";
import { Button, cn, PageHeader } from "@yggdrasil/ui";
import { type ReactNode, useLayoutEffect, useMemo, useRef, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { projectRoleStep } from "../guides/generate.ts";
import { TOURS } from "../guides/tours.ts";
import { ActivationChecklist } from "../projects/ActivationChecklist.tsx";
import {
  asText,
  type EncryptedText,
  isVisitor,
  type Project,
  projectKeysQuery,
  projectQuery,
} from "../projects/data.ts";
import { JoinRequestButton } from "../projects/demo.tsx";
import { hasData, projectPages } from "../projects/home.ts";
import { KeyNotice } from "../projects/KeyNotice.tsx";
import { NeedItem } from "../projects/NeedItem.tsx";
import { sortNeeds, useNeeds } from "../projects/needs.ts";
import { DecryptedText, Failure, Opened } from "../projects/Opened.tsx";
import { EncryptionNote, ProjectBadges } from "../projects/ProjectBadges.tsx";
import { ProjectBanner } from "../projects/ProjectBanner.tsx";
import {
  Card,
  ProgressCard,
  ProjectAction,
  ProjectFigures,
  ReadersCard,
  WorkspaceLink,
} from "../projects/ProjectHome.tsx";
import { ProjectUnavailable, projectUnavailable } from "../projects/ProjectState.tsx";
import { StatusNotice } from "../projects/StatusNotice.tsx";
import { usePhoneReadOnly } from "../shell/phone.tsx";
import { UnconnectedModels } from "../wizard/guided/Unconnected.tsx";

const route = getRouteApi("/app/keys/projects/$projectId");

const messages = defineMessages({
  about: { id: "project.about", defaultMessage: "About" },
  needs: { id: "project.needs", defaultMessage: "Needs attention" },
  noAbout: {
    id: "project.noAbout",
    defaultMessage: "No protocol or notes yet.",
  },
  loading: { id: "project.loading", defaultMessage: "Loading the project…" },
  protocol: { id: "project.protocol", defaultMessage: "Protocol" },
  notes: { id: "project.notes", defaultMessage: "Notes" },
  showAll: { id: "project.showAll", defaultMessage: "Show all" },
  visitorNote: {
    id: "project.visitorNote",
    defaultMessage:
      "A demo: view its images and try its tasks. Nothing you annotate is kept; ask to join to work in it.",
  },
  showLess: { id: "project.showLess", defaultMessage: "Show less" },
});

function Section({
  title,
  children,
  guide,
}: {
  title: string;
  children: ReactNode;
  guide: string;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-1" data-guide={guide}>
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** Decrypted text in three lines, with "Show all" when it holds more. */
function ClampedText({ bytes }: { bytes: Uint8Array }) {
  const text = asText(bytes);
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const check = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open]);
  if (text === null) return <DecryptedText bytes={bytes} />;
  return (
    <>
      <p ref={ref} className={cn("text-sm whitespace-pre-wrap", !open && "line-clamp-3")}>
        {text}
      </p>
      {(overflows || open) && (
        <Button
          variant="ghost"
          className="h-auto min-h-6 self-start px-0 text-xs text-fg-muted hover:text-fg"
          onPress={() => setOpen(!open)}
          aria-expanded={open}
        >
          <FormattedMessage {...(open ? messages.showLess : messages.showAll)} />
        </Button>
      )}
    </>
  );
}

/** The project's protocol or notes, decrypted; nothing when unset. */
function ProjectText({
  project,
  value,
  guide,
  title,
}: {
  project: Project;
  value: EncryptedText | null;
  guide: string;
  title: string;
}) {
  if (!value) return null;
  return (
    <Section title={title} guide={guide}>
      <Opened
        projectId={project.id}
        value={value}
        type="project-text"
        render={(bytes) => <ClampedText bytes={bytes} />}
      />
    </Section>
  );
}

/** Protocol and notes side by side, when the project has them. */
function ProjectTexts({ project, notes = true }: { project: Project; notes?: boolean }) {
  const intl = useIntl();
  const shown = notes ? [project.protocol, project.notes] : [project.protocol];
  if (!shown.some(Boolean)) return null;
  return (
    <div className="flex flex-col gap-3">
      <ProjectText
        project={project}
        value={project.protocol}
        guide="project-protocol"
        title={intl.formatMessage(messages.protocol)}
      />
      {notes && (
        <ProjectText
          project={project}
          value={project.notes}
          guide="project-notes"
          title={intl.formatMessage(messages.notes)}
        />
      )}
    </div>
  );
}

/**
 * What waits in this project for this member: Home's "Needs you" lines (`projects/needs.ts`,
 * each kind asked only where the member's permissions allow it, with Home's queries), and
 * nothing at all when nothing waits, so that the page keeps to one screen (spec §12).
 */
export function ProjectNeeds({ project }: { project: Project }) {
  const intl = useIntl();
  const projects = useMemo(() => [project], [project]);
  const { needs } = useNeeds(projects, { queue: true });
  // An unfinished setup is the header's own action here.
  const shown = useMemo(
    () => sortNeeds(needs, intl.locale).filter((need) => need.kind !== "setup"),
    [needs, intl.locale],
  );
  if (shown.length === 0) return null;
  return (
    <Card title={<FormattedMessage {...messages.needs} />} guide="project-needs">
      <ul aria-label={intl.formatMessage(messages.needs)}>
        {shown.map((need) => (
          <NeedItem key={need.kind} need={need} inProject />
        ))}
      </ul>
    </Card>
  );
}

/** The banner beside the title, summary and badges, with the main action at the end. */
function Header({ project, children }: { project: Project; children?: ReactNode }) {
  return (
    <PageHeader
      media={<ProjectBanner project={project} className="w-40" />}
      title={project.title}
      subtitle={
        <div className="flex flex-col gap-1.5 pt-1">
          {project.summary && <p className="text-fg">{project.summary}</p>}
          <ProjectBadges project={project} />
          <EncryptionNote project={project} />
        </div>
      }
      actions={children}
    />
  );
}

/**
 * A demo project as a demo account visiting it sees it (spec §9): its public fields and
 * protocol, the workspace, and a request to join; nothing of its members.
 */
function VisitorProject({ project }: { project: Project }) {
  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4">
      <Header project={project}>
        <JoinRequestButton project={project} />
        {hasData(project) && <WorkspaceLink projectId={project.id} />}
      </Header>
      <p className="text-sm text-fg-muted" data-guide="visitor-note">
        <FormattedMessage {...messages.visitorNote} />
      </p>
      <ProjectTexts project={project} notes={false} />
    </div>
  );
}

/**
 * A project's home: its header, the workspace with the annotation progress, the pages the
 * member's role may open, and the protocol and notes when set. No signed history, audit log or
 * project secrets here: records and the values the app uses by itself stay out of the UI.
 */
export function ProjectPage() {
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  const keys = useQuery({ ...projectKeysQuery(projectId), enabled: project.isSuccess });
  // The tour starts with what the reader's role does here; first-run offers differ by role.
  const role = project.data?.membership?.role;
  const tour = useMemo(
    (): Tour => ({ id: "project", steps: [projectRoleStep(role), ...TOURS.project.steps] }),
    [role],
  );
  usePageGuide(tour, role && `project.${role}`);
  const readOnly = usePhoneReadOnly();

  if (projectUnavailable(project.error)) {
    return <ProjectUnavailable projectId={projectId} error={project.error} />;
  }
  if (project.isError) return <Failure error={project.error} />;
  if (!project.data) {
    return (
      <p role="status" className="mx-auto max-w-3xl text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  const data = project.data;
  if (isVisitor(data)) return <VisitorProject project={data} />;
  const progress = hasData(data) && !!data.membership?.permissions.includes("data.read");
  const readers = progress && !!data.membership?.permissions.includes("usage.read");
  return (
    <div className="mx-auto flex w-full frame:h-full max-w-[120rem] flex-col gap-4">
      <Header project={data}>
        <ProjectAction project={data} />
      </Header>
      <StatusNotice project={data} />
      {/* On a phone the overview is read-only: setting up waits for a wider screen. */}
      {!readOnly && <ActivationChecklist project={data} />}
      <KeyNotice projectId={projectId} keys={keys.data} />
      <UnconnectedModels project={data} />
      <ProjectFigures project={data} pages={projectPages(data)} />
      <ProjectNeeds project={data} />
      <div
        className={cn(
          "grid min-h-[24rem] flex-1 gap-4 lg:grid-cols-3",
          readers && "lg:grid-rows-[auto_minmax(0,1fr)]",
        )}
      >
        {progress && (
          <ProgressCard
            project={data}
            className={cn("lg:col-span-2", readers ? "lg:max-h-72" : "lg:self-start")}
          />
        )}
        <Card
          title={<FormattedMessage {...messages.about} />}
          className={cn(
            "overflow-y-auto",
            progress ? (readers ? "lg:row-span-2" : undefined) : "lg:col-span-3",
          )}
          guide="project-about"
          scrolls
        >
          {data.protocol || data.notes ? (
            <ProjectTexts project={data} />
          ) : (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.noAbout} />
            </p>
          )}
        </Card>
        {readers && <ReadersCard project={data} className="lg:col-span-2" />}
      </div>
    </div>
  );
}
