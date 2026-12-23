import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { ToastRegion } from "@yggdrasil/ui";
import { useEffect, useState } from "react";
import { I18nProvider } from "react-aria-components";
import { IntlProvider } from "react-intl";
import { type Me, sessionEvents } from "./api/client.ts";
import { followSessionHint, meQuery, noteSessionEnded } from "./auth/session.ts";
import { followLocks, keepsWorkBeforeLock, lockKeys } from "./crypto/keys.ts";
import { FORMAT_LOCALES, useLocale, useMessages } from "./i18n/index.ts";
import { LocaleSync } from "./i18n/LocaleSwitch.tsx";
import { createAppRouter } from "./router.tsx";
import { toasts } from "./toasts.ts";

export function App() {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          // 401s are handled by the API client; other errors are shown, not retried blindly.
          queries: { retry: false, refetchOnWindowFocus: false },
        },
      }),
  );
  const [router] = useState(() => createAppRouter(queryClient));
  const locale = useLocale();
  const messages = useMessages(locale);

  useEffect(() => {
    // The session ended under a signed-in page: drop everything and let the route guard send
    // the user to sign-in. On a cold start nobody is signed in yet and the guard handles it.
    // Locking first keeps the work on screen in its device drafts.
    const onEnded = async (byOperator: boolean) => {
      const keptWork = keepsWorkBeforeLock();
      // An operator's end is told even on a cold start (the browser still had the session),
      // before the sign-in page can appear.
      if (byOperator) noteSessionEnded(keptWork, true);
      await lockKeys(queryClient, "sign-out").catch(() => {});
      if (!queryClient.getQueryData(meQuery.queryKey)) return;
      // The sign-in page then says why it appeared.
      if (!byOperator) noteSessionEnded(keptWork);
      queryClient.clear();
      queryClient.setQueryData(meQuery.queryKey, null);
      void router.invalidate();
    };
    const ended = () => void onEnded(false);
    const endedByOperator = () => void onEnded(true);
    // An admin's time to set the second step up ended under the page: the layout asks for it.
    const secondStep = () =>
      queryClient.setQueryData(meQuery.queryKey, (me: Me | null | undefined) =>
        me?.secondStep && !me.secondStep.required
          ? { ...me, secondStep: { ...me.secondStep, required: true } }
          : me,
      );
    sessionEvents.addEventListener("ended", ended);
    sessionEvents.addEventListener("second-step-setup", secondStep);
    sessionEvents.addEventListener("ended-by-operator", endedByOperator);
    // Another tab locked the keys or signed out: wipe them here too.
    const unfollow = followLocks(queryClient);
    const unhint = followSessionHint(queryClient);
    return () => {
      sessionEvents.removeEventListener("ended", ended);
      sessionEvents.removeEventListener("second-step-setup", secondStep);
      sessionEvents.removeEventListener("ended-by-operator", endedByOperator);
      unfollow();
      unhint();
    };
  }, [queryClient, router]);

  return (
    <IntlProvider locale={FORMAT_LOCALES[locale]} defaultLocale="en-GB" messages={messages}>
      <I18nProvider locale={FORMAT_LOCALES[locale]}>
        <QueryClientProvider client={queryClient}>
          <LocaleSync />
          <RouterProvider router={router} />
          <ToastRegion queue={toasts} />
        </QueryClientProvider>
      </I18nProvider>
    </IntlProvider>
  );
}
