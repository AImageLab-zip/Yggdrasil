import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@yggdrasil/ui";
import { useEffect, useRef, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import {
  keyWorker,
  persistStorage,
  type StoredBundle,
  saveBundle,
  setKeyStatus,
} from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";

const messages = defineMessages({
  title: { id: "setup.title", defaultMessage: "Getting ready" },
  working: { id: "setup.working", defaultMessage: "One moment…" },
  saveFailed: { id: "setup.saveFailed", defaultMessage: "Setup didn't finish. Try again." },
  retry: { id: "setup.retry", defaultMessage: "Try again" },
});

/**
 * First-time setup, without a prompt: a new identity in the crypto worker, unlocked by a device
 * key for this browser, stored with `PUT /v1/me/keys`. KeyGate then asks for the data password (`SetPassword`), the way in on
 * every other browser.
 */
export function KeySetup({ userId, nested = false }: { userId: string; nested?: boolean }) {
  usePageGuide(TOURS["key-setup"]);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [created, setCreated] = useState<StoredBundle>();

  const Heading = nested ? "h2" : "h1";

  const setUp = useMutation({
    mutationFn: async () => {
      const worker = keyWorker();
      // A failed save keeps the bundle, so trying again stores the same identity.
      const bundle = created ?? (await worker.setUp(userId));
      setCreated(bundle);
      setKeyStatus(queryClient, await worker.status());
      await saveBundle(queryClient, null, bundle);
      await persistStorage();
      return bundle;
    },
  });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    setUp.mutate();
  });

  return (
    <div className="mx-auto flex max-w-2xl flex-col gap-4" data-guide="key-setup">
      <div className="flex flex-col gap-1">
        <Heading className="text-2xl font-semibold">
          <FormattedMessage {...messages.title} />
        </Heading>
      </div>
      {!setUp.isError && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.working} />
        </p>
      )}
      {setUp.isError && (
        <div role="alert" className="flex flex-col items-start gap-2 text-sm text-error-fg">
          <p>
            <FormattedMessage {...messages.saveFailed} /> {errorMessage(intl, setUp.error)}
          </p>
          <Button onPress={() => setUp.mutate()} isPending={setUp.isPending}>
            <FormattedMessage {...messages.retry} />
          </Button>
        </div>
      )}
    </div>
  );
}
