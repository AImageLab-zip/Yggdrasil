/**
 * Demo projects (spec §9): an open project its admins let every demo account view without
 * being a member. A visitor (role `visitor`) reads the project and its images, annotates in
 * this tab's memory only, and may ask to join; the project's admins then invite it as usual.
 */
import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { Badge, Button, Checkbox, CheckboxGroup } from "@yggdrasil/ui";
import { Presentation, UserPlus } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { toasts } from "../toasts.ts";
import { nameOf } from "../upload/StudyAssignment.tsx";
import { isVisitor, type Project, projectQuery, projectsQuery } from "./data.ts";
import { DATA_CHECK, ShowToVisitors } from "./dataCheck.tsx";
import { usePublishedManifest } from "./manifest.ts";

const messages = defineMessages({
  badge: { id: "demo.badge", defaultMessage: "Public demo" },
  request: { id: "demo.request", defaultMessage: "Request access" },
  requested: {
    id: "demo.requested",
    defaultMessage: "Requested. Admins will invite you by email.",
  },
  banner: {
    id: "demo.banner",
    defaultMessage: "Demo: your annotations stay in this tab and are lost on reload.",
  },
  publicTasks: { id: "demo.publicTasks", defaultMessage: "Tasks shown to visitors" },
  publicTasksHelp: {
    id: "demo.publicTasksHelp",
    defaultMessage: "Visitors see these annotations (not drafts), anonymously.",
  },
  encryptedName: { id: "demo.encryptedName", defaultMessage: "Encrypted name" },
  demoOn: { id: "demo.on", defaultMessage: "Demo on: every demo account can open this project." },
  demoOff: {
    id: "demo.off",
    defaultMessage: "Demo off: demo accounts no longer see this project.",
  },
  choice: {
    id: "demo.choice",
    defaultMessage:
      "Demo: anyone with a demo account can view and try tasks. Their work isn't stored.",
  },
});

const path = (projectId: string) => ({ params: { path: { project_id: projectId } } });

/** "Public demo", on a demo project's badges. */
export function DemoBadge({ project }: { project: Pick<Project, "demo"> }) {
  if (!project.demo) return null;
  return (
    <Badge data-guide="project-demo">
      <Presentation aria-hidden />
      <FormattedMessage {...messages.badge} />
    </Badge>
  );
}

/** A visitor's request to join the project, or the note that it was sent. */
export function JoinRequestButton({ project }: { project: Project }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const send = useMutation({
    mutationFn: async () => {
      unwrap(await api.POST("/v1/projects/{project_id}/join-requests", path(project.id)));
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: projectQuery(project.id).queryKey, exact: true }),
        queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey, exact: true }),
      ]),
  });
  if (!isVisitor(project)) return null;
  if (project.joinRequestedAt) {
    return (
      <p role="status" className="text-sm text-fg-muted" data-guide="project-join-requested">
        <FormattedMessage {...messages.requested} />
      </p>
    );
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        isPending={send.isPending}
        onPress={() => send.mutate()}
        data-guide="project-join-request"
      >
        <UserPlus aria-hidden />
        <FormattedMessage {...messages.request} />
      </Button>
      {send.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, send.error)}
        </p>
      )}
    </div>
  );
}

/** The workspace's notice to a visitor: nothing it does is kept, and how to join. */
export function DemoBanner({ project }: { project: Project }) {
  if (!isVisitor(project)) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-info/10 px-3 py-1.5 text-sm"
      data-guide="demo-banner"
    >
      <p className="min-w-0 flex-[1_1_20rem]">
        <FormattedMessage {...messages.banner} />
      </p>
      <JoinRequestButton project={project} />
    </div>
  );
}

/**
 * An open project's admin makes it a demo project, once they state that what visitors will see
 * identifies nobody, or stops it being one, as it is unticked (`PUT …/demo`).
 */
export function DemoChoice({ project }: { project: Project }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [asked, setAsked] = useState(false);
  const change = useMutation({
    mutationFn: async (demo: boolean) =>
      unwrap(
        await api.PUT("/v1/projects/{project_id}/demo", {
          ...path(project.id),
          body: { demo, ...(demo && { dataCheck: DATA_CHECK }) },
        }),
      ),
    onSuccess: (updated: Schemas["ProjectOut"]) => {
      setAsked(false);
      queryClient.setQueryData(projectQuery(project.id).queryKey, updated);
      toasts.add(
        {
          title: intl.formatMessage(updated.demo ? messages.demoOn : messages.demoOff),
          tone: "ok",
        },
        { timeout: 5000 },
      );
      return queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey, exact: true });
    },
  });
  if (!project.open) return null;
  return (
    <div className="flex flex-col items-start gap-1">
      <Checkbox
        isSelected={asked || (change.isPending ? change.variables : project.demo)}
        isDisabled={change.isPending}
        onChange={(demo) => {
          if (project.demo) change.mutate(false);
          else setAsked(demo);
        }}
        data-guide="project-demo-choice"
      >
        <FormattedMessage {...messages.choice} />
      </Checkbox>
      {asked && (
        <ShowToVisitors
          onShow={() => change.mutate(true)}
          onCancel={() => setAsked(false)}
          isPending={change.isPending}
        />
      )}
      {change.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </div>
  );
}

/**
 * The tasks whose annotations a demo project shows its visitors (`PUT …/public-tasks`), all of
 * them but drafts: adding one needs the statement that its annotations identify nobody, removing
 * one applies as it is unticked. Annotations of other tasks are shown one by one, as an admin
 * publishes them in the task panel.
 */
export function PublicTasksChoice({ project }: { project: Project }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const manifest = usePublishedManifest(project);
  /** The tasks chosen, while they hold one that waits for the statement. */
  const [asked, setAsked] = useState<string[] | null>(null);
  const change = useMutation({
    mutationFn: async (tasks: string[]) =>
      unwrap(
        await api.PUT("/v1/projects/{project_id}/public-tasks", {
          ...path(project.id),
          body: { tasks, ...(addsTo(tasks) && { dataCheck: DATA_CHECK }) },
        }),
      ),
    onSuccess: (updated: Schemas["ProjectOut"]) => {
      setAsked(null);
      queryClient.setQueryData(projectQuery(project.id).queryKey, updated);
    },
  });
  const addsTo = (tasks: readonly string[]) =>
    tasks.some((task) => !project.publicTasks.includes(task));
  if (!project.open || !project.demo || !manifest || manifest.tasks.length === 0) return null;
  const placeholder = intl.formatMessage(messages.encryptedName);
  return (
    <div className="flex flex-col items-start gap-1">
      <CheckboxGroup
        label={intl.formatMessage(messages.publicTasks)}
        description={intl.formatMessage(messages.publicTasksHelp)}
        value={change.isPending ? change.variables : (asked ?? project.publicTasks)}
        isDisabled={change.isPending}
        onChange={(tasks) => {
          if (addsTo(tasks)) setAsked(tasks);
          else if (asked && tasks.length === project.publicTasks.length) setAsked(null);
          else change.mutate(tasks);
        }}
        data-guide="project-public-tasks"
      >
        {manifest.tasks.map((task) => (
          <Checkbox key={task.id} value={task.id}>
            {nameOf(task.name, placeholder)}
          </Checkbox>
        ))}
      </CheckboxGroup>
      {asked && (
        <ShowToVisitors
          onShow={() => change.mutate(asked)}
          onCancel={() => setAsked(null)}
          isPending={change.isPending}
        />
      )}
      {change.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </div>
  );
}

/** Demo accounts waiting to be invited to the project (its admins'). */
export const joinRequestsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "join-requests"],
    queryFn: async () =>
      unwrap(await api.GET("/v1/projects/{project_id}/join-requests", path(projectId))),
  });

export async function dismissJoinRequest(projectId: string, userId: string): Promise<void> {
  unwrap(
    await api.DELETE("/v1/projects/{project_id}/join-requests/{user_id}", {
      params: { path: { project_id: projectId, user_id: userId } },
    }),
  );
}
