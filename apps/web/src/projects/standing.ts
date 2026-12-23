/**
 * Where the account stands with a project that answered 404: the server says the same of a
 * project that does not exist and of one the account is not in, so what sets an invited account
 * apart is its own list of invitations.
 */
import { queryOptions } from "@tanstack/react-query";
import { ApiError } from "../api/client.ts";
import { invitationsQuery, type Project, readProject } from "./data.ts";
import { type Invitation, WAITING_POLL_MS } from "./InvitationCodes.tsx";

export type Standing =
  /** Invited, waiting for an admin's app to let it in. */
  | { readonly kind: "invited"; readonly invitation: Invitation }
  /** Let in since the 404. */
  | { readonly kind: "member"; readonly project: Project }
  | { readonly kind: "none" };

export const standingQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["me", "standing", projectId],
    queryFn: async ({ client }): Promise<Standing> => {
      const invitations = await client.fetchQuery({ ...invitationsQuery, staleTime: 0 });
      const invitation = invitations.find((each) => each.projectId === projectId);
      if (invitation) return { kind: "invited", invitation };
      // No longer waiting, or let in by the server as it listed the invitations (open projects).
      // Read here, not through the project's own query: the page above would leave this state
      // while that one loads.
      try {
        return { kind: "member", project: await readProject(projectId) };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return { kind: "none" };
        throw error;
      }
    },
    // Checked again on every 404, never answered from an earlier one.
    gcTime: 0,
    refetchInterval: (query) => (query.state.data?.kind === "invited" ? WAITING_POLL_MS : false),
    refetchOnWindowFocus: true,
  });
