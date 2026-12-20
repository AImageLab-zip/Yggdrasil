/**
 * Feedback's API: sending it (any signed-in account) and the console's inbox (superadmins).
 */
import { keepPreviousData, type QueryClient, queryOptions } from "@tanstack/react-query";
import { api, type Schemas, unwrap } from "../api/client.ts";
import type { FeedbackContext, FeedbackItem, FeedbackKind } from "./context.ts";

export type FeedbackStatus = Schemas["FeedbackStatus"];
export type FeedbackFilter = FeedbackStatus | "all";

/** Sends feedback; `expected` (a problem's "what you expected") is left out when empty. */
export async function sendFeedback(
  kind: FeedbackKind,
  text: string,
  expected: string,
  context: FeedbackContext,
): Promise<void> {
  unwrap(
    await api.POST("/v1/feedback", {
      body: { kind, text, context, ...(expected && { expected }) },
    }),
  );
}

/** One page of the inbox, newest first, with the count of open feedback. */
export function feedbackInboxQuery(filter: FeedbackFilter, page: number, size: number) {
  return queryOptions({
    queryKey: ["admin", "feedback", { filter, page, size }],
    queryFn: async () =>
      unwrap(
        await api.GET("/v1/admin/feedback", {
          params: {
            query: {
              offset: page * size,
              limit: size,
              ...(filter !== "all" && { status: filter }),
            },
          },
        }),
      ),
    placeholderData: keepPreviousData,
  });
}

/** The count of open feedback, for the console's nav (polled every minute). */
export const openFeedbackQuery = queryOptions({
  queryKey: ["admin", "feedback", "open"],
  queryFn: async () =>
    unwrap(await api.GET("/v1/admin/feedback", { params: { query: { status: "open", limit: 1 } } }))
      .open,
  refetchInterval: 60_000,
});

export async function updateFeedback(
  queryClient: QueryClient,
  id: string,
  change: { status?: FeedbackStatus; githubIssueUrl?: string },
): Promise<FeedbackItem> {
  const item = unwrap(
    await api.PATCH("/v1/admin/feedback/{feedback_id}", {
      params: { path: { feedback_id: id } },
      body: change,
    }),
  );
  await queryClient.invalidateQueries({ queryKey: ["admin", "feedback"] });
  return item;
}
