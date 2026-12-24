import { useQuery } from "@tanstack/react-query";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Schemas } from "../api/client.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { invitationLogQuery } from "./data.ts";
import { KindNote } from "./ProjectBadges.tsx";

const messages = defineMessages({
  safetyCodes: {
    id: "projects.safetyCodes",
    defaultMessage: "If an admin calls, these numbers must match:",
  },
  private: {
    id: "projects.invitationPrivate",
    defaultMessage:
      "The project may contain personal data. By joining, you agree to keep it private.",
  },
  verifyByPhone: { id: "projects.verifyByPhone", defaultMessage: "An admin is calling you?" },
});

/** While a key is awaited, how often the invitations are read again (the admins' app shares it). */
export const WAITING_POLL_MS = 15_000;

export type Invitation = Schemas["PendingMembership"];

type ProjectAdmin = Schemas["ProjectAdmin"];

/**
 * The project safety code of this user's keys and an admin's (specs/ygg1 §15.1): over the root
 * of the project's log, which this browser verifies and pins first, and with the admin's keys as
 * that log names them. A forged history, even one listing the real admin's real keys, gives
 * another code than the admin's app shows (review finding G2-H1).
 */
function SafetyCode({ projectId, admin }: { projectId: string; admin: ProjectAdmin }) {
  const code = useQuery({
    queryKey: [...KEYED, projectId, "safety-code", admin.keys.userId, admin.keys.fingerprint],
    queryFn: async ({ client }) => {
      // A log alert, or a log that does not name this admin, fails here: no code is shown.
      await client.ensureQueryData(invitationLogQuery(projectId));
      return keyWorker().memberSafetyCode(projectId, admin.keys.userId, { admin: true });
    },
    retry: false,
  });
  const intl = useIntl();
  return (
    <li
      className="flex flex-wrap items-baseline gap-x-2 text-xs"
      data-guide="invitation-safety-code"
    >
      <span>{admin.email}</span>
      {code.isError ? (
        <span role="alert" className="text-error-fg">
          {errorMessage(intl, code.error)}
        </span>
      ) : (
        <span className="font-mono" translate="no">
          {code.data ?? "…"}
        </span>
      )}
    </li>
  );
}

/** What encryption the project one waits for has, from its log as this browser verified it. */
export function InvitationEncryption({ invitation }: { invitation: Invitation }) {
  const { data: log } = useQuery(invitationLogQuery(invitation.projectId));
  if (!log || log.alert !== null || log.epoch === 0) return null;
  return <KindNote kind={log.open ? "server" : "e2e"} />;
}

/** What joining agrees to (spec §7), as the invitation's email says it: nothing to tick. */
export function InvitationPrivacy() {
  return (
    <p className="text-sm" data-guide="invitation-private">
      <FormattedMessage {...messages.private} />
    </p>
  );
}

/**
 * The numbers to compare with each admin of a project the user waits for, folded: they matter
 * only when an admin calls.
 */
export function InvitationCodes({ invitation }: { invitation: Invitation }) {
  return (
    <details className="text-xs" data-guide="invitation-codes">
      <summary className="cursor-pointer rounded-control text-fg-muted outline-none select-none hover:text-fg focus-visible:focus-ring">
        <FormattedMessage {...messages.verifyByPhone} />
      </summary>
      <p className="mt-1 text-fg-muted">
        <FormattedMessage {...messages.safetyCodes} />
      </p>
      <ul className="flex flex-col gap-0.5">
        {invitation.admins.map((admin) => (
          <SafetyCode key={admin.keys.userId} projectId={invitation.projectId} admin={admin} />
        ))}
      </ul>
    </details>
  );
}
