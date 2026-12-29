/**
 * What the app asks before anything else (spec §9): the account's profile and its acceptance of
 * the research-use terms in force. A new version of the terms asks again, with the profile
 * already filled in; a demo account a project invited is asked for its kind of affiliation, the one
 * thing the sign-up page left out. The layout shows it in place of the page, whatever the address, so the page
 * opens once this is done.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox } from "@yggdrasil/ui";
import { type FormEvent, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { Card } from "./Card.tsx";
import { forgetProfileDraft, useProfileDraft } from "./draft.ts";
import {
  acceptTerms,
  completeProfile,
  draftOf,
  ProfileFields,
  sameProfile,
  sendProfile,
  TermsText,
} from "./profile.tsx";

const messages = defineMessages({
  title: { id: "welcome.title", defaultMessage: "About you" },
  intro: {
    id: "welcome.intro",
    defaultMessage: "Your details and the terms of use.",
  },
  newTerms: {
    id: "welcome.newTerms",
    defaultMessage: "The terms changed. Accept them to continue.",
  },
  affiliation: {
    id: "welcome.affiliation",
    defaultMessage: "One more detail before you join a project: your kind of affiliation.",
  },
  goOn: { id: "welcome.goOn", defaultMessage: "Continue" },
  profileTitle: { id: "welcome.profileTitle", defaultMessage: "Who you are" },
  accept: { id: "welcome.accept", defaultMessage: "I accept the terms" },
  continue: { id: "welcome.continue", defaultMessage: "Accept and continue" },
  acceptRequired: { id: "welcome.acceptRequired", defaultMessage: "Accept the terms to continue." },
});

export function Welcome() {
  usePageGuide(TOURS.welcome);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const [draft, setDraft] = useProfileDraft(me?.id ?? "", () => draftOf(me?.profile));
  const [accepted, setAccepted] = useState(false);
  // The button is always there; a press with something missing marks what.
  const [tried, setTried] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const profile = completeProfile(draft, me?.asksAffiliation ?? true);
  const asksTerms = !me?.termsAcceptedAt;
  const termsOnly = !!me?.profile && !(me.asksAffiliation && !me.profile.affiliation);
  const send = useMutation({
    mutationFn: async () => {
      if (!profile) return;
      if (!sameProfile(profile, me?.profile)) await sendProfile(queryClient, profile);
      if (asksTerms) await acceptTerms(queryClient);
    },
    onSuccess: forgetProfileDraft,
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (profile && (accepted || !asksTerms)) {
      send.mutate();
      return;
    }
    setTried(true);
    // The first field that needs something takes the focus once it is marked.
    requestAnimationFrame(() =>
      form.current
        ?.querySelector<HTMLElement>("[aria-invalid=true], [data-invalid] input")
        ?.focus(),
    );
  };
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4" data-guide="welcome">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">
          <FormattedMessage {...messages.title} />
        </h1>
        <p className="text-sm text-fg-muted">
          <FormattedMessage
            {...(!asksTerms
              ? messages.affiliation
              : termsOnly
                ? messages.newTerms
                : messages.intro)}
          />
        </p>
      </div>
      <Form ref={form} onSubmit={onSubmit} className="grid gap-4 lg:grid-cols-2 lg:items-start">
        <Card title={<FormattedMessage {...messages.profileTitle} />}>
          <ProfileFields
            draft={draft}
            onChange={setDraft}
            showErrors={tried}
            autoFocus={!termsOnly && asksTerms}
            asksAffiliation={me?.asksAffiliation ?? true}
          />
        </Card>
        <div className="flex min-w-0 flex-col gap-4">
          {asksTerms && (
            <>
              <TermsText />
              <Checkbox
                isSelected={accepted}
                onChange={setAccepted}
                isInvalid={tried && !accepted}
                autoFocus={termsOnly}
                data-guide="terms-accept"
              >
                {intl.formatMessage(messages.accept)}
              </Checkbox>
            </>
          )}
          {asksTerms && tried && !accepted && (
            <p className="text-xs text-error-fg" data-guide="terms-accept-required">
              <FormattedMessage {...messages.acceptRequired} />
            </p>
          )}
          {send.error && (
            <p role="alert" className="text-sm text-error-fg">
              {errorMessage(intl, send.error)}
            </p>
          )}
          <div>
            <Button type="submit" variant="primary" isPending={send.isPending}>
              <FormattedMessage {...(asksTerms ? messages.continue : messages.goOn)} />
            </Button>
          </div>
        </div>
      </Form>
    </div>
  );
}
