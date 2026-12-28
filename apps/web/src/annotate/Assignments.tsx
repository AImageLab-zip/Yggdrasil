/**
 * Task assignments, on the Members page: for each task of the published manifest that
 * only assigned members annotate (`assignment: "assigned"`), the annotators an admin assigns.
 * A change is sent as soon as it is made (no Save button); a failed one is shown and the boxes
 * return to what the server holds.
 */
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Manifest, Task } from "@yggdrasil/specs";
import { Checkbox, CheckboxGroup } from "@yggdrasil/ui";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import type { Project } from "../projects/data.ts";
import type { Member } from "../projects/members.ts";
import { manifestQuery } from "../projects/published.ts";

export type Assignment = Schemas["Assignment"];

/** The members assigned to each task. */
export const assignmentsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["projects", projectId, "assignments"],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/projects/{project_id}/assignments", {
          params: { path: { project_id: projectId } },
        }),
      ).items,
  });

export async function setAssignment(
  projectId: string,
  taskId: string,
  userIds: readonly string[],
): Promise<Assignment> {
  return unwrap(
    await api.PUT("/v1/projects/{project_id}/assignments/{task_id}", {
      params: { path: { project_id: projectId, task_id: taskId } },
      body: { userIds: [...userIds] },
    }),
  );
}

const messages = defineMessages({
  title: { id: "assignments.title", defaultMessage: "Task assignments" },
  intro: {
    id: "assignments.intro",
    defaultMessage: "Only the people assigned annotate these tasks.",
  },
  noAnnotators: {
    id: "assignments.noAnnotators",
    defaultMessage: "No annotators yet.",
  },
  areaAdmins: {
    id: "assignments.areaAdmins",
    defaultMessage: "Nobody yet: the project's admins draw the areas.",
  },
  saving: { id: "assignments.saving", defaultMessage: "Saving…" },
});

const readersMessage = defineMessage<{ readers: number }>({
  id: "assignments.readers",
  defaultMessage: "{readers, plural, one {# reader per item} other {# readers per item}}",
});

/** Whether a member may annotate (an admin, or an annotator), and is still a member. */
function annotates(member: Member): boolean {
  return member.state !== "removed" && (member.role === "admin" || member.role === "annotator");
}

function TaskAssignment({
  projectId,
  task,
  annotators,
  assigned,
  drawsArea,
}: {
  projectId: string;
  task: Task;
  /** It draws the area another task is annotated in (`within`). */
  drawsArea: boolean;
  annotators: readonly Member[];
  assigned: readonly string[];
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (userIds: string[]) => setAssignment(projectId, task.id, userIds),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: assignmentsQuery(projectId).queryKey }),
  });
  const value = change.isPending && change.variables ? change.variables : [...assigned];
  const name = typeof task.name === "string" ? task.name : task.id;
  return (
    <div className="flex flex-col gap-1" data-guide="assignment-task" data-task={task.id}>
      <CheckboxGroup
        label={name}
        description={
          drawsArea && value.length === 0
            ? intl.formatMessage(messages.areaAdmins)
            : intl.formatMessage(readersMessage, { readers: task.readers ?? 1 })
        }
        value={value}
        onChange={(userIds) => change.mutate(userIds)}
      >
        {annotators.map((member) => (
          <Checkbox key={member.userId} value={member.userId}>
            {member.email}
          </Checkbox>
        ))}
      </CheckboxGroup>
      {change.isPending && (
        <p role="status" className="text-xs text-fg-muted">
          <FormattedMessage {...messages.saving} />
        </p>
      )}
      {change.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </div>
  );
}

/** The assignments of the published manifest's assigned tasks; nothing when it has none. */
export function TaskAssignments({
  project,
  members,
}: {
  project: Project;
  members: readonly Member[];
}) {
  const intl = useIntl();
  const version = project.manifestVersion ?? 0;
  const manifest = useQuery({ ...manifestQuery(project.id, version), enabled: version > 0 });
  const assignments = useQuery({ ...assignmentsQuery(project.id), enabled: version > 0 });
  const parsed = manifest.data?.manifest
    ? (JSON.parse(manifest.data.manifest) as Partial<Manifest>)
    : undefined;
  const tasks = (parsed?.tasks ?? []).filter((task) => task.assignment === "assigned");
  if (tasks.length === 0 || !assignments.data) return null;
  const annotators = members.filter(annotates);
  const byTask = new Map(assignments.data.map((entry) => [entry.task, entry.userIds]));
  return (
    <section className="flex flex-col gap-3" data-guide="assignments">
      <div className="flex flex-col gap-1">
        <h2 className="text-sm font-semibold">{intl.formatMessage(messages.title)}</h2>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.intro} />
        </p>
      </div>
      {annotators.length === 0 ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noAnnotators} />
        </p>
      ) : (
        tasks.map((task) => (
          <TaskAssignment
            key={task.id}
            projectId={project.id}
            task={task}
            annotators={annotators}
            assigned={byTask.get(task.id) ?? []}
            drawsArea={parsed?.tasks?.some(({ within }) => within === task.id) ?? false}
          />
        ))
      )}
    </section>
  );
}
