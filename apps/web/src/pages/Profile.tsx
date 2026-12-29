/**
 * The account's profile, where its language and theme are, and the research-use terms it accepted (spec
 * §9). Profile changes go to the server a moment after typing stops, and when a field is left:
 * there is nothing to press.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Checkbox } from "@yggdrasil/ui";
import { Settings2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { Card } from "../account/Card.tsx";
import { forgetProfileDraft, useProfileDraft } from "../account/draft.ts";
import {
  completeProfile,
  draftOf,
  type Profile,
  type ProfileDraft,
  ProfileFields,
  sameProfile,
  sendProfile,
  TermsText,
  updatesLabel,
} from "../account/profile.tsx";
import { api, type Schemas, unwrap } from "../api/client.ts";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";

type UpdatesConsent = Schemas["UpdatesConsent"];

/** How long typing pauses before a change goes to the server. */
const PAUSE_MS = 800;

const messages = defineMessages({
  title: { id: "profilePage.title", defaultMessage: "Profile" },
  incomplete: {
    id: "profilePage.incomplete",
    defaultMessage: "All fields required.",
  },
  sending: { id: "profilePage.sending", defaultMessage: "Sending…" },
  preferences: { id: "profilePage.preferences", defaultMessage: "Preferences" },
  preferencesText: {
    id: "profilePage.preferencesText",
    defaultMessage: "Language and theme are in the account menu.",
  },
  openMenu: { id: "profilePage.openMenu", defaultMessage: "Open the account menu" },
  updates: { id: "profilePage.updates", defaultMessage: "Emails" },
  updatesOff: {
    id: "profilePage.updatesOff",
    defaultMessage: "Off: you only get emails about your account and projects.",
  },
  upToDate: { id: "profilePage.upToDate", defaultMessage: "Up to date" },
});

const acceptedOn = defineMessage<{ when: string }>({
  id: "profilePage.acceptedOn",
  defaultMessage: "Accepted {when}.",
});

const updatesSince = defineMessage<{ when: string }>({
  id: "profilePage.updatesSince",
  defaultMessage: "On since {when}. Every one has a link to stop them.",
});

const updatesStopped = defineMessage<{ when: string }>({
  id: "profilePage.updatesStopped",
  defaultMessage: "Off since {when}.",
});

export function ProfilePage() {
  usePageGuide(TOURS.profile);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  // An incomplete edit is kept in this tab (not sent), so leaving and coming back keeps it.
  const [draft, setDraft] = useProfileDraft(me?.id ?? "", () => draftOf(me?.profile));
  const send = useMutation({
    mutationFn: (profile: Profile) => sendProfile(queryClient, profile),
    onSuccess: (sent) => {
      if (sameProfile(sent, completeProfile(latestDraft.current, asked))) forgetProfileDraft();
    },
  });
  const latestDraft = useRef<ProfileDraft>(draft);
  latestDraft.current = draft;
  const asked = me?.asksAffiliation ?? true;
  const profile = completeProfile(draft, asked);
  const changed = !!profile && !sameProfile(profile, me?.profile);
  const latest = useRef<Profile | null>(null);
  latest.current = changed ? profile : null;
  const { mutate } = send;

  const waiting = latest.current ? JSON.stringify(latest.current) : null;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => {
      if (latest.current) mutate(latest.current);
    }, PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, mutate]);

  // A complete draft the server already has needs keeping no more.
  const settled = !!profile && !changed;
  useEffect(() => {
    if (settled) forgetProfileDraft();
  }, [settled]);

  // Leaving the page sends what is still waiting.
  useEffect(
    () => () => {
      if (latest.current) mutate(latest.current);
    },
    [mutate],
  );

  const flush = () => {
    if (latest.current) mutate(latest.current);
  };

  let state = intl.formatMessage(messages.upToDate);
  if (!profile) state = intl.formatMessage(messages.incomplete);
  else if (send.isPending || (changed && !send.isError)) {
    state = intl.formatMessage(messages.sending);
  }

  return (
    <div className="grid min-h-0 gap-4 lg:grid-cols-2 lg:items-start">
      <Card title={<FormattedMessage {...messages.title} />} guide="profile-card">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: blur bubbles from the fields. */}
        <div onBlur={flush}>
          <ProfileFields
            draft={draft}
            onChange={setDraft}
            showErrors={!profile}
            asksAffiliation={asked}
          />
        </div>
        <p role="status" className="text-xs text-fg-muted" data-guide="profile-state">
          {state}
        </p>
        {send.error && !send.isPending && (
          <p role="alert" className="text-sm text-error-fg">
            {errorMessage(intl, send.error)}
          </p>
        )}
      </Card>
      <div className="flex min-w-0 flex-col gap-4">
        <Preferences />
        {me && <Updates updates={me.updates} />}
        <TermsText>
          {me?.termsAcceptedAt && (
            <span data-guide="terms-accepted">
              {intl.formatMessage(acceptedOn, {
                when: intl.formatDate(me.termsAcceptedAt, {
                  dateStyle: "long",
                  timeStyle: "short",
                }),
              })}
            </span>
          )}
        </TermsText>
      </div>
    </div>
  );
}

/**
 * The interface language and the theme live in one place, the account menu (audit X-33): the
 * profile says so and opens it.
 */
function Preferences() {
  const open = () => {
    const triggers = document.querySelectorAll<HTMLElement>('[data-guide="account-menu"]');
    const shown = [...triggers].find((trigger) => trigger.getClientRects().length > 0);
    shown?.click();
    shown?.focus();
  };
  return (
    <Card title={<FormattedMessage {...messages.preferences} />} guide="profile-preferences">
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.preferencesText} />
      </p>
      <div>
        <Button onPress={open} data-guide="profile-open-menu">
          <Settings2 aria-hidden />
          <FormattedMessage {...messages.openMenu} />
        </Button>
      </div>
    </Card>
  );
}

/** The consent to emails about updates (spec §9): given or withdrawn at once, for any account. */
function Updates({ updates }: { updates: UpdatesConsent }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: async (wanted: boolean) =>
      unwrap(await api.PUT("/v1/me/updates", { body: { wanted } })),
    onSuccess: (now) =>
      queryClient.setQueryData(meQuery.queryKey, (me) => (me ? { ...me, updates: now } : me)),
  });
  const date = (at: string) => formatDateTime(intl, at, "date");
  return (
    <Card title={<FormattedMessage {...messages.updates} />} guide="profile-updates">
      <Checkbox
        isSelected={change.isPending ? change.variables : updates.wanted}
        onChange={(wanted) => change.mutate(wanted)}
        isDisabled={change.isPending}
        data-guide="profile-updates-wanted"
      >
        <FormattedMessage {...updatesLabel} />
      </Checkbox>
      <p role="status" className="text-xs text-fg-muted" data-guide="profile-updates-state">
        {updates.wanted && updates.consentedAt
          ? intl.formatMessage(updatesSince, { when: date(updates.consentedAt) })
          : updates.withdrawnAt
            ? intl.formatMessage(updatesStopped, { when: date(updates.withdrawnAt) })
            : intl.formatMessage(messages.updatesOff)}
      </p>
      {change.error && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, change.error)}
        </p>
      )}
    </Card>
  );
}
