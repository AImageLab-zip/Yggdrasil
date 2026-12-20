import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Button, TextField } from "@yggdrasil/ui";
import { FlaskConical, FolderPlus, KeyRound } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, type Me, unwrap } from "../api/client.ts";
import { instanceQuery } from "../api/instance.ts";
import { safeRedirect } from "../auth/redirect.ts";
import { meQuery, signInWithPasskey, takeSessionEnded } from "../auth/session.ts";
import { emailFieldError, errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { currentLocale } from "../i18n/index.ts";
import { PublicFrame } from "../shell/PublicFrame.tsx";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  title: { id: "signIn.title", defaultMessage: "Sign in" },
  emailLabel: { id: "signIn.emailLabel", defaultMessage: "Email" },
  sendCode: { id: "signIn.sendCode", defaultMessage: "Send code" },
  or: { id: "signIn.or", defaultMessage: "or" },
  passkey: { id: "signIn.passkey", defaultMessage: "Sign in with passkey" },
  codeLabel: { id: "signIn.codeLabel", defaultMessage: "Code" },
  submitCode: { id: "signIn.submitCode", defaultMessage: "Sign in" },
  resend: { id: "signIn.resend", defaultMessage: "Send a new code" },
  resent: { id: "signIn.resent", defaultMessage: "New code sent" },
  otherEmail: { id: "signIn.otherEmail", defaultMessage: "Use a different email" },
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

const CODE_LENGTH = 8;

/** Keeps the digits of a typed or pasted code: "1234 5678", "1234-5678" → "12345678". */
function normalizeCode(value: string): string {
  return value.replace(/\D/g, "").slice(0, CODE_LENGTH);
}

export function SignInPage() {
  usePageGuide(TOURS["sign-in"]);
  const intl = useIntl();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { redirect } = useSearch({ from: "/sign-in" });
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  // The session ended under a signed-in page (another device signed it out, or it expired).
  const [ended] = useState(takeSessionEnded);
  // Installations that take no project requests hide the form (YGG_PROJECT_REQUESTS).
  const instance = useQuery(instanceQuery).data;
  const requests = instance?.projectRequests ?? false;
  // Installations that take sign-ups offer them (YGG_PUBLIC_SIGN_UP).
  const signUp = instance?.publicSignUp ?? false;

  const finish = async (me: Me) => {
    queryClient.setQueryData(meQuery.queryKey, me);
    // A superadmin's start page is the console.
    await navigate({ href: safeRedirect(redirect) ?? (me.isSuperadmin ? "/admin" : "/") });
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
    mutationFn: async (value: string) =>
      unwrap(
        await api.POST("/v1/auth/otp/verify", {
          body: { email, code: value, purpose: "sign-in" },
        }),
      ),
    onSuccess: async (result) => {
      if (result.purpose === "sign-in") await finish(result.user);
    },
  });
  const passkey = useMutation({ mutationFn: signInWithPasskey, onSuccess: finish });

  const onEmail = (event: FormEvent) => {
    event.preventDefault();
    requestCode.mutate(undefined, {
      onSuccess: () => {
        setCode("");
        verifyCode.reset();
        setStep("code");
      },
    });
  };
  const onCode = (event: FormEvent) => {
    event.preventDefault();
    if (code.length === CODE_LENGTH) verifyCode.mutate(code);
  };
  const onCodeChange = (value: string) => {
    const next = normalizeCode(value);
    setCode(next);
    verifyCode.reset();
    // A pasted or completed code submits itself.
    if (next.length === CODE_LENGTH && !verifyCode.isPending) verifyCode.mutate(next);
  };
  const resend = () =>
    requestCode.mutate(undefined, {
      onSuccess: () => {
        setCode("");
        verifyCode.reset();
        toasts.add({ title: intl.formatMessage(messages.resent), tone: "ok" }, { timeout: 5000 });
      },
    });

  const form =
    step === "email" ? (
      <>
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
            <FormattedMessage {...messages.sendCode} />
          </Button>
        </Form>
        <div className="flex items-center gap-3 text-xs text-fg-muted">
          <span className="h-px flex-1 bg-line" />
          <FormattedMessage {...messages.or} />
          <span className="h-px flex-1 bg-line" />
        </div>
        <Button
          className="h-10"
          onPress={() => passkey.mutate()}
          isPending={passkey.isPending}
          data-guide="sign-in-passkey"
        >
          <KeyRound aria-hidden />
          <FormattedMessage {...messages.passkey} />
        </Button>
        {/* The line keeps its height, so the centred column does not jump when it fills. */}
        <p role="alert" className="min-h-4 text-xs text-error-fg">
          {passkey.isError ? errorMessage(intl, passkey.error) : null}
        </p>
      </>
    ) : (
      <Form onSubmit={onCode} className="flex flex-col gap-3">
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...codeSentMessage} values={{ email }} />
        </p>
        <TextField
          label={intl.formatMessage(messages.codeLabel)}
          name="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          mono
          value={code}
          onChange={onCodeChange}
          isInvalid={verifyCode.isError}
          errorMessage={verifyCode.isError ? errorMessage(intl, verifyCode.error) : undefined}
          data-guide="sign-in-code"
        />
        <Button
          type="submit"
          variant="primary"
          className="h-10"
          isDisabled={code.length !== CODE_LENGTH}
          isPending={verifyCode.isPending || verifyCode.isSuccess}
        >
          <FormattedMessage {...messages.submitCode} />
        </Button>
        <div className="flex flex-wrap justify-between gap-2">
          <Button variant="ghost" onPress={resend} isPending={requestCode.isPending}>
            <FormattedMessage {...messages.resend} />
          </Button>
          <Button variant="ghost" onPress={() => setStep("email")}>
            <FormattedMessage {...messages.otherEmail} />
          </Button>
        </div>
        <p role="alert" className="text-xs text-error-fg empty:hidden">
          {requestCode.isError ? errorMessage(intl, requestCode.error) : null}
        </p>
      </Form>
    );

  return (
    <PublicFrame guide="sign-in-language">
      <div className="flex w-full max-w-sm flex-col gap-5">
        <h1 className="text-2xl font-semibold">
          <FormattedMessage {...messages.title} />
        </h1>
        {ended && (
          <p role="status" className="text-sm text-fg-muted" data-guide="sign-in-ended">
            <FormattedMessage {...(ended.byOperator ? messages.endedByOperator : messages.ended)} />
            {ended.keptWork && (
              <>
                {" "}
                <FormattedMessage {...messages.endedKept} />
              </>
            )}
          </p>
        )}
        {form}
        {(signUp || requests) && (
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
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.invited} />
        </p>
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
      className="flex flex-col gap-1 rounded-panel border border-signal-200 bg-signal-50 p-3 outline-none transition-colors hover:border-signal-400 focus-visible:focus-ring"
      data-guide={guide}
    >
      <span className="flex items-center gap-1.5 text-sm font-semibold text-signal-800 [&_svg]:size-4">
        {icon}
        {title}
      </span>
      <span className="text-xs text-fg-muted">{text}</span>
    </Link>
  );
}
