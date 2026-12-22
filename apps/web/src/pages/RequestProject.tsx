/**
 * The public "Request a project" form (spec §16, architecture §6 and §15 deviation 6): an SPA route
 * outside the signed-in guard, linked from the landing page. The requester's address is verified
 * with an email code (`verify-email`) whose single-use token goes with the form; the request lands
 * in the superadmins' inbox, and they reply by email.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  activeCellClasses,
  Button,
  buttonClasses,
  Checkbox,
  CheckboxGroup,
  Lockup,
  Logo,
  NumberField,
  Radio,
  RadioGroup,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { Check, CircleCheck } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageTag,
  useIntl,
} from "react-intl";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { instanceQuery } from "../api/instance.ts";
import { errorMessage, fieldError } from "../errors.ts";
import { GuideButton, usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { currentLocale } from "../i18n/index.ts";
import { LanguageButton } from "../i18n/LocaleSwitch.tsx";
import { AboutButton } from "../shell/AboutDialog.tsx";
import { DevelopedBy, InstitutionName } from "../shell/Credit.tsx";
import { LegalLink, LegalLinks, useLegalLinks } from "../shell/LegalLinks.tsx";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { toasts } from "../toasts.ts";

type Ethics = Schemas["EthicsStatus"];
type Support = Schemas["Support"];
type Receipt = Schemas["ProjectRequestReceipt"];

const messages = defineMessages({
  title: { id: "request.title", defaultMessage: "Request a project" },
  home: { id: "request.home", defaultMessage: "Yggdrasil home" },
  intro: {
    id: "request.intro",
    defaultMessage: "Never include patient data.",
  },
  you: { id: "request.you", defaultMessage: "About you" },
  approval: { id: "request.approval", defaultMessage: "Approval and hosting" },
  heroTitle: { id: "request.hero.title", defaultMessage: "Run your imaging study on Yggdrasil" },
  heroText: {
    id: "request.hero.text",
    defaultMessage: "Collect, annotate and release medical images, encrypted in the browser.",
  },
  heroDeid: {
    id: "request.hero.deid",
    defaultMessage: "De-identified and encrypted on the uploader's computer",
  },
  heroTasks: {
    id: "request.hero.tasks",
    defaultMessage: "Segmentation, measurement, forms, classification, AI proposals",
  },
  heroReaders: {
    id: "request.hero.readers",
    defaultMessage: "Multi-site, multi-reader, consensus and agreement",
  },
  heroRelease: {
    id: "request.hero.release",
    defaultMessage: "Releases and frozen dataset snapshots",
  },
  nextTitle: { id: "request.next.title", defaultMessage: "What happens next" },
  nextVerify: { id: "request.next.verify", defaultMessage: "Confirm your email" },
  nextVerifyText: {
    id: "request.next.verifyText",
    defaultMessage: "A code confirms your address.",
  },
  nextReply: { id: "request.next.reply", defaultMessage: "The operators reply" },
  nextReplyText: {
    id: "request.next.replyText",
    defaultMessage: "We agree on quotas and duration by email.",
  },
  nextInvite: { id: "request.next.invite", defaultMessage: "You are invited" },
  nextInviteText: {
    id: "request.next.inviteText",
    defaultMessage: "Once approved, you're invited as admin.",
  },
  nextSetUp: { id: "request.next.setUp", defaultMessage: "You set it up" },
  nextSetUpText: {
    id: "request.next.setUpText",
    defaultMessage: "Tasks, sites, structure and people.",
  },
  member: { id: "request.member", defaultMessage: "Joining an existing project?" },
  memberText: {
    id: "request.memberText",
    defaultMessage: "Ask its admin to invite you.",
  },
  tryDemo: { id: "request.tryDemo", defaultMessage: "Try the demo first" },
  tryDemoWait: { id: "request.tryDemoWait", defaultMessage: "Try the demo meanwhile" },
  name: { id: "request.name", defaultMessage: "Your name" },
  institution: { id: "request.institution", defaultMessage: "Institution" },
  email: { id: "request.email", defaultMessage: "Email" },
  emailHelp: {
    id: "request.emailHelp",
    defaultMessage: "Verified with a code. Replies go here.",
  },
  project: { id: "request.project", defaultMessage: "The project" },
  projectTitle: { id: "request.projectTitle", defaultMessage: "Project title" },
  summary: { id: "request.summary", defaultMessage: "Project summary" },
  summaryHelp: {
    id: "request.summaryHelp",
    defaultMessage: "What it studies and what it needs.",
  },
  modalities: { id: "request.modalities", defaultMessage: "Imaging modalities" },
  modalitiesHelp: {
    id: "request.modalitiesHelp",
    defaultMessage: "None for forms-only projects.",
  },
  otherModalities: { id: "request.otherModalities", defaultMessage: "Other modalities or formats" },
  otherModalitiesHelp: {
    id: "request.otherModalitiesHelp",
    defaultMessage: "Separate them with commas.",
  },
  dataVolume: { id: "request.dataVolume", defaultMessage: "Estimated data volume" },
  dataVolumeHelp: {
    id: "request.dataVolumeHelp",
    defaultMessage: "e.g. 300 patients, ~200 GB",
  },
  annotators: { id: "request.annotators", defaultMessage: "Number of readers" },
  annotatorsHelp: { id: "request.annotatorsHelp", defaultMessage: "A whole number, at least 1." },
  ethics: { id: "request.ethics", defaultMessage: "Ethics approval" },
  ethicsApproved: { id: "request.ethics.approved", defaultMessage: "Approved" },
  ethicsPending: { id: "request.ethics.pending", defaultMessage: "Under review" },
  ethicsNotRequired: { id: "request.ethics.notRequired", defaultMessage: "Not required" },
  duration: { id: "request.duration", defaultMessage: "Expected duration" },
  durationHelp: { id: "request.durationHelp", defaultMessage: "For example: 2 years." },
  support: { id: "request.support", defaultMessage: "What you need" },
  supportHosted: {
    id: "request.support.hosted",
    defaultMessage: "A project hosted on this instance",
  },
  supportOnPrem: {
    id: "request.support.onPrem",
    defaultMessage: "Support for an on-prem installation",
  },
  responsibility: {
    id: "request.responsibility",
    defaultMessage:
      "Admins and uploaders are responsible for their data, including anonymization and legal basis.",
  },
  verify: { id: "request.verify", defaultMessage: "Verify email and send" },
  send: { id: "request.send", defaultMessage: "Send request" },
  codeLabel: { id: "request.codeLabel", defaultMessage: "Code" },
  resend: { id: "request.resend", defaultMessage: "Send a new code" },
  resent: { id: "request.resent", defaultMessage: "New code sent" },
  edit: { id: "request.edit", defaultMessage: "Edit the request" },
  sentTitle: { id: "request.sentTitle", defaultMessage: "Request sent" },
  another: { id: "request.another", defaultMessage: "Send another request" },
  stepDone: { id: "request.next.done", defaultMessage: "Done" },
  signIn: { id: "request.signIn", defaultMessage: "Sign in" },
  closedTitle: { id: "request.closedTitle", defaultMessage: "No project requests here" },
  closed: {
    id: "request.closed",
    defaultMessage: "Project requests are closed. Contact the operator.",
  },
});

const acceptTerms = defineMessage<{ terms: MessageTag; privacy: MessageTag }>({
  id: "request.acceptTerms",
  defaultMessage:
    "Sending accepts the <terms>terms of use</terms> and <privacy>privacy notice</privacy>.",
});

const codeSent = defineMessage<{ email: string }>({
  id: "request.codeSent",
  defaultMessage: "Code sent to {email} (valid 10 min).",
});

const sentText = defineMessage<{ email: string }>({
  id: "request.sentText",
  defaultMessage:
    "We sent a copy to {email} and will reply there about quotas and duration. Once approved, an invitation follows.",
});

const receivedAt = defineMessage<{ when: string }>({
  id: "request.receivedAt",
  defaultMessage: "Received {when}.",
});

/**
 * Modalities offered as checkboxes. The values are stored as sent and read by superadmins, so
 * they stay fixed whatever the interface language.
 */
const MODALITIES = defineMessages({
  CT: { id: "request.modality.ct", defaultMessage: "CT" },
  MR: { id: "request.modality.mr", defaultMessage: "MR" },
  PET: { id: "request.modality.pet", defaultMessage: "PET" },
  Radiography: { id: "request.modality.radiography", defaultMessage: "Radiography (CR, DX)" },
  Mammography: { id: "request.modality.mammography", defaultMessage: "Mammography" },
  Dental: { id: "request.modality.dental", defaultMessage: "Dental (intraoral, panoramic)" },
  Photographs: { id: "request.modality.photographs", defaultMessage: "Photographs (PNG, JPEG)" },
  "NIfTI or NRRD volumes": {
    id: "request.modality.volumes",
    defaultMessage: "NIfTI or NRRD volumes",
  },
});

const CODE_LENGTH = 8;
/** A code is valid 10 minutes; going back to it is offered for a little less. */
const CODE_VALID_MS = 9 * 60_000;
/** Where this tab keeps the receipt, so a reload still shows that the request went through. */
const RECEIPT_KEY = "ygg.request.receipt";
/** Reuse a verification token only while it has a minute left. */
const TOKEN_MARGIN_MS = 60_000;
const MAX_MODALITIES = 30;
const MAX_MODALITY_LENGTH = 100;

function normalizeCode(value: string): string {
  return value.replace(/\D/g, "").slice(0, CODE_LENGTH);
}

/** The checked modalities, then the typed ones (comma-separated), without duplicates. */
export function requestedModalities(checked: readonly string[], other: string): string[] {
  const typed = other
    .split(",")
    .map((value) => value.trim().slice(0, MAX_MODALITY_LENGTH))
    .filter(Boolean);
  return [...new Set([...checked, ...typed])].slice(0, MAX_MODALITIES);
}

interface Token {
  readonly value: string;
  readonly email: string;
  readonly expiresAt: number;
}

interface Fields {
  requesterName: string;
  institution: string;
  email: string;
  projectTitle: string;
  summary: string;
  modalities: string[];
  otherModalities: string;
  dataVolume: string;
  annotators: number;
  ethics: Ethics | null;
  duration: string;
  support: Support | null;
}

const EMPTY: Fields = {
  requesterName: "",
  institution: "",
  email: "",
  projectTitle: "",
  summary: "",
  modalities: [],
  otherModalities: "",
  dataVolume: "",
  annotators: Number.NaN,
  ethics: null,
  duration: "",
  support: null,
};

function Section({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <fieldset className="grid gap-x-4 gap-y-3 md:grid-cols-2">
      <legend className="mb-3 flex items-center gap-2 text-base font-semibold">
        <span
          aria-hidden
          className="grid size-6 place-items-center border border-line-strong text-xs text-fg"
        >
          {number}
        </span>
        {title}
      </legend>
      {children}
    </fieldset>
  );
}

/** A check-marked line of the hero's list. */
function Point({ children }: { children: ReactNode }) {
  return (
    <li className="flex gap-2">
      <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-muted" />
      <span>{children}</span>
    </li>
  );
}

/** What a project here gives: the dark panel at the start of the page. */
function Hero() {
  return (
    <section
      data-theme="dark"
      className="flex flex-col gap-5 rounded-panel bg-ink-950 p-6 text-fg xl:justify-between xl:p-8"
      data-guide="request-hero"
    >
      <div className="flex flex-col gap-4">
        <h2 className="text-2xl font-semibold tracking-tight">
          <FormattedMessage {...messages.heroTitle} />
        </h2>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.heroText} />
        </p>
        <ul className="flex flex-col gap-2 text-sm">
          <Point>
            <FormattedMessage {...messages.heroDeid} />
          </Point>
          <Point>
            <FormattedMessage {...messages.heroTasks} />
          </Point>
          <Point>
            <FormattedMessage {...messages.heroReaders} />
          </Point>
          <Point>
            <FormattedMessage {...messages.heroRelease} />
          </Point>
        </ul>
      </div>
      <InstitutionName />
    </section>
  );
}

const STEPS = [
  [messages.nextVerify, messages.nextVerifyText],
  [messages.nextReply, messages.nextReplyText],
  [messages.nextInvite, messages.nextInviteText],
  [messages.nextSetUp, messages.nextSetUpText],
] as const;

/** The steps from request to project, and a word for people who only want to join one. */
function Next({ done = 0 }: { done?: number }) {
  const intl = useIntl();
  return (
    <section
      aria-labelledby="request-next"
      className="flex flex-col gap-4 rounded-panel border border-line bg-surface p-6"
      data-guide="request-next"
    >
      <h2 id="request-next" className="text-base font-semibold">
        <FormattedMessage {...messages.nextTitle} />
      </h2>
      <ol className="flex flex-col gap-3">
        {STEPS.map(([title, text], index) => (
          <li
            key={title.id}
            className="flex gap-3"
            aria-current={index === done && done > 0 ? "step" : undefined}
          >
            {index < done ? (
              <span className="grid size-6 shrink-0 place-items-center border border-ok/40 bg-ok/15 text-ok-fg">
                <Check aria-hidden className="size-4" />
                <span className="sr-only">{intl.formatMessage(messages.stepDone)}</span>
              </span>
            ) : (
              <span
                aria-hidden
                className={`grid size-6 shrink-0 place-items-center border text-xs font-semibold ${index === done && done > 0 ? activeCellClasses : "border-line-strong text-fg-muted"}`}
              >
                {index + 1}
              </span>
            )}
            <span className="flex flex-col gap-0.5">
              <span className="text-sm font-medium">
                <FormattedMessage {...title} />
              </span>
              <span className="text-xs text-fg-muted">
                <FormattedMessage {...text} />
              </span>
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-auto flex flex-col gap-0.5 rounded-control bg-subtle p-3 text-sm">
        <span className="font-medium">
          <FormattedMessage {...messages.member} />
        </span>
        <span className="text-xs text-fg-muted">
          <FormattedMessage {...messages.memberText} />
        </span>
      </div>
    </section>
  );
}

/**
 * The page: a top bar (back to sign-in, the demo), the hero, the form (or its outcome) in the
 * middle and what happens next; above 1280px the three columns fill the window and the form
 * scrolls in its own.
 */
function Shell({ children, done = 0 }: { children: ReactNode; done?: number }) {
  const intl = useIntl();
  const signUp = useQuery(instanceQuery).data?.publicSignUp ?? false;
  return (
    <div className="flex min-h-[calc(100dvh-var(--ygg-banner-height,0px))] flex-col bg-canvas text-fg xl:h-[calc(100dvh-var(--ygg-banner-height,0px))]">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface px-4 xl:px-6">
        <Link
          to="/sign-in"
          aria-label={intl.formatMessage(messages.home)}
          className="inline-flex min-h-6 min-w-6 items-center rounded-control outline-none focus-visible:focus-ring"
          data-guide="request-home"
        >
          <Lockup size="sm" className="max-sm:hidden" />
          <Logo size={22} className="sm:hidden" />
        </Link>
        <div className="flex-1" />
        {signUp && (
          <Link
            to="/sign-up"
            className={`${buttonClasses("ghost")} hover:bg-subtle focus-visible:focus-ring`}
            data-guide="request-demo"
          >
            <FormattedMessage {...messages.tryDemo} />
          </Link>
        )}
        <Link
          to="/sign-in"
          className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
          data-guide="request-sign-in"
        >
          <FormattedMessage {...messages.signIn} />
        </Link>
      </header>
      <div className="grid flex-1 gap-4 p-4 xl:min-h-0 xl:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)_minmax(16rem,20rem)] xl:p-6">
        <div className="max-xl:order-2 xl:min-h-0">
          <Hero />
        </div>
        <section className="relative rounded-panel border border-line bg-surface p-4 max-xl:order-1 sm:p-6 xl:min-h-0 xl:overflow-y-auto">
          <div className="mx-auto flex h-full max-w-3xl flex-col gap-5">{children}</div>
        </section>
        <div className="max-xl:order-3 xl:min-h-0">
          <Next done={done} />
        </div>
      </div>
      <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 border-t border-line bg-surface px-4 py-2 text-sm">
        <LegalLinks />
        <DevelopedBy />
        <div className="flex gap-2">
          <LanguageButton guide="request-language" />
          <GuideButton />
          <AboutButton />
        </div>
      </footer>
    </div>
  );
}

function Sent({ receipt, onAnother }: { receipt: Receipt; onAnother: () => void }) {
  const intl = useIntl();
  const heading = useRef<HTMLHeadingElement>(null);
  const signUp = useQuery(instanceQuery).data?.publicSignUp ?? false;
  useEffect(() => heading.current?.focus(), []);
  return (
    <div
      className="flex flex-1 flex-col items-start justify-center gap-4 py-6"
      data-guide="request-sent"
    >
      <span className="grid size-12 place-items-center border border-ok/40 bg-ok/15 text-ok-fg">
        <CircleCheck aria-hidden className="size-7" />
      </span>
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold outline-none">
        <FormattedMessage {...messages.sentTitle} />
      </h1>
      <p className="max-w-prose text-sm">
        <FormattedMessage {...sentText} values={{ email: receipt.email }} />
      </p>
      <p className="text-xs text-fg-muted">
        {intl.formatMessage(receivedAt, {
          when: intl.formatDate(receipt.createdAt, { dateStyle: "medium", timeStyle: "short" }),
        })}
      </p>
      <div className="flex flex-wrap gap-2">
        {signUp && (
          <Link
            to="/sign-up"
            className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
            data-guide="request-sent-demo"
          >
            <FormattedMessage {...messages.tryDemoWait} />
          </Link>
        )}
        <Button variant="ghost" onPress={onAnother} data-guide="request-another">
          <FormattedMessage {...messages.another} />
        </Button>
      </div>
    </div>
  );
}

/** The receipt this tab kept from a request sent before a reload, if any. */
function storedReceipt(): Receipt | null {
  try {
    const text = sessionStorage.getItem(RECEIPT_KEY);
    const value: unknown = text ? JSON.parse(text) : null;
    if (value && typeof value === "object" && "id" in value && "email" in value) {
      return value as Receipt;
    }
  } catch {
    // Unreadable: show the form.
  }
  return null;
}

/** The request form, the email code, then the confirmation. */
export function RequestProjectPage() {
  usePageGuide(TOURS.request);
  const intl = useIntl();
  const instance = useQuery(instanceQuery);
  const legal = useLegalLinks();
  const [fields, setFields] = useState<Fields>(EMPTY);
  const [step, setStep] = useState<"form" | "code">("form");
  const [code, setCode] = useState("");
  const [token, setToken] = useState<Token | null>(null);
  // The address the last code went to, and when: editing the request goes back to that code.
  const [codeFor, setCodeFor] = useState<{ email: string; at: number } | null>(null);
  const [receipt, setReceiptState] = useState<Receipt | null>(storedReceipt);
  const setReceipt = (next: Receipt | null) => {
    setReceiptState(next);
    try {
      if (next) sessionStorage.setItem(RECEIPT_KEY, JSON.stringify(next));
      else sessionStorage.removeItem(RECEIPT_KEY);
    } catch {
      // Storage refused (private mode): the receipt lasts as long as the page.
    }
  };
  const set =
    <K extends keyof Fields>(key: K) =>
    (value: Fields[K]) =>
      setFields((current) => ({ ...current, [key]: value }));
  const email = fields.email.trim();

  const submit = useMutation({
    mutationFn: async (verification: Token) =>
      unwrap(
        await api.POST("/v1/project-requests", {
          body: {
            verificationToken: verification.value,
            requesterName: fields.requesterName.trim(),
            institution: fields.institution.trim(),
            projectTitle: fields.projectTitle.trim(),
            summary: fields.summary.trim(),
            modalities: requestedModalities(fields.modalities, fields.otherModalities),
            dataVolume: fields.dataVolume.trim(),
            annotators: fields.annotators,
            ethics: fields.ethics ?? "pending",
            duration: fields.duration.trim(),
            support: fields.support ?? "hosted",
            locale: currentLocale(),
          },
        }),
      ),
    onSuccess: setReceipt,
    onError: (error) => {
      if (error instanceof ApiError && error.slug === "verification-invalid") {
        // The token is gone: the code step offers a new code.
        setToken(null);
        return;
      }
      // A refused or rate-limited request keeps the token (it is spent only on success).
      setStep("form");
    },
  });
  const requestCode = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/v1/auth/otp", {
          body: { email, purpose: "verify-email", locale: currentLocale() },
        }),
      ),
  });
  const verifyCode = useMutation({
    mutationFn: async (value: string) =>
      unwrap(
        await api.POST("/v1/auth/otp/verify", {
          body: { email, code: value, purpose: "verify-email" },
        }),
      ),
    onSuccess: (result) => {
      if (result.purpose !== "verify-email") return;
      const verified = {
        value: result.verificationToken,
        email,
        expiresAt: Date.parse(result.expiresAt),
      };
      setToken(verified);
      submit.mutate(verified);
    },
  });

  const onForm = (event: FormEvent) => {
    event.preventDefault();
    submit.reset();
    if (token && token.email === email && token.expiresAt - Date.now() > TOKEN_MARGIN_MS) {
      submit.mutate(token);
      return;
    }
    if (codeFor?.email === email && Date.now() - codeFor.at < CODE_VALID_MS) {
      setStep("code");
      return;
    }
    requestCode.mutate(undefined, {
      onSuccess: () => {
        setCode("");
        setCodeFor({ email, at: Date.now() });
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
    submit.reset();
    if (next.length === CODE_LENGTH && !verifyCode.isPending) verifyCode.mutate(next);
  };
  const resend = () =>
    requestCode.mutate(undefined, {
      onSuccess: () => {
        setCode("");
        setCodeFor({ email, at: Date.now() });
        verifyCode.reset();
        submit.reset();
        toasts.add({ title: intl.formatMessage(messages.resent), tone: "ok" }, { timeout: 5000 });
      },
    });

  if (receipt) {
    return (
      <Shell done={1}>
        <Sent
          receipt={receipt}
          onAnother={() => {
            setReceipt(null);
            setFields(EMPTY);
            setToken(null);
            setStep("form");
          }}
        />
      </Shell>
    );
  }
  if (instance.data?.projectRequests === false) {
    return (
      <Shell>
        <div className="flex flex-col gap-3" data-guide="request-closed">
          <h1 className="text-xl font-semibold">
            <FormattedMessage {...messages.closedTitle} />
          </h1>
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.closed} />
          </p>
          <OperatorContact />
          <p className="text-sm">
            <Link
              to="/sign-in"
              className="rounded-control text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
            >
              <FormattedMessage {...messages.signIn} />
            </Link>
          </p>
        </div>
      </Shell>
    );
  }

  const required = fieldError(intl);
  const formError = requestCode.error ?? (step === "form" ? submit.error : null);
  return (
    <Shell>
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">
          <FormattedMessage {...messages.title} />
        </h1>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.intro} />
        </p>
      </header>

      {step === "form" ? (
        <Form onSubmit={onForm} className="flex flex-col gap-6" data-guide="request-form">
          <Section number={1} title={intl.formatMessage(messages.you)}>
            <TextField
              label={intl.formatMessage(messages.name)}
              name="name"
              autoComplete="name"
              isRequired
              errorMessage={required}
              maxLength={200}
              value={fields.requesterName}
              onChange={set("requesterName")}
            />
            <TextField
              label={intl.formatMessage(messages.institution)}
              name="organization"
              autoComplete="organization"
              isRequired
              errorMessage={required}
              maxLength={200}
              value={fields.institution}
              onChange={set("institution")}
            />
            <TextField
              label={intl.formatMessage(messages.email)}
              description={intl.formatMessage(messages.emailHelp)}
              type="email"
              name="email"
              autoComplete="email"
              isRequired
              errorMessage={required}
              maxLength={254}
              className="md:col-span-2"
              value={fields.email}
              onChange={set("email")}
              data-guide="request-email"
            />
          </Section>

          <Section number={2} title={intl.formatMessage(messages.project)}>
            <TextField
              label={intl.formatMessage(messages.projectTitle)}
              className="md:col-span-2"
              isRequired
              errorMessage={required}
              maxLength={200}
              value={fields.projectTitle}
              onChange={set("projectTitle")}
            />
            <TextArea
              label={intl.formatMessage(messages.summary)}
              description={intl.formatMessage(messages.summaryHelp)}
              isRequired
              errorMessage={required}
              maxLength={5000}
              rows={4}
              className="md:col-span-2"
              value={fields.summary}
              onChange={set("summary")}
            />
            <CheckboxGroup
              label={intl.formatMessage(messages.modalities)}
              description={intl.formatMessage(messages.modalitiesHelp)}
              value={fields.modalities}
              onChange={set("modalities")}
              className="md:col-span-2 sm:[&>div]:grid sm:[&>div]:grid-cols-2 sm:[&>div]:gap-x-4"
              data-guide="request-modalities"
            >
              {Object.entries(MODALITIES).map(([value, label]) => (
                <Checkbox key={value} value={value}>
                  {intl.formatMessage(label)}
                </Checkbox>
              ))}
            </CheckboxGroup>
            <TextField
              label={intl.formatMessage(messages.otherModalities)}
              description={intl.formatMessage(messages.otherModalitiesHelp)}
              value={fields.otherModalities}
              onChange={set("otherModalities")}
            />
            <TextField
              label={intl.formatMessage(messages.dataVolume)}
              description={intl.formatMessage(messages.dataVolumeHelp)}
              isRequired
              errorMessage={required}
              maxLength={200}
              value={fields.dataVolume}
              onChange={set("dataVolume")}
            />
            <NumberField
              label={intl.formatMessage(messages.annotators)}
              description={intl.formatMessage(messages.annotatorsHelp)}
              isRequired
              errorMessage={required}
              minValue={1}
              maxValue={100_000}
              step={1}
              value={fields.annotators}
              onChange={set("annotators")}
            />
            <TextField
              label={intl.formatMessage(messages.duration)}
              description={intl.formatMessage(messages.durationHelp)}
              isRequired
              errorMessage={required}
              maxLength={200}
              value={fields.duration}
              onChange={set("duration")}
            />
          </Section>

          <Section number={3} title={intl.formatMessage(messages.approval)}>
            <RadioGroup
              label={intl.formatMessage(messages.ethics)}
              isRequired
              errorMessage={required}
              value={fields.ethics}
              onChange={(value) => set("ethics")(value as Ethics)}
              data-guide="request-ethics"
            >
              <Radio value="approved">{intl.formatMessage(messages.ethicsApproved)}</Radio>
              <Radio value="pending">{intl.formatMessage(messages.ethicsPending)}</Radio>
              <Radio value="not-required">{intl.formatMessage(messages.ethicsNotRequired)}</Radio>
            </RadioGroup>
            <RadioGroup
              label={intl.formatMessage(messages.support)}
              isRequired
              errorMessage={required}
              value={fields.support}
              onChange={(value) => set("support")(value as Support)}
              data-guide="request-support"
            >
              <Radio value="hosted">{intl.formatMessage(messages.supportHosted)}</Radio>
              <Radio value="on-prem">{intl.formatMessage(messages.supportOnPrem)}</Radio>
            </RadioGroup>
          </Section>

          <div
            className="flex flex-col gap-2 rounded-control border border-line bg-subtle p-3 text-sm"
            data-guide="request-responsibility"
          >
            <p>
              <FormattedMessage {...messages.responsibility} />
            </p>
            {legal && (
              <p data-guide="request-terms">
                <FormattedMessage
                  {...acceptTerms}
                  values={{
                    terms: (text) => (
                      <LegalLink href={legal.termsUrl} guide="legal-terms">
                        {text}
                      </LegalLink>
                    ),
                    privacy: (text) => (
                      <LegalLink href={legal.privacyUrl} guide="legal-privacy">
                        {text}
                      </LegalLink>
                    ),
                  }}
                />
              </p>
            )}
          </div>
          <p role="alert" className="text-sm text-error-fg empty:hidden">
            {formError ? errorMessage(intl, formError) : null}
          </p>
          <Button
            type="submit"
            variant="primary"
            className="self-start"
            isPending={requestCode.isPending || submit.isPending}
          >
            <FormattedMessage {...(token?.email === email ? messages.send : messages.verify)} />
          </Button>
        </Form>
      ) : (
        <Form onSubmit={onCode} className="flex max-w-sm flex-col gap-3" data-guide="request-code">
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...codeSent} values={{ email }} />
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
          />
          <Button
            type="submit"
            variant="primary"
            isDisabled={code.length !== CODE_LENGTH}
            isPending={verifyCode.isPending || submit.isPending}
          >
            <FormattedMessage {...messages.send} />
          </Button>
          <div className="flex flex-wrap justify-between gap-2">
            <Button variant="ghost" onPress={resend} isPending={requestCode.isPending}>
              <FormattedMessage {...messages.resend} />
            </Button>
            <Button variant="ghost" onPress={() => setStep("form")}>
              <FormattedMessage {...messages.edit} />
            </Button>
          </div>
          <p role="alert" className="text-sm text-error-fg empty:hidden">
            {requestCode.error
              ? errorMessage(intl, requestCode.error)
              : submit.error
                ? errorMessage(intl, submit.error)
                : null}
          </p>
        </Form>
      )}
    </Shell>
  );
}
