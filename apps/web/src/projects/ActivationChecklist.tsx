/**
 * What the project's setup still needs (spec §8, §11), as a checklist on the project home and on
 * the pages that wait for it: a site and the first published manifest, and, in an end-to-end
 * encrypted project only, its key and a second admin holding it; each with its state and the step
 * that does it.
 *
 * A server-encrypted project is active from its creation, an end-to-end encrypted one once two
 * admins hold the key (architecture §4), which can be before the first manifest is published: the
 * setup is finished only then, so the checklist shows until both are done.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, Circle } from "lucide-react";
import type { ReactNode } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import type { StepId } from "../wizard/steps.ts";
import { type Project, sitesQuery } from "./data.ts";
import { useEncryption, waitsForPeople } from "./encryption.ts";
import { needsSetup } from "./home.ts";
import { membersQuery } from "./members.ts";

const messages = defineMessages({
  title: { id: "activation.setupTitle", defaultMessage: "To finish setting up" },
  text: {
    id: "activation.text",
    defaultMessage: "Active once two admins have access.",
  },
  textActive: {
    id: "activation.textActive",
    defaultMessage: "Active. People can work once the first version is published.",
  },
  manifest: { id: "activation.manifest", defaultMessage: "Manifest published" },
  manifestTodo: { id: "activation.manifestTodo", defaultMessage: "Review and publish" },
  site: { id: "activation.site", defaultMessage: "At least one site" },
  siteTodo: { id: "activation.siteTodo", defaultMessage: "Add a site" },
  keys: { id: "activation.keys", defaultMessage: "Encryption turned on" },
  keysTodo: { id: "activation.keysTodo", defaultMessage: "Record the declarations" },
  admin: { id: "activation.admin", defaultMessage: "A second admin has access" },
  adminTodo: { id: "activation.adminTodo", defaultMessage: "Invite a second admin" },
  done: { id: "activation.done", defaultMessage: "Done" },
  todo: { id: "activation.todo", defaultMessage: "To do" },
});

const holdingMessage = defineMessage<{ holding: number }>({
  id: "activation.holding",
  defaultMessage:
    "{holding, plural, =0 {No admin holds it yet} one {# admin holds it} other {# admins hold it}}",
});

/** One thing the setup needs. */
export interface SetupItem {
  readonly id: "site" | "keys" | "admin" | "manifest";
  readonly done: boolean;
  /** The wizard step that does it. */
  readonly step: StepId;
}

/**
 * The setup's items in the wizard's order, and how many admins hold the key (when the reader
 * may list members). Sites are asked of the server; nothing else is.
 */
export function useSetupItems(project: Project): {
  items: SetupItem[];
  holding: number | null;
} {
  const canManage = !!project.membership?.permissions.includes("members.manage");
  const sites = useQuery({ ...sitesQuery(project.id), enabled: needsSetup(project) });
  const members = useQuery({
    ...membersQuery(project.id),
    enabled: canManage && needsSetup(project),
  });
  const active = project.status === "active";
  const encryption = useEncryption(project);
  const items: SetupItem[] = [
    { id: "site", done: !!sites.data?.length, step: "basics" },
    ...(waitsForPeople(encryption)
      ? ([
          { id: "keys", done: project.epoch > 0, step: "keys" },
          { id: "admin", done: active, step: "members" },
        ] as const)
      : []),
    { id: "manifest", done: (project.manifestVersion ?? 0) > 0, step: "review" },
  ];
  const holding = members.data
    ? members.data.filter((m) => m.role === "admin" && m.state === "active").length
    : null;
  return { items, holding };
}

/** The first step the setup still needs, if any. */
export function firstOpenStep(items: readonly SetupItem[]): StepId | undefined {
  return items.find((item) => !item.done)?.step;
}

const LABELS: Record<SetupItem["id"], { label: MessageDescriptor; todo: MessageDescriptor }> = {
  site: { label: messages.site, todo: messages.siteTodo },
  keys: { label: messages.keys, todo: messages.keysTodo },
  admin: { label: messages.admin, todo: messages.adminTodo },
  manifest: { label: messages.manifest, todo: messages.manifestTodo },
};

function Item({
  done,
  label,
  detail,
  link,
  guide,
}: {
  done: boolean;
  label: ReactNode;
  detail?: ReactNode;
  link?: ReactNode;
  guide: string;
}) {
  const intl = useIntl();
  const Icon = done ? CheckCircle2 : Circle;
  return (
    <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm" data-guide={guide}>
      <Icon aria-hidden className={done ? "size-4 text-ok-fg" : "size-4 text-fg-muted"} />
      <span className="sr-only">{intl.formatMessage(done ? messages.done : messages.todo)}</span>
      <span className={done ? "text-fg-muted" : "font-medium"}>{label}</span>
      {detail && <span className="text-fg-muted">{detail}</span>}
      {!done && link}
    </li>
  );
}

/** The checklist, while the project needs its setup; nothing after. */
export function ActivationChecklist({
  project,
  heading = 2,
}: {
  project: Project;
  /** The heading level of its title. */
  heading?: 2 | 3;
}) {
  const canSetUp = !!project.membership?.permissions.includes("manifest.edit");
  const { items, holding } = useSetupItems(project);
  if (!needsSetup(project)) return null;
  const Heading = heading === 2 ? "h2" : "h3";
  const step = (to: StepId, label: ReactNode) =>
    canSetUp ? (
      <Link
        to="/projects/$projectId/setup"
        params={{ projectId: project.id }}
        search={{ step: to }}
        className="rounded-control underline outline-none focus-visible:focus-ring"
      >
        {label}
      </Link>
    ) : undefined;
  const text =
    project.status === "active" || project.encryption === "server"
      ? messages.textActive
      : messages.text;
  return (
    <section
      className="flex flex-col gap-2 rounded-panel border border-warn/40 bg-warn/10 p-4"
      aria-labelledby="activation-title"
      data-guide="activation-checklist"
    >
      <Heading id="activation-title" className="text-sm font-semibold">
        <FormattedMessage {...messages.title} />
      </Heading>
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...text} />
      </p>
      <ul className="flex flex-col gap-1.5">
        {items.map((item) => (
          <Item
            key={item.id}
            guide={`activation-${item.id}`}
            done={item.done}
            label={<FormattedMessage {...LABELS[item.id].label} />}
            detail={
              item.id === "admin" && holding !== null && project.epoch > 0 ? (
                <FormattedMessage {...holdingMessage} values={{ holding }} />
              ) : undefined
            }
            link={step(item.step, <FormattedMessage {...LABELS[item.id].todo} />)}
          />
        ))}
      </ul>
    </section>
  );
}
