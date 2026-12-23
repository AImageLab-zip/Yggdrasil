/**
 * "New project" for an account a superadmin let create its own projects (owner, 19 Dec 2026):
 * a small dialog (title, optional public summary, how many of its projects it has used) whose
 * "Create project" makes the shell (`POST /v1/projects`) and opens its setup. At the limit the
 * action becomes one plain line saying so and whom to ask. Accounts without the right see none
 * of this: the public request form stays their way in. No LLM is involved here.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button, Dialog, Modal, TextArea, TextField } from "@yggdrasil/ui";
import { Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { useOperatorEmail } from "../shell/OperatorContact.tsx";
import { projectsQuery } from "./data.ts";
import { EncryptionChoice, useServerEncryption } from "./EncryptionChoice.tsx";
import type { Encryption } from "./encryption.ts";

type ProjectCreation = Schemas["ProjectCreation"];

const messages = defineMessages({
  newProject: { id: "projects.new", defaultMessage: "New project" },
  title: { id: "projects.new.title", defaultMessage: "Title" },
  titleInvalid: {
    id: "projects.new.titleInvalid",
    defaultMessage: "Give a title of 1 to 200 characters.",
  },
  summary: { id: "projects.new.summary", defaultMessage: "Public summary" },
  summaryHelp: {
    id: "projects.new.summaryHelp",
    defaultMessage: "Optional. Members see it; you can write it later.",
  },
  intro: {
    id: "projects.new.intro",
    defaultMessage: "An empty project with you as its admin. You set it up next.",
  },
  create: { id: "projects.new.create", defaultMessage: "Create project" },
  cancel: { id: "projects.new.cancel", defaultMessage: "Cancel" },
});

const usedMessage = defineMessage<{ created: number; limit: number }>({
  id: "projects.new.used",
  defaultMessage: "{created, number} of {limit, number} projects used",
});

const limitReached = defineMessage<{ created: number; limit: number }>({
  id: "projects.new.limitReached",
  defaultMessage:
    "Limit reached: {created, number} of {limit, number} projects created. For more, ask a superadmin of this installation.",
});

const limitReachedWrite = defineMessage<{ created: number; limit: number; email: string }>({
  id: "projects.new.limitReachedWrite",
  defaultMessage:
    "Limit reached: {created, number} of {limit, number} projects created. For more, write to {email}.",
});

/** The account's right to create projects, from `GET /v1/me`; null without it. */
export function useProjectCreation(): ProjectCreation | null {
  // Read again on each visit: a superadmin may have granted or changed it since sign-in.
  const me = useQuery({ ...meQuery, refetchOnMount: "always" });
  const creation = me.data?.projectCreation;
  // An admin whose second sign-in step nobody vouches for yet creates none until somebody does.
  return creation?.allowed && !me.data?.secondStep?.withheld ? creation : null;
}

export function atLimit(creation: ProjectCreation): boolean {
  return creation.limit !== null && creation.created >= creation.limit;
}

/** "Limit reached: 3 of 3 projects created. For more, write to …": the action's place then. */
export function LimitReached({ creation }: { creation: ProjectCreation }) {
  const intl = useIntl();
  const email = useOperatorEmail();
  const counts = { created: creation.created, limit: creation.limit ?? 0 };
  if (!email) {
    return (
      <p className="max-w-md text-sm text-fg-muted" data-guide="projects-limit">
        {intl.formatMessage(limitReached, counts)}
      </p>
    );
  }
  const [before, after] = intl
    .formatMessage(limitReachedWrite, { ...counts, email: "\u0000" })
    .split("\u0000");
  return (
    <p className="max-w-md text-sm text-fg-muted" data-guide="projects-limit">
      {before}
      <a
        href={`mailto:${email}`}
        className="rounded-control break-all text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
      >
        {email}
      </a>
      {after}
    </p>
  );
}

/**
 * The page's primary "New project", or the limit line once every project the account may create
 * exists. Nothing for an account without the right.
 */
export function NewProjectAction() {
  const creation = useProjectCreation();
  const [open, setOpen] = useState(false);
  if (!creation) return null;
  // An open dialog stays while the count is read again after a refusal: its error says why.
  if (atLimit(creation) && !open) return <LimitReached creation={creation} />;
  return (
    <>
      <Button variant="primary" onPress={() => setOpen(true)} data-guide="projects-new">
        <Plus aria-hidden />
        <FormattedMessage {...messages.newProject} />
      </Button>
      {open && <NewProjectDialog creation={creation} close={() => setOpen(false)} />}
    </>
  );
}

function NewProjectDialog({ creation, close }: { creation: ProjectCreation; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  // Everyone's own project is server-encrypted; a superadmin chooses, as in the console.
  const chooses = !!useQuery(meQuery).data?.isSuperadmin;
  const available = useServerEncryption(chooses);
  const [chosen, setEncryption] = useState<Encryption>("server");
  const encryption = available === false ? "e2e" : chosen;
  const create = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/v1/projects", {
          body: { title: title.trim(), summary: summary.trim(), encryption },
        }),
      ),
    onSuccess: async (project) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: meQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey }),
      ]);
      close();
      await navigate({ to: "/projects/$projectId/setup", params: { projectId: project.id } });
    },
    // A refusal may mean the count changed elsewhere (another tab, a superadmin): read it again,
    // so the dialog's "n of N" and, once closed, the page say what is true.
    onError: () => void queryClient.invalidateQueries({ queryKey: meQuery.queryKey }),
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim()) create.mutate();
  };
  const error = create.error;
  // A refused title is the title field's error; anything else is a line above the buttons.
  const titleRefused =
    error instanceof ApiError &&
    error.slug === "validation" &&
    error.errors.some((problem) => problem.pointer === "/body/title");
  return (
    <Modal isOpen onOpenChange={(isOpen) => !isOpen && close()} data-guide="projects-new-dialog">
      <Dialog title={intl.formatMessage(messages.newProject)}>
        <Form
          onSubmit={onSubmit}
          className="flex flex-col gap-3"
          validationErrors={
            titleRefused ? { title: intl.formatMessage(messages.titleInvalid) } : undefined
          }
        >
          <p className="text-sm">
            <FormattedMessage {...messages.intro} />
          </p>
          <TextField
            name="title"
            label={intl.formatMessage(messages.title)}
            value={title}
            onChange={setTitle}
            isRequired
            maxLength={200}
            autoFocus
            autoComplete="off"
            validate={(value) =>
              value && !value.trim() ? intl.formatMessage(messages.titleInvalid) : null
            }
            data-guide="projects-new-title"
          />
          <TextArea
            name="summary"
            label={intl.formatMessage(messages.summary)}
            description={intl.formatMessage(messages.summaryHelp)}
            value={summary}
            onChange={setSummary}
            maxLength={2000}
            rows={3}
          />
          {chooses && (
            <EncryptionChoice value={encryption} available={available} onChange={setEncryption} />
          )}
          {creation.limit !== null && (
            <p className="text-xs text-fg-muted tabular-nums" data-guide="projects-new-used">
              {intl.formatMessage(usedMessage, {
                created: creation.created,
                limit: creation.limit,
              })}
            </p>
          )}
          {error && !titleRefused && (
            <p role="alert" className="text-sm text-error-fg">
              {errorMessage(intl, error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onPress={close}>
              <FormattedMessage {...messages.cancel} />
            </Button>
            <Button type="submit" variant="primary" isPending={create.isPending}>
              <FormattedMessage {...messages.create} />
            </Button>
          </div>
        </Form>
      </Dialog>
    </Modal>
  );
}
