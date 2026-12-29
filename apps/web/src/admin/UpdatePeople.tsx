/**
 * The accounts an email about updates goes to, picked one by one or by what a filter shows (spec
 * §13). Who stopped these emails, or has this one, is shown and cannot be ticked; who never asked
 * for them is never picked by "Select all shown", only by themselves or by a button that says so.
 */
import { useQuery } from "@tanstack/react-query";
import { Badge, Button, Checkbox, Select, SelectItem, TextField } from "@yggdrasil/ui";
import { memo, useCallback, useDeferredValue, useMemo, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { Panel, Toolbar } from "./ConsolePage.tsx";
import type { AdminUser } from "./data.ts";
import { Failure } from "./ProjectActions.tsx";
import {
  activeAccountsQuery,
  EVERYBODY,
  KINDS,
  type Kind,
  kindsOf,
  matches,
  nameOf,
  type PeopleFilter,
} from "./updateEmails.ts";

const messages = defineMessages({
  title: { id: "admin.updates.pick.title", defaultMessage: "People" },
  search: { id: "admin.updates.pick.search", defaultMessage: "Search by name or email" },
  kind: { id: "admin.updates.pick.kind", defaultMessage: "Kind" },
  allKinds: { id: "admin.updates.pick.allKinds", defaultMessage: "All accounts" },
  project: { id: "admin.updates.pick.project", defaultMessage: "Project" },
  allProjects: { id: "admin.updates.pick.allProjects", defaultMessage: "All projects" },
  updates: { id: "admin.updates.pick.updates", defaultMessage: "Updates" },
  allUpdates: { id: "admin.updates.pick.allUpdates", defaultMessage: "Any choice" },
  loading: { id: "admin.updates.pick.loading", defaultMessage: "Loading accounts…" },
  none: { id: "admin.updates.pick.none", defaultMessage: "No accounts match." },
  clear: { id: "admin.updates.pick.clear", defaultMessage: "Clear" },
  got: { id: "admin.updates.pick.got", defaultMessage: "Already got this email" },
  more: { id: "admin.updates.pick.more", defaultMessage: "Show more" },
});

const kindMessages = defineMessages({
  superadmin: { id: "admin.updates.kind.superadmin", defaultMessage: "Superadmin" },
  admin: { id: "admin.updates.kind.admin", defaultMessage: "Project admin" },
  annotator: { id: "admin.updates.kind.annotator", defaultMessage: "Annotator" },
  viewer: { id: "admin.updates.kind.viewer", defaultMessage: "Viewer" },
  demo: { id: "admin.updates.kind.demo", defaultMessage: "Demo account" },
}) satisfies Record<Kind, MessageDescriptor>;

const kindFilterMessages = defineMessages({
  superadmin: { id: "admin.updates.kinds.superadmin", defaultMessage: "Superadmins" },
  admin: { id: "admin.updates.kinds.admin", defaultMessage: "Project admins" },
  annotator: { id: "admin.updates.kinds.annotator", defaultMessage: "Annotators" },
  viewer: { id: "admin.updates.kinds.viewer", defaultMessage: "Viewers" },
  demo: { id: "admin.updates.kinds.demo", defaultMessage: "Demo accounts" },
}) satisfies Record<Kind, MessageDescriptor>;

type Choice = AdminUser["updates"];
const CHOICES: readonly Choice[] = ["asked", "none", "stopped"];
const choiceMessages = defineMessages({
  asked: { id: "admin.updates.choice.asked", defaultMessage: "Asked for updates" },
  none: { id: "admin.updates.choice.none", defaultMessage: "Did not ask for updates" },
  stopped: { id: "admin.updates.choice.stopped", defaultMessage: "Unsubscribed" },
}) satisfies Record<Choice, MessageDescriptor>;

const selectedMessage = defineMessage<{ count: number }>({
  id: "admin.updates.pick.selected",
  defaultMessage: "{count, number} selected",
});
const shownMessage = defineMessage<{ count: number }>({
  id: "admin.updates.pick.shown",
  defaultMessage: "{count, plural, one {# account} other {# accounts}}",
});
const selectShown = defineMessage<{ count: number }>({
  id: "admin.updates.pick.selectShown",
  defaultMessage: "Select all shown ({count, number})",
});
const selectUnasked = defineMessage<{ count: number }>({
  id: "admin.updates.pick.selectUnasked",
  defaultMessage: "Also select {count, number} who did not ask",
});
const andMore = defineMessage<{ projects: string; count: number }>({
  id: "admin.updates.pick.andMore",
  defaultMessage: "{projects} and {count, number} more",
});

/** Rows drawn at first and added by "Show more". */
const ROWS = 200;
const PROJECTS_NAMED = 2;

/** The mark of a person who never asked for these emails. */
export function UnaskedBadge() {
  return (
    <Badge data-guide="update-unasked">
      <FormattedMessage {...choiceMessages.none} />
    </Badge>
  );
}

/** A name over its email, or the email alone. */
export function PersonName({ person }: { person: Pick<AdminUser, "email" | "profile"> }) {
  const name = nameOf(person);
  return (
    <span className="flex min-w-0 flex-col">
      {name && <span className="font-medium wrap-anywhere">{name}</span>}
      <span className={name ? "text-xs wrap-anywhere text-fg-muted" : "font-medium wrap-anywhere"}>
        {person.email}
      </span>
    </span>
  );
}

export function UpdatePeople({
  picked,
  got,
  onChange,
}: {
  /** The IDs of the accounts picked, all of which can be. */
  picked: ReadonlySet<string>;
  /** Those that have this very email already. */
  got: ReadonlySet<string>;
  onChange: (change: (picked: ReadonlySet<string>) => Iterable<string>) => void;
}) {
  const intl = useIntl();
  const accounts = useQuery(activeAccountsQuery);
  const [filter, setFilter] = useState<PeopleFilter>(EVERYBODY);
  const [rows, setRows] = useState(ROWS);
  const narrow = (change: Partial<PeopleFilter>) => {
    setFilter({ ...filter, ...change });
    setRows(ROWS);
  };
  const settled = useDeferredValue(filter);
  const all = accounts.data;
  const shown = useMemo(() => (all ?? []).filter((user) => matches(user, settled)), [all, settled]);
  const projects = useMemo(() => {
    const titles = new Map((all ?? []).flatMap((u) => u.projects.map((p) => [p.id, p.title])));
    return [...titles].sort(([, a], [, b]) => a.localeCompare(b));
  }, [all]);
  const addable = (choice: Choice) =>
    shown
      .filter((user) => user.updates === choice && !got.has(user.id) && !picked.has(user.id))
      .map((user) => user.id);
  const asked = addable("asked");
  const unasked = addable("none");
  const add = (ids: string[]) => onChange((now) => [...now, ...ids]);
  const toggle = useCallback(
    (id: string, on: boolean) =>
      onChange((now) => (on ? [...now, id] : [...now].filter((other) => other !== id))),
    [onChange],
  );

  return (
    <Panel
      title={<FormattedMessage {...messages.title} />}
      labelledBy="update-people"
      className="shrink-0"
      bodyClassName="flex flex-col"
      guide="console-update-people"
      actions={
        <>
          <span
            role="status"
            className="text-sm tabular-nums"
            data-guide="console-update-people-count"
          >
            {intl.formatMessage(selectedMessage, { count: picked.size })}
          </span>
          <Button
            variant="ghost"
            onPress={() => onChange(() => [])}
            isDisabled={picked.size === 0}
            data-guide="console-update-people-clear"
          >
            <FormattedMessage {...messages.clear} />
          </Button>
        </>
      }
    >
      <Toolbar className="p-3">
        <TextField
          label={intl.formatMessage(messages.search)}
          value={filter.text}
          onChange={(text) => narrow({ text })}
          type="search"
          className="w-full sm:w-64"
          data-guide="console-update-people-search"
        />
        <Select
          label={intl.formatMessage(messages.kind)}
          value={filter.kind}
          onChange={(key) => narrow({ kind: (key ?? "all") as Kind | "all" })}
          className="min-w-32 flex-1 sm:w-44 sm:flex-none"
          data-guide="console-update-people-kind"
        >
          <SelectItem id="all">{intl.formatMessage(messages.allKinds)}</SelectItem>
          {KINDS.map((kind) => (
            <SelectItem key={kind} id={kind}>
              {intl.formatMessage(kindFilterMessages[kind])}
            </SelectItem>
          ))}
        </Select>
        <Select
          label={intl.formatMessage(messages.project)}
          value={filter.project}
          onChange={(key) => narrow({ project: String(key ?? "all") })}
          className="min-w-32 flex-1 sm:w-52 sm:flex-none"
          data-guide="console-update-people-project"
        >
          <SelectItem id="all">{intl.formatMessage(messages.allProjects)}</SelectItem>
          {projects.map(([id, title]) => (
            <SelectItem key={id} id={id} textValue={title}>
              {title}
            </SelectItem>
          ))}
        </Select>
        <Select
          label={intl.formatMessage(messages.updates)}
          value={filter.updates}
          onChange={(key) => narrow({ updates: (key ?? "all") as Choice | "all" })}
          className="w-full sm:w-56"
          data-guide="console-update-people-choice"
        >
          <SelectItem id="all">{intl.formatMessage(messages.allUpdates)}</SelectItem>
          {CHOICES.map((choice) => (
            <SelectItem key={choice} id={choice}>
              {intl.formatMessage(choiceMessages[choice])}
            </SelectItem>
          ))}
        </Select>
      </Toolbar>
      {accounts.isPending && (
        <p role="status" className="px-3 pb-3 text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {accounts.error && (
        <div className="px-3 pb-3">
          <Failure error={accounts.error} />
        </div>
      )}
      {all && (
        <>
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 pb-3">
            <Button
              onPress={() => add(asked)}
              isDisabled={asked.length === 0}
              data-guide="console-update-people-all"
            >
              {intl.formatMessage(selectShown, { count: asked.length })}
            </Button>
            {unasked.length > 0 && (
              <Button
                variant="ghost"
                onPress={() => add(unasked)}
                data-guide="console-update-people-unasked"
              >
                {intl.formatMessage(selectUnasked, { count: unasked.length })}
              </Button>
            )}
            <span role="status" className="ms-auto text-xs text-fg-muted tabular-nums">
              {intl.formatMessage(shownMessage, { count: shown.length })}
            </span>
          </div>
          <div className="max-h-96 overflow-auto" data-guide="console-update-people-list">
            {shown.length === 0 ? (
              <p className="p-4 text-center text-sm text-fg-muted">
                <FormattedMessage {...messages.none} />
              </p>
            ) : (
              <ul aria-labelledby="update-people">
                {shown.slice(0, rows).map((user) => (
                  <Person
                    key={user.id}
                    user={user}
                    picked={picked.has(user.id)}
                    got={got.has(user.id)}
                    toggle={toggle}
                  />
                ))}
              </ul>
            )}
            {shown.length > rows && (
              <Button className="m-3" onPress={() => setRows(rows + ROWS)}>
                <FormattedMessage {...messages.more} />
              </Button>
            )}
          </div>
        </>
      )}
    </Panel>
  );
}

const Person = memo(function Person({
  user,
  picked,
  got,
  toggle,
}: {
  user: AdminUser;
  picked: boolean;
  got: boolean;
  toggle: (id: string, on: boolean) => void;
}) {
  const intl = useIntl();
  const closed = got || user.updates === "stopped";
  const titles = user.projects.map((project) => project.title);
  const named = titles.slice(0, PROJECTS_NAMED).join(", ");
  const about = `update-person-${user.id}`;
  return (
    <li
      className="flex flex-col gap-x-4 gap-y-1 border-b border-line px-3 py-2 last:border-0 sm:grid sm:grid-cols-[minmax(0,5fr)_minmax(0,5fr)_minmax(0,3fr)] sm:items-center"
      data-guide="console-update-person"
    >
      <Checkbox
        isSelected={picked}
        isDisabled={closed}
        onChange={(on) => toggle(user.id, on)}
        aria-describedby={about}
        className="min-w-0"
      >
        <PersonName person={user} />
      </Checkbox>
      <div id={about} className="ps-6 text-xs text-fg-muted sm:contents">
        <div className="flex min-w-0 flex-col">
          <span className="text-fg">
            {kindsOf(user)
              .map((kind) => intl.formatMessage(kindMessages[kind]))
              .join(" · ")}
          </span>
          <span className="wrap-anywhere">
            {titles.length > PROJECTS_NAMED
              ? intl.formatMessage(andMore, {
                  projects: named,
                  count: titles.length - PROJECTS_NAMED,
                })
              : named}
          </span>
        </div>
        <div className="max-sm:mt-1">
          {got ? (
            <FormattedMessage {...messages.got} />
          ) : user.updates === "none" ? (
            <UnaskedBadge />
          ) : (
            <FormattedMessage {...choiceMessages[user.updates]} />
          )}
        </div>
      </div>
    </li>
  );
});
