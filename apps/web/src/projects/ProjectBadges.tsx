import { useQuery } from "@tanstack/react-query";
import { Badge, type BadgeTone } from "@yggdrasil/ui";
import { LockKeyhole, MapPin } from "lucide-react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
} from "react-intl";
import { FullAccessBadges } from "../processors/ProcessorBadges.tsx";
import {
  isVisitor,
  type Project,
  type ProjectStatus,
  projectKeysQuery,
  sitesQuery,
} from "./data.ts";
import { DemoBadge } from "./demo.tsx";

export const statusMessages = defineMessages({
  shell: { id: "projects.status.shell", defaultMessage: "New" },
  keyed: { id: "projects.status.keyed", defaultMessage: "Setting up" },
  active: { id: "projects.status.active", defaultMessage: "Active" },
  "read-only": { id: "projects.status.readOnly", defaultMessage: "Read-only" },
  archived: { id: "projects.status.archived", defaultMessage: "Archived" },
  suspended: { id: "projects.status.suspended", defaultMessage: "Suspended" },
}) satisfies Record<ProjectStatus, MessageDescriptor>;

const statusTones: Record<ProjectStatus, BadgeTone> = {
  shell: "info",
  keyed: "info",
  active: "ok",
  "read-only": "warn",
  archived: "neutral",
  suspended: "error",
};

export const roleMessages = defineMessages({
  admin: { id: "projects.role.admin", defaultMessage: "Admin" },
  annotator: { id: "projects.role.annotator", defaultMessage: "Annotator" },
  viewer: { id: "projects.role.viewer", defaultMessage: "Viewer" },
  visitor: { id: "projects.role.visitor", defaultMessage: "Visitor" },
});

const messages = defineMessages({
  endToEnd: { id: "projects.endToEnd", defaultMessage: "E2E encrypted" },
  serverEncrypted: { id: "projects.serverEncrypted", defaultMessage: "Server encrypted" },
});

const siteMessage = defineMessage<{ site: string }>({
  id: "projects.site",
  defaultMessage: "Site: {site}",
});

export function StatusBadge({
  status,
  guide = "project-status",
}: {
  status: ProjectStatus;
  guide?: string;
}) {
  return (
    <Badge tone={statusTones[status]} data-guide={guide}>
      <FormattedMessage {...statusMessages[status]} />
    </Badge>
  );
}

/** A role name; roles other than the built-in ones show as their ID. */
export function RoleName({ role }: { role: string }) {
  const message = roleMessages[role as keyof typeof roleMessages];
  return message ? <FormattedMessage {...message} /> : role;
}

function SiteBadge({ projectId, siteId }: { projectId: string; siteId: string }) {
  const sites = useQuery(sitesQuery(projectId));
  const name = sites.data?.find((site) => site.id === siteId)?.name;
  return (
    <Badge data-guide="project-site">
      <MapPin aria-hidden />
      {name && <FormattedMessage {...siteMessage} values={{ site: name }} />}
    </Badge>
  );
}

/** The member's site when they belong to one; nothing for a member of every site. */
function SiteBadges({ project }: { project: Project }) {
  const siteId = project.membership?.siteId;
  return siteId ? <SiteBadge projectId={project.id} siteId={siteId} /> : null;
}

/**
 * Whether the project is end-to-end encrypted or open (spec §8): the server's word, or the
 * verified log's when this browser has replayed it and it says open. Both are stored encrypted;
 * an open project's key is also wrapped to the server's escrow key, hence "Server encrypted".
 * Shown only where it is configured (the project's settings) and in the Console: project pages
 * say nothing of it.
 */
export function EncryptionBadge({ project }: { project: Pick<Project, "id" | "open" | "epoch"> }) {
  // Only what this browser already verified: never a fetch, so lists stay cheap.
  const keys = useQuery({ ...projectKeysQuery(project.id), enabled: false });
  // Open or not is chosen with the key: nothing to claim before it exists.
  if (project.epoch === 0) return null;
  const log = keys.data?.log;
  const open = project.open || (!!log && !log.alert && log.open);
  return open ? (
    <Badge data-guide="project-encryption" data-open="true">
      <LockKeyhole aria-hidden />
      <FormattedMessage {...messages.serverEncrypted} />
    </Badge>
  ) : (
    <Badge tone="ok" data-guide="project-encryption" data-open="false">
      <LockKeyhole aria-hidden />
      <FormattedMessage {...messages.endToEnd} />
    </Badge>
  );
}

/**
 * Status, the user's role and site, and its processors with full-project access (spec §8). A
 * demo project says so; its visitors see the status and their role only (spec §9).
 */
export function ProjectBadges({ project }: { project: Project }) {
  const { membership } = project;
  if (isVisitor(project)) {
    return (
      <div className="flex flex-wrap items-center gap-1.5" data-guide="project-badges">
        <StatusBadge status={project.status} />
        <Badge tone="signal" data-guide="project-role">
          <FormattedMessage {...roleMessages.visitor} />
        </Badge>
        <DemoBadge project={project} />
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-guide="project-badges">
      <StatusBadge status={project.status} />
      {membership && (
        <Badge tone="signal" data-guide="project-role">
          <RoleName role={membership.role} />
        </Badge>
      )}
      <SiteBadges project={project} />
      <DemoBadge project={project} />
      {membership && <FullAccessBadges project={project} />}
    </div>
  );
}
