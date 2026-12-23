/**
 * A project's people, for its admins: who has access, with what role, sites and permissions, in
 * one table, what needs the admin (a changed key to confirm) above it, and inviting in the side
 * panel. Tabs keep the readers of assigned and split tasks and a demo project's requests to join.
 * The tab is in the URL (`view`). No access history: records stay out of the UI (Console only).
 */
import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import {
  Badge,
  Button,
  cn,
  Dialog,
  Modal,
  PageHeader,
  Tab,
  TabList,
  TabPanel,
  Tabs,
} from "@yggdrasil/ui";
import { useMediaQuery } from "@yggdrasil/viewer-shell";
import { ListChecks, UserPlus, UserRoundPlus, Users } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { soleAdminOf } from "../keys/soleAdmin.ts";
import { Failure, InviteForm } from "../people/dialogs.tsx";
import { messages } from "../people/messages.ts";
import {
  ActivationNotice,
  JoinRequests,
  PeopleBoard,
  Readers,
  RolesLegend,
  useCurrentMembers,
  useKeysAndShares,
} from "../people/panels.tsx";
import { PEOPLE_VIEWS, type PeopleView } from "../people/search.ts";
import { isVisitor, type Project, projectQuery } from "../projects/data.ts";
import { joinRequestsQuery } from "../projects/demo.tsx";
import { useEncryption, waitsForPeople } from "../projects/encryption.ts";
import { KeyNotice } from "../projects/KeyNotice.tsx";
import type { Member } from "../projects/members.ts";
import { StatusBadge } from "../projects/ProjectBadges.tsx";
import {
  ProjectRestricted,
  ProjectUnavailable,
  projectUnavailable,
} from "../projects/ProjectState.tsx";
import { adminsQuery } from "../projects/trust.ts";

const soleMessages = defineMessages({
  text: {
    id: "people.soleAdmin",
    defaultMessage:
      "You are this project's only admin. If you lose your devices, nobody can manage it: add a second admin.",
  },
  action: { id: "people.soleAdminAction", defaultMessage: "Invite an admin" },
});

/**
 * Ahead of a lost device: the signed-in admin is an end-to-end encrypted project's only one (as
 * Security warns). Where the server holds the key it lets them back in.
 */
function SoleAdminNotice({
  project,
  members,
  onInvite,
}: {
  project: Project;
  members: readonly Member[] | undefined;
  onInvite: () => void;
}) {
  const me = useQuery(meQuery);
  const waits = waitsForPeople(useEncryption(project));
  if (!waits || !me.data || soleAdminOf(me.data.id, [project], () => members).length === 0)
    return null;
  return (
    <div
      role="note"
      className="flex flex-wrap items-center gap-3 rounded-panel border border-warn/40 bg-warn/10 p-3 text-sm text-warn-fg"
      data-guide="people-sole-admin"
    >
      <p className="min-w-0 flex-1">
        <FormattedMessage {...soleMessages.text} />
      </p>
      <Button onPress={onInvite}>
        <UserPlus aria-hidden />
        <FormattedMessage {...soleMessages.action} />
      </Button>
    </div>
  );
}

const route = getRouteApi("/app/keys/projects/$projectId/people");

/** Wide enough for the side panel next to the table; narrower, inviting opens a dialog. */
const WIDE_QUERY = "(min-width: 90rem)";

const panel = "min-h-0 overflow-auto rounded-panel border border-line bg-surface p-4";

function RequestsCount({ projectId }: { projectId: string }) {
  const requests = useQuery(joinRequestsQuery(projectId));
  const count = requests.data?.length ?? 0;
  if (count === 0) return null;
  return <Badge tone="warn">{count}</Badge>;
}

function Board({ project }: { project: Project }) {
  const intl = useIntl();
  const projectId = project.id;
  const search = route.useSearch();
  const navigate = route.useNavigate();
  // A view this project has no tab for (requests outside demo projects) is the people table.
  const view: PeopleView =
    search.view && (search.view !== "requests" || project.demo) ? search.view : "people";
  const [inviting, setInviting] = useState(false);
  const members = useCurrentMembers(projectId);
  const { keys, error } = useKeysAndShares(projectId);
  const current = members.current;
  const show = (next: PeopleView) =>
    void navigate({
      search: (previous) => ({ ...previous, view: next === "people" ? undefined : next }),
      // A tab is not a page: arrow keys through the tabs must not fill the history.
      replace: true,
    });
  const wide = useMediaQuery(WIDE_QUERY);
  const inviteForm = <InviteForm project={project} onDone={() => setInviting(false)} />;
  const invite = () => {
    show("people");
    setInviting(true);
  };
  return (
    <>
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        subtitle={
          <div className="flex min-w-0 items-center gap-2">
            <span className="wrap-break-word">{project.title}</span>
            <StatusBadge status={project.status} />
          </div>
        }
        actions={
          <Button
            variant="primary"
            onPress={invite}
            isDisabled={inviting && view === "people"}
            data-guide="members-invite"
          >
            <UserPlus aria-hidden />
            <FormattedMessage {...messages.invitePeople} />
          </Button>
        }
      />
      <KeyNotice projectId={projectId} keys={keys.data} />
      <SoleAdminNotice project={project} members={current} onInvite={invite} />
      <Failure error={error ?? members.error} />
      <Tabs
        selectedKey={view}
        onSelectionChange={(key) => {
          const next = PEOPLE_VIEWS.find((v) => v === key);
          if (next) show(next);
        }}
        className="min-h-0 flex-1"
      >
        <TabList aria-label={intl.formatMessage(messages.views)} data-guide="members-views">
          <Tab id="people" data-guide="members-view-people">
            <Users aria-hidden />
            <FormattedMessage {...messages.viewPeople} />
            {current && (
              <span className="text-xs text-fg-muted tabular-nums">{current.length}</span>
            )}
          </Tab>
          <Tab id="readers" data-guide="members-view-readers">
            <ListChecks aria-hidden />
            <FormattedMessage {...messages.viewReaders} />
          </Tab>
          {project.demo && (
            <Tab id="requests" data-guide="members-view-requests">
              <UserRoundPlus aria-hidden />
              <FormattedMessage {...messages.viewRequests} />
              <RequestsCount projectId={projectId} />
            </Tab>
          )}
        </TabList>
        <TabPanel
          id="people"
          className="grid min-h-0 flex-1 gap-4 pt-4 pb-0 min-[90rem]:grid-cols-[minmax(0,1fr)_22rem]"
        >
          <div className="flex min-h-0 min-w-0 flex-col gap-3">
            {current && <ActivationNotice project={project} members={current} />}
            {!current && !members.isError && (
              <p role="status" className="text-sm text-fg-muted">
                {intl.formatMessage(messages.loading)}
              </p>
            )}
            {current && <PeopleBoard project={project} members={current} keys={keys.data} scroll />}
          </div>
          {wide && (
            <aside
              className={cn(panel, "self-start max-h-full")}
              aria-label={intl.formatMessage(
                inviting ? messages.invitePeople : messages.rolesTitle,
              )}
            >
              {inviting ? (
                <div className="flex flex-col gap-3">
                  <h2 className="text-sm font-semibold">
                    <FormattedMessage {...messages.invitePeople} />
                  </h2>
                  {inviteForm}
                </div>
              ) : (
                <RolesLegend />
              )}
            </aside>
          )}
          {!wide && (
            <Modal isOpen={inviting} onOpenChange={(open) => !open && setInviting(false)}>
              <Dialog title={intl.formatMessage(messages.invitePeople)}>{inviteForm}</Dialog>
            </Modal>
          )}
        </TabPanel>
        <TabPanel id="readers" className={cn(panel, "mt-4 flex-1 py-4")}>
          {current && <Readers project={project} members={current} />}
        </TabPanel>
        {project.demo && (
          <TabPanel id="requests" className="min-h-0 flex-1 overflow-auto pt-4 pb-0">
            <JoinRequests project={project} />
          </TabPanel>
        )}
      </Tabs>
    </>
  );
}

/**
 * People for a member who is not an admin: who the admins are (any member may list them), so
 * that they know whom to ask; the people table stays the admins'.
 */
function AdminsOnly({ project }: { project: Project }) {
  const admins = useQuery(adminsQuery(project.id));
  return (
    <>
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        subtitle={<FormattedMessage {...messages.adminsText} />}
      />
      <section className={cn(panel, "flex flex-col gap-2")} data-guide="members-admins">
        <h2 className="text-sm font-semibold">
          <FormattedMessage {...messages.adminsTitle} />
        </h2>
        <Failure error={admins.error} />
        {admins.data && (
          <ul className="flex flex-col gap-1 text-sm">
            {admins.data.map((admin) => (
              <li key={admin.keys.userId}>
                <a
                  href={`mailto:${admin.email}`}
                  className="rounded-control underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                >
                  {admin.email}
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** A project's people, for its admins: invite, roles, permissions and sites, removal, access. */
export function PeoplePage() {
  usePageGuide(TOURS.members);
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  const manages = !!project.data?.membership?.permissions.includes("members.manage");

  if (projectUnavailable(project.error)) {
    return <ProjectUnavailable projectId={projectId} error={project.error} />;
  }
  if (project.isError) return <Failure error={project.error} />;
  if (!project.data) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return (
    <div className="mx-auto flex w-full frame:h-full max-w-[110rem] flex-col gap-4">
      {manages ? (
        <Board project={project.data} />
      ) : // A demo project's visitor sees nothing of its members, admins included (spec §9).
      isVisitor(project.data) ? (
        <ProjectRestricted
          projectId={projectId}
          title={<FormattedMessage {...messages.title} />}
          project={project.data}
        />
      ) : (
        <AdminsOnly project={project.data} />
      )}
    </div>
  );
}
