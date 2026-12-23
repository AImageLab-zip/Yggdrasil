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
import { isVisitor, type Project, type ProjectStatus, sitesQuery } from "./data.ts";
import { DemoBadge } from "./demo.tsx";
import { type Encryption, useVerifiedEncryption } from "./encryption.ts";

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

/** The badge of a kind: both store files encrypted, hence both locks are closed. */
function KindBadge({ kind }: { kind: Encryption }) {
  const server = kind === "server";
  return (
    <Badge
      tone={server ? "neutral" : "ok"}
      data-guide="project-encryption"
      data-open={server ? "true" : "false"}
    >
      <LockKeyhole aria-hidden />
      <FormattedMessage {...(server ? messages.serverEncrypted : messages.endToEnd)} />
    </Badge>
  );
}

/** What a kind means, in one sentence: the same words wherever a member reads it. */
export const encryptionSentences = defineMessages({
  server: {
    id: "projects.encryption.server",
    defaultMessage:
      "Files are stored encrypted. This server holds the key, so its operator can read them.",
  },
  e2e: {
    id: "projects.encryption.e2e",
    defaultMessage:
      "Only members' devices can read the files. The operator cannot, and cannot recover them.",
  },
}) satisfies Record<Encryption, MessageDescriptor>;

/**
 * A project's encryption for its members: from the log this browser verified, never the server's
 * word (spec §8), so nothing until it is read. `project` reads it where the page has not.
 */
export function EncryptionBadge({ project }: { project: Pick<Project, "id" | "epoch"> }) {
  const kind = useVerifiedEncryption(project);
  return kind && <KindBadge kind={kind} />;
}

/** The badge as the Console shows it, whose superadmin reads no log: what the server says. */
export function ConsoleEncryptionBadge({ project }: { project: Pick<Project, "encryption"> }) {
  return <KindBadge kind={project.encryption} />;
}

/** The badge with its sentence. A project without a key shows what it was created as. */
export function EncryptionNote({
  project,
}: {
  project: Pick<Project, "id" | "epoch" | "encryption">;
}) {
  const verified = useVerifiedEncryption(project);
  const kind = project.epoch === 0 ? project.encryption : verified;
  return kind && <KindNote kind={kind} />;
}

/** The badge and the sentence of `kind`. */
export function KindNote({ kind }: { kind: Encryption }) {
  return (
    <div
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-muted"
      data-guide="project-encryption-note"
    >
      <KindBadge kind={kind} />
      <p className="min-w-0">
        <FormattedMessage {...encryptionSentences[kind]} />
      </p>
    </div>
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
        <Badge data-guide="project-role">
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
        <Badge data-guide="project-role">
          <RoleName role={membership.role} />
        </Badge>
      )}
      <SiteBadges project={project} />
      <DemoBadge project={project} />
      {membership && <FullAccessBadges project={project} />}
    </div>
  );
}
