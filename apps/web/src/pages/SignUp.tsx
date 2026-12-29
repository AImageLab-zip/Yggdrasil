/**
 * Public sign-up (spec §9): one page asks everything a demo account needs (who the person is, the
 * research-use terms, and whether they want emails about updates), then the emailed code, then the
 * demo opens. The browser solves a proof of work before the code is sent (no third-party CAPTCHA).
 * What was typed leaves the browser only once the code is right. An address with an account is
 * signed in to it, which keeps its own profile. Off unless the instance takes sign-ups
 * (`YGG_PUBLIC_SIGN_UP`).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button, Checkbox, TextField } from "@yggdrasil/ui";
import { type FormEvent, useId, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { arrive, sendAnswers, takesAnswers } from "../account/arrival.ts";
import { needsProfile } from "../account/needs.ts";
import { completeProfile, ProfileFields, TermsText, updatesLabel } from "../account/profile.tsx";
import { forgetSignUpDraft, useSignUpDraft } from "../account/signUpDraft.ts";
import { ApiError, api, type Me, unwrap } from "../api/client.ts";
import { instanceQuery } from "../api/instance.ts";
import { AfterSignIn, Opening } from "../auth/AfterSignIn.tsx";
import { EmailCode } from "../auth/EmailCode.tsx";
import { solveProof } from "../auth/proofOfWork.ts";
import { startPage } from "../auth/secondStep.ts";
import { meQuery } from "../auth/session.ts";
import { emailFieldError, errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { currentLocale } from "../i18n/index.ts";
import { PublicFrame } from "../shell/PublicFrame.tsx";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  title: { id: "signUp.title", defaultMessage: "Try the demo" },
  intro: {
    id: "signUp.intro",
    defaultMessage: "Real images, nothing to install. No password: we email you a code.",
  },
  emailLabel: { id: "signUp.emailLabel", defaultMessage: "Email" },
  accept: { id: "signUp.accept", defaultMessage: "I accept the terms" },
  acceptRequired: {
    id: "signUp.acceptRequired",
    defaultMessage: "Accept the terms to continue.",
  },
  updatesHelp: {
    id: "signUp.updatesHelp",
    defaultMessage: "Optional. Stop them at any time.",
  },
  retry: { id: "signUp.retry", defaultMessage: "Try again" },
  sendCode: { id: "signUp.sendCode", defaultMessage: "Send code" },
  checking: {
    id: "signUp.checking",
    defaultMessage: "Checking this browser…",
  },
  resent: { id: "signUp.resent", defaultMessage: "New code sent" },
  closed: {
    id: "signUp.closed",
    defaultMessage: "Sign-ups are closed. Ask an admin to invite you.",
  },
  haveAccount: { id: "signUp.haveAccount", defaultMessage: "Already have an account?" },
  signIn: { id: "signUp.signIn", defaultMessage: "Sign in" },
});

const codeSentMessage = defineMessage<{ email: string }>({
  id: "signUp.codeSent",
  defaultMessage: "Code sent to {email} (valid 10 min).",
});

/** A fresh challenge, solved: each code request spends one. */
async function proof() {
  const challenge = unwrap(await api.GET("/v1/auth/sign-up/challenge"));
  const solved = await solveProof(challenge);
  // Unsolvable only if the server's challenge is malformed: the server answers proof-invalid.
  return solved ?? { salt: challenge.salt, number: 0, signature: challenge.signature };
}

type Step =
  | { at: "form" }
  | { at: "code" }
  /** Signed in; what the page asked is on its way to the account. */
  | { at: "sending"; me: Me; remember: boolean }
  /** The address may have an account already, whose keys this browser may not hold yet. */
  | { at: "opened"; me: Me; remember: boolean };

export function SignUpPage() {
  usePageGuide(TOURS["sign-up"]);
  const intl = useIntl();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const instance = useQuery(instanceQuery);
  const open = instance.data?.publicSignUp ?? false;
  const [step, setStep] = useState<Step>({ at: "form" });
  const [{ email, profile }, setDraft] = useSignUpDraft();
  const [accepted, setAccepted] = useState(false);
  const [updates, setUpdates] = useState(false);
  // The button is always there; a press with something missing marks what.
  const [tried, setTried] = useState(false);
  const updatesHelp = useId();

  const requestCode = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/v1/auth/otp", {
          body: { email, purpose: "sign-up", locale: currentLocale(), proof: await proof() },
        }),
      ),
  });
  const send = useMutation({
    mutationFn: ({ me }: { me: Me; remember: boolean }) =>
      sendAnswers(queryClient, me, { profile, updates }),
    onSuccess: (me, { remember }) => setStep({ at: "opened", me, remember }),
    // An account that lacks nothing goes on; its Profile page has the box about updates too.
    onError: (_, { me, remember }) => {
      if (!needsProfile(me)) setStep({ at: "opened", me, remember });
    },
  });
  const opened = (me: Me, remember: boolean) => {
    queryClient.setQueryData(meQuery.queryKey, me);
    if (takesAnswers(me, { profile, updates })) {
      setStep({ at: "sending", me, remember });
      send.mutate({ me, remember });
    } else setStep({ at: "opened", me, remember });
  };
  const arriving = async (me: Me) => {
    forgetSignUpDraft();
    const projectId = await arrive(queryClient, me);
    if (projectId) {
      void navigate({ to: "/projects/$projectId/workspace", params: { projectId } });
    } else void navigate({ href: startPage(me) });
  };
  const verifyCode = useMutation({
    mutationFn: async ({ code, remember }: { code: string; remember: boolean }) =>
      unwrap(
        await api.POST("/v1/auth/otp/verify", {
          body: { email, code, purpose: "sign-up", remember },
        }),
      ),
    onSuccess: (result, { remember }) => {
      if (result.purpose === "sign-up") opened(result.user, remember);
    },
  });

  const onForm = (event: FormEvent) => {
    event.preventDefault();
    if (!accepted || !completeProfile(profile, false)) {
      setTried(true);
      return;
    }
    requestCode.mutate(undefined, {
      onSuccess: () => {
        verifyCode.reset();
        setStep({ at: "code" });
      },
    });
  };
  const resend = () => {
    verifyCode.reset();
    requestCode.mutate(undefined, {
      onSuccess: () =>
        toasts.add({ title: intl.formatMessage(messages.resent), tone: "ok" }, { timeout: 5000 }),
    });
  };

  const closed =
    (instance.isSuccess && !open) ||
    (requestCode.error instanceof ApiError && requestCode.error.slug === "sign-up-closed");

  return (
    <PublicFrame guide="sign-up-language">
      <section className="flex flex-col gap-4">
        <h1 className="text-2xl font-semibold">
          <FormattedMessage {...messages.title} />
        </h1>
        {step.at === "opened" ? (
          <AfterSignIn
            me={step.me}
            remember={step.remember}
            onDone={() => void arriving(step.me)}
          />
        ) : step.at === "sending" ? (
          send.isError ? (
            <div role="alert" className="flex flex-col items-start gap-3 text-sm text-error-fg">
              <p>{errorMessage(intl, send.error)}</p>
              <Button onPress={() => send.mutate(step)}>
                <FormattedMessage {...messages.retry} />
              </Button>
            </div>
          ) : (
            <Opening />
          )
        ) : closed ? (
          <p className="text-sm text-fg-muted" data-guide="sign-up-closed">
            <FormattedMessage {...messages.closed} />
          </p>
        ) : step.at === "form" ? (
          <Form onSubmit={onForm} onInvalid={() => setTried(true)} className="flex flex-col gap-4">
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.intro} />
            </p>
            <TextField
              label={intl.formatMessage(messages.emailLabel)}
              type="email"
              name="email"
              autoComplete="email"
              isRequired
              autoFocus
              value={email}
              onChange={(value) => setDraft({ email: value, profile })}
              isInvalid={requestCode.isError}
              errorMessage={emailFieldError(
                intl,
                requestCode.isError ? requestCode.error : undefined,
              )}
              data-guide="sign-up-email"
            />
            <ProfileFields
              draft={profile}
              onChange={(next) => setDraft({ email, profile: next })}
              showErrors={tried}
              asksAffiliation={false}
            />
            <TermsText />
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Checkbox
                  isSelected={accepted}
                  onChange={setAccepted}
                  isRequired
                  isInvalid={tried && !accepted}
                  data-guide="terms-accept"
                >
                  <FormattedMessage {...messages.accept} />
                </Checkbox>
                {tried && !accepted && (
                  <p className="ps-6 text-xs text-error-fg" data-guide="terms-accept-required">
                    <FormattedMessage {...messages.acceptRequired} />
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <Checkbox
                  isSelected={updates}
                  onChange={setUpdates}
                  aria-describedby={updatesHelp}
                  data-guide="sign-up-updates"
                >
                  <FormattedMessage {...updatesLabel} />
                </Checkbox>
                <p id={updatesHelp} className="ps-6 text-xs text-fg-muted">
                  <FormattedMessage {...messages.updatesHelp} />
                </p>
              </div>
            </div>
            <Button
              type="submit"
              variant="primary"
              className="h-10"
              isPending={requestCode.isPending}
              isDisabled={!instance.isSuccess}
            >
              <FormattedMessage {...messages.sendCode} />
            </Button>
            <p role="status" className="text-xs text-fg-muted empty:hidden">
              {requestCode.isPending ? intl.formatMessage(messages.checking) : null}
            </p>
          </Form>
        ) : (
          <EmailCode
            sent={<FormattedMessage {...codeSentMessage} values={{ email }} />}
            onSubmit={(code, remember) => verifyCode.mutate({ code, remember })}
            isPending={verifyCode.isPending}
            error={verifyCode.error}
            onChange={verifyCode.reset}
            onResend={resend}
            resending={requestCode.isPending}
            resendError={requestCode.error}
            onOtherEmail={() => setStep({ at: "form" })}
            guide="sign-up-code"
          />
        )}
      </section>
      {(step.at === "form" || step.at === "code") && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.haveAccount} />{" "}
          <Link
            to="/sign-in"
            className="rounded-control text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
            data-guide="sign-up-sign-in"
          >
            <FormattedMessage {...messages.signIn} />
          </Link>
        </p>
      )}
    </PublicFrame>
  );
}
