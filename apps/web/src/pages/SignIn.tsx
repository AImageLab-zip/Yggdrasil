import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Button, TextField } from "@yggdrasil/ui";
import { FlaskConical, FolderPlus } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, type Me, unwrap } from "../api/client.ts";
import { instanceQuery } from "../api/instance.ts";
import { AfterSignIn } from "../auth/AfterSignIn.tsx";
import { AppCode } from "../auth/AppCode.tsx";
import { EmailCode } from "../auth/EmailCode.tsx";
import { safeRedirect } from "../auth/redirect.ts";
import { startPage } from "../auth/secondStep.ts";
import { meQuery, takeSessionEnded } from "../auth/session.ts";
import { emailFieldError } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { currentLocale } from "../i18n/index.ts";
import { PublicFrame } from "../shell/PublicFrame.tsx";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  title: { id: "signIn.title", defaultMessage: "Sign in" },
  emailLabel: { id: "signIn.emailLabel", defaultMessage: "Email" },
  byEmail: { id: "signIn.byEmail", defaultMessage: "Email me a code" },
  byApp: { id: "signIn.byApp", defaultMessage: "Use my authenticator app" },
  resent: { id: "signIn.resent", defaultMessage: "New code sent" },
  request: { id: "signIn.request", defaultMessage: "Request a project" },
  requestText: {
    id: "signIn.requestText",
    defaultMessage: "Host your study here.",
  },
  signUp: { id: "signIn.signUp", defaultMessage: "Try the demo" },
  signUpText: {
    id: "signIn.signUpText",
    defaultMessage: "Sample projects with real images. Your practice work is not saved.",
  },
  ended: { id: "signIn.ended", defaultMessage: "Signed out. Sign in to continue." },
  endedByOperator: {
    id: "signIn.endedByOperator",
    defaultMessage: "An operator signed you out. Sign in to continue.",
  },
  endedPasskey: {
    id: "signIn.endedPasskey",
    defaultMessage: "Passkeys no longer work here. We email you a code instead.",
  },
  endedKept: { id: "signIn.endedKept", defaultMessage: "Your work is kept on this device." },
  invited: {
    id: "signIn.invited",
    defaultMessage: "Invited? Use the invited address.",
  },
});

const codeSentMessage = defineMessage<{ email: string }>({
  id: "signIn.codeSent",
  defaultMessage: "If {email} has an account, a code is on its way (valid 10 min).",
});

/** Where the sign-in is: each step takes the last one's place, on the same page. */
type Step =
  | { at: "email" }
  | { at: "code" }
  | { at: "app" }
  | { at: "opened"; me: Me; remember: boolean };

/** The value of the button that signs in with the app; Enter presses the first, by email. */
const BY_APP = "app";

const ENDED = {
  ended: messages.ended,
  operator: messages.endedByOperator,
  passkey: messages.endedPasskey,
};

export function SignInPage() {
  usePageGuide(TOURS["sign-in"]);
  const intl = useIntl();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { redirect } = useSearch({ from: "/sign-in" });
  const [step, setStep] = useState<Step>({ at: "email" });
  const [email, setEmail] = useState("");
  // The session ended under a signed-in page (another device signed it out, or it expired).
  const [ended] = useState(takeSessionEnded);
  // Installations that take no project requests hide the form (YGG_PROJECT_REQUESTS).
  const instance = useQuery(instanceQuery).data;
  const requests = instance?.projectRequests ?? false;
  // Installations that take sign-ups offer them (YGG_PUBLIC_SIGN_UP).
  const signUp = instance?.publicSignUp ?? false;

  const opened = (me: Me, remember: boolean) => {
    queryClient.setQueryData(meQuery.queryKey, me);
    setStep({ at: "opened", me, remember });
  };
  const requestCode = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/v1/auth/otp", {
          body: { email, purpose: "sign-in", locale: currentLocale() },
        }),
      ),
  });
  const verifyCode = useMutation({
    mutationFn: async ({ code, remember }: { code: string; remember: boolean }) =>
      unwrap(
        await api.POST("/v1/auth/otp/verify", {
          body: { email, code, purpose: "sign-in", remember },
        }),
      ),
    onSuccess: (result, { remember }) => {
      if (result.purpose === "sign-in") opened(result.user, remember);
    },
  });

  const byEmail = () => {
    requestCode.mutate(undefined, {
      onSuccess: () => {
        verifyCode.reset();
        setStep({ at: "code" });
      },
    });
  };
  // Both ways are offered to everybody: which of them an address can use is not told here.
  const onEmail = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const pressed = (event.nativeEvent as SubmitEvent).submitter;
    if (pressed instanceof HTMLButtonElement && pressed.value === BY_APP) {
      requestCode.reset();
      setStep({ at: "app" });
    } else byEmail();
  };
  const resend = () => {
    verifyCode.reset();
    requestCode.mutate(undefined, {
      onSuccess: () =>
        toasts.add({ title: intl.formatMessage(messages.resent), tone: "ok" }, { timeout: 5000 }),
    });
  };

  const form = (() => {
    switch (step.at) {
      case "email":
        return (
          <Form onSubmit={onEmail} className="flex flex-col gap-3">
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
              data-guide="sign-in-email"
            />
            <Button
              type="submit"
              variant="primary"
              className="h-10"
              isPending={requestCode.isPending}
            >
              <FormattedMessage {...messages.byEmail} />
            </Button>
            <Button
              type="submit"
              value={BY_APP}
              className="h-10"
              isDisabled={requestCode.isPending}
              data-guide="sign-in-by-app"
            >
              <FormattedMessage {...messages.byApp} />
            </Button>
          </Form>
        );
      case "code":
        return (
          <EmailCode
            sent={<FormattedMessage {...codeSentMessage} values={{ email }} />}
            onSubmit={(code, remember) => verifyCode.mutate({ code, remember })}
            isPending={verifyCode.isPending}
            error={verifyCode.error}
            onChange={verifyCode.reset}
            onResend={resend}
            resending={requestCode.isPending}
            resendError={requestCode.error}
            onOtherEmail={() => setStep({ at: "email" })}
            guide="sign-in-code"
          />
        );
      case "app":
        return (
          <AppCode
            email={email}
            onOpened={opened}
            onByEmail={byEmail}
            sending={requestCode.isPending}
            sendError={requestCode.error}
            onOtherEmail={() => setStep({ at: "email" })}
          />
        );
      case "opened":
        return (
          <AfterSignIn
            me={step.me}
            remember={step.remember}
            onDone={() => void navigate({ href: safeRedirect(redirect) ?? startPage(step.me) })}
          />
        );
    }
  })();
  const started = step.at !== "email";

  return (
    <PublicFrame guide="sign-in-language">
      <div className="flex w-full max-w-sm flex-col gap-5">
        <h1 className="text-2xl font-semibold">
          <FormattedMessage {...messages.title} />
        </h1>
        {ended && !started && (
          <p role="status" className="text-sm text-fg-muted" data-guide="sign-in-ended">
            <FormattedMessage {...ENDED[ended.why]} />
            {ended.keptWork && (
              <>
                {" "}
                <FormattedMessage {...messages.endedKept} />
              </>
            )}
          </p>
        )}
        {form}
        {!started && (signUp || requests) && (
          <div className="grid gap-3 sm:grid-cols-2">
            {signUp && (
              <Choice
                to="/sign-up"
                icon={<FlaskConical aria-hidden />}
                title={<FormattedMessage {...messages.signUp} />}
                text={<FormattedMessage {...messages.signUpText} />}
                guide="sign-in-sign-up"
              />
            )}
            {requests && (
              <Choice
                to="/request"
                icon={<FolderPlus aria-hidden />}
                title={<FormattedMessage {...messages.request} />}
                text={<FormattedMessage {...messages.requestText} />}
                guide="sign-in-request"
              />
            )}
          </div>
        )}
        {!started && (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.invited} />
          </p>
        )}
      </div>
    </PublicFrame>
  );
}

/** One of the sign-in page's two ways in without an account: the demo, or a project request. */
function Choice({
  to,
  icon,
  title,
  text,
  guide,
}: {
  to: "/sign-up" | "/request";
  icon: ReactNode;
  title: ReactNode;
  text: ReactNode;
  guide: "sign-in-sign-up" | "sign-in-request";
}) {
  return (
    <Link
      to={to}
      className="flex flex-col gap-1 rounded-panel border border-line-strong bg-surface p-3 outline-none transition-colors hover:border-fg hover:bg-subtle focus-visible:focus-ring"
      data-guide={guide}
    >
      <span className="flex items-center gap-1.5 text-sm font-semibold text-fg [&_svg]:size-4">
        {icon}
        {title}
      </span>
      <span className="text-xs text-fg-muted">{text}</span>
    </Link>
  );
}
