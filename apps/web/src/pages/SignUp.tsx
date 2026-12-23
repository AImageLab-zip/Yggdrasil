/**
 * Public sign-up (spec §9): an email, a proof of work the browser solves (no third-party
 * CAPTCHA), then the emailed code. A new address gets a demo account; one with an account is
 * signed in to it. The layout's welcome form then asks for the profile and the research-use terms.
 * Off unless the instance takes sign-ups (`YGG_PUBLIC_SIGN_UP`).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button, TextField } from "@yggdrasil/ui";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError, api, unwrap } from "../api/client.ts";
import { instanceQuery } from "../api/instance.ts";
import { AfterSignIn } from "../auth/AfterSignIn.tsx";
import { EmailCode } from "../auth/EmailCode.tsx";
import { solveProof } from "../auth/proofOfWork.ts";
import { SecondStep } from "../auth/SecondStep.tsx";
import type { SecondStepNeeded } from "../auth/secondStep.ts";
import { meQuery, type SignedIn } from "../auth/session.ts";
import { emailFieldError } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { currentLocale } from "../i18n/index.ts";
import { PublicFrame } from "../shell/PublicFrame.tsx";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  title: { id: "signUp.title", defaultMessage: "Try the demo" },
  intro: {
    id: "signUp.intro",
    defaultMessage: "No password: we email you a code.",
  },
  emailLabel: { id: "signUp.emailLabel", defaultMessage: "Email" },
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

export function SignUpPage() {
  usePageGuide(TOURS["sign-up"]);
  const intl = useIntl();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const instance = useQuery(instanceQuery);
  const open = instance.data?.publicSignUp ?? false;
  const [step, setStep] = useState<"email" | "code">("email");
  // The address may have an account already, which then signs in with all it needs.
  const [needed, setNeeded] = useState<{ step: SecondStepNeeded; remember: boolean }>();
  const [signedIn, setSignedIn] = useState<SignedIn>();
  const [email, setEmail] = useState("");

  const requestCode = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/v1/auth/otp", {
          body: { email, purpose: "sign-up", locale: currentLocale(), proof: await proof() },
        }),
      ),
  });
  const opened = (result: SignedIn) => {
    queryClient.setQueryData(meQuery.queryKey, result.me);
    setSignedIn(result);
  };
  const verifyCode = useMutation({
    mutationFn: async ({ code, remember }: { code: string; remember: boolean }) =>
      unwrap(
        await api.POST("/v1/auth/otp/verify", {
          body: { email, code, purpose: "sign-up", remember, secondStep: true },
        }),
      ),
    onSuccess: (result, { remember }) => {
      if (result.purpose === "sign-up") opened({ me: result.user, remember });
      if (result.purpose === "second-step") setNeeded({ step: result, remember });
    },
  });

  const onEmail = (event: FormEvent) => {
    event.preventDefault();
    requestCode.mutate(undefined, {
      onSuccess: () => {
        verifyCode.reset();
        setStep("code");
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
        {signedIn ? (
          <AfterSignIn
            me={signedIn.me}
            remember={signedIn.remember}
            // The layout asks for the profile and the terms first.
            onDone={() => void navigate({ href: signedIn.me.isSuperadmin ? "/admin" : "/" })}
          />
        ) : needed ? (
          <SecondStep
            needed={needed.step}
            onPassed={(me) => opened({ me, remember: needed.remember })}
            onPasskey={opened}
            onExpired={() => {
              setNeeded(undefined);
              setStep("email");
            }}
          />
        ) : closed ? (
          <p className="text-sm text-fg-muted" data-guide="sign-up-closed">
            <FormattedMessage {...messages.closed} />
          </p>
        ) : step === "email" ? (
          <Form onSubmit={onEmail} className="flex flex-col gap-3">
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
              onChange={setEmail}
              isInvalid={requestCode.isError}
              errorMessage={emailFieldError(
                intl,
                requestCode.isError ? requestCode.error : undefined,
              )}
              data-guide="sign-up-email"
            />
            <Button
              type="submit"
              variant="primary"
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
            onOtherEmail={() => setStep("email")}
            guide="sign-up-code"
          />
        )}
      </section>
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
    </PublicFrame>
  );
}
