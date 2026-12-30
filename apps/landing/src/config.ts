/**
 * Build-time settings of the landing site and docs. Everything is static: these values are read
 * once, when `astro build` runs, and end up as plain links in the HTML.
 *
 * - `YGG_SITE_URL`: where this site is served (canonical URLs, the sitemap, security.txt).
 * - `YGG_APP_URL`: the web app; "Request a project" opens its `/request` route.
 * - `YGG_SOURCE_URL`: the source of the running version (AGPL §13), as for the web app. A fork
 *   points it at its own repository.
 * - `YGG_STATUS_URL`: the status page, if the operator has one. Unset, the footer omits the link.
 * - `YGG_SECURITY_CONTACT`: where vulnerabilities are reported (security.txt `Contact`), an
 *   `https:` page or a `mailto:` address. Defaults to GitHub's private vulnerability reporting on `YGG_SOURCE_URL`; a
 *   fork whose repository is elsewhere sets it.
 * - `YGG_EDIT_LINKS`: true to show "Edit page" on the docs, linking into `YGG_SOURCE_URL`. Off by
 *   default.
 * - `YGG_OPERATOR`, `YGG_OPERATOR_ADDRESS`, `YGG_OPERATOR_EMAIL`, `YGG_OPERATOR_COURTS`: the
 *   institution that runs this installation for its own projects (spec §16), named in the terms
 *   of use and the privacy notice. While one is unset, those pages only say that the text is not
 *   published yet (`legal/notices.ts`): the software ships no operator's details.
 * - `YGG_PRIVACY_EU`: whether the operator is in the European Union. No: the bundled notice, which
 *   is written under the GDPR, is not published, and `YGG_PRIVACY_URL` names the operator's own.
 * - `YGG_PRIVACY_URL`, `YGG_TERMS_URL`: the operator's own texts. The site links them, and
 *   `/privacy/` and `/terms/` lead there.
 * - `YGG_INSTITUTION_NAME`: the institution that runs this installation, as the web app names it
 *   (spec §16). The landing page's hero names it; unset, it names no institution.
 * - `YGG_PUBLIC_SIGN_UP`: the API's setting of the same name. True, the hero offers "Try the demo",
 *   which opens the web app's `/sign-up` route; unset, it offers the docs there.
 * - `YGG_DEMO_ACCOUNT_RETENTION_DAYS`: the API's setting of the same name, for the privacy notice.
 *   A number of days (at least 30), idle demo accounts are deleted after it; unset, 0 or empty,
 *   they are kept as other accounts are.
 * - `YGG_ACCOUNT_RETENTION_DAYS` with `YGG_ACCOUNT_RETENTION_APPLY`, `YGG_BACKUP_RETENTION_DAYS`: the
 *   API's settings of the same names. The privacy notice states what they do: the period of unused
 *   accounts always comes from them once the server deletes accounts, and that of backups unless
 *   the operator states a longer one.
 * - `YGG_LLM_PROVIDER_NAME`: the AI model provider the API's LLM assistant uses, as the privacy
 *   notice names it ("Anthropic"). Unset, the notice says AI models may be used without naming one.
 * - `YGG_TERMS_DATE`: the date (YYYY-MM-DD) the terms of use took effect, printed under them; set,
 *   every operator setting is required. Unset, the terms show no date.
 * - `YGG_PRIVACY_*` (`privacySettings` below): the privacy notice's details from the operator's
 *   data protection officer, each with an optional `_IT` variant for the Italian page.
 *   `YGG_PRIVACY_DATE` (YYYY-MM-DD), printed under the notice, requires every one of them and
 *   every operator setting; unset, the notice shows no date.
 */
import * as notices from "./legal/notices.ts";

function url(name: string, fallback: string): string {
  const value = process.env[name] || fallback;
  // Throws on a malformed value, so a bad setting fails the build rather than the links.
  return new URL(value).href.replace(/\/$/, "");
}

const optional = (name: string): string | undefined =>
  process.env[name] ? url(name, "") : undefined;

export const siteUrl = url("YGG_SITE_URL", "http://localhost:4321");
export const appUrl = url("YGG_APP_URL", "http://localhost:5173");
export const sourceUrl = url("YGG_SOURCE_URL", "https://github.com/AImageLab-zip/Yggdrasil");
export const statusUrl = optional("YGG_STATUS_URL");
export const securityContact = url("YGG_SECURITY_CONTACT", `${sourceUrl}/security/advisories/new`);

/** The security contact as a reader sees it: a `mailto:` address without its scheme. */
export const securityContactLabel = securityContact.replace(/^mailto:/, "");

/** "Edit page" on the docs, linking into the source host: only when the build asks for it. */
export const editLinks = /^(true|1|yes|on)$/i.test(process.env.YGG_EDIT_LINKS?.trim() ?? "");

/** The public request form of the web app (spec §16; architecture §15, deviation 6). */
export const requestUrl = `${appUrl}/request`;

/** The privacy notice and the terms of use: whether they are published, and where. */
export const legal = {
  privacy: notices.privacy(process.env),
  terms: notices.terms(process.env),
};

/** The settings the legal texts still wait for; while there is one, the API takes no sign-ups. */
export const missingNotices = notices.missing(process.env);

/** The bundled legal texts this build leaves out: the operator has its own, or details are unset. */
export const withheldPages = (["privacy", "terms"] as const).filter(
  (page) => legal[page].url || legal[page].missing.length > 0,
);

/** The web app's public sign-up, when the build says the API takes sign-ups (spec §9). */
export const signUpUrl =
  notices.flag(process.env, "YGG_PUBLIC_SIGN_UP") && missingNotices.length === 0
    ? `${appUrl}/sign-up`
    : undefined;

/** Days idle demo accounts are kept, when the API deletes them (spec §9); else undefined. */
export const demoAccountRetentionDays = notices.days(
  process.env,
  "YGG_DEMO_ACCOUNT_RETENTION_DAYS",
  30,
);

/** The privacy notice's retention line for demo accounts, in English and in Italian. */
export const demoAccountRetention =
  demoAccountRetentionDays === undefined
    ? "As for any account (above)."
    : `While you are a member of a project, have a pending invitation or a request to join waiting; otherwise deleted ${demoAccountRetentionDays} days after your last sign-in or use, with your sessions and keys.`;

export const demoAccountRetentionIt =
  demoAccountRetentionDays === undefined
    ? "Come per ogni account (sopra)."
    : `Finché sei membro di un progetto, hai un invito in sospeso o una richiesta di partecipazione in attesa; altrimenti è eliminato ${demoAccountRetentionDays} giorni dopo l'ultimo accesso o utilizzo, con le tue sessioni e chiavi.`;

/** A file or directory of the repository, on the source host, at the default branch. */
export const sourceFile = (path: string): string =>
  `${sourceUrl}/${path.endsWith("/") ? "tree" : "blob"}/main/${path.replace(/\/$/, "")}`;

const text = (name: string): string | undefined => notices.text(process.env, name);

/** The institution that runs this installation, unset in a build that names none. */
export const institutionName = text("YGG_INSTITUTION_NAME");

/** The AI model provider the privacy notice names, unset in a build that names none. */
export const llmProviderName = text("YGG_LLM_PROVIDER_NAME");

/**
 * Where the assistant's texts go, in the operator's words (for a model run in house, or with more to
 * say than a name), in place of "the model's provider"; the Italian text falls back to the English.
 */
export const assistantRecipient = text("YGG_PRIVACY_ASSISTANT");
export const assistantRecipientIt = text("YGG_PRIVACY_ASSISTANT_IT") ?? assistantRecipient;

/** The operator's name, unset in a build that names no operator. */
export const operatorName = text("YGG_OPERATOR");

/** The operator's details (spec §16); the texts that state them are published once all are set. */
export const operator = {
  name: text("YGG_OPERATOR"),
  address: text("YGG_OPERATOR_ADDRESS"),
  email: text("YGG_OPERATOR_EMAIL"),
  courts: text("YGG_OPERATOR_COURTS"),
};

/** The date setting `name` as a long date in `locale`, once every setting in `required` is set. */
function inForce(name: string, required: readonly string[], locale: string): string | undefined {
  const value = text(name);
  if (!value) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${name}: "${value}" is not a YYYY-MM-DD date`);
  }
  const missing = required.filter((setting) => !text(setting));
  if (missing.length > 0) throw new Error(`${name} needs ${missing.join(", ")}`);
  return new Date(value).toLocaleDateString(locale, { dateStyle: "long", timeZone: "UTC" });
}

/** The day the terms of use took effect ("10 October 2026"), or undefined when the build sets none. */
export const termsInForce = inForce("YGG_TERMS_DATE", notices.OPERATOR_SETTINGS, "en-GB");

/** `termsInForce` for the Italian pages ("10 ottobre 2026"). */
export const termsInForceIt = inForce("YGG_TERMS_DATE", notices.OPERATOR_SETTINGS, "it-IT");

notices.checkBackupPeriod(process.env);

type PrivacyDetails = Record<keyof typeof notices.PRIVACY_SETTINGS, string | undefined>;

/** What the server's own settings state, in place of the operator's words. */
function stated(italian: boolean): Partial<PrivacyDetails> {
  const accounts = notices.accountRetentionDays(process.env);
  const backups = notices.backupRetentionDays(process.env);
  return {
    ...(accounts && {
      accountRetention: italian
        ? `eliminato quando nessuno lo usa da ${accounts} giorni, e non prima di 30 giorni da un'email che te lo dice; accedere lo conserva. È tenuto più a lungo se è sospeso, se amministra questo servizio, se un progetto dimostrativo non può lasciarlo andare (per esempio il suo unico amministratore) o se il tuo server di posta rifiuta l'email`
        : `deleted once nobody has used it for ${accounts} days, and no sooner than 30 days after an email that tells you; signing in keeps it. It is kept longer if it is suspended, if it administers this service, if a demo project cannot let it go (its only admin, for example) or if your mail server refuses the email`,
    }),
    ...(backups &&
      !text(notices.PRIVACY_SETTINGS.backupRetention) && {
        backupRetention: italian ? `${backups} giorni` : `${backups} days`,
      }),
  };
}

function privacyDetails(italian: boolean): PrivacyDetails {
  const details = Object.fromEntries(
    Object.entries(notices.PRIVACY_SETTINGS).map(([key, name]) => [
      key,
      (italian ? text(`${name}_IT`) : undefined) ?? text(name),
    ]),
  ) as PrivacyDetails;
  return { ...details, ...stated(italian) };
}

/**
 * The privacy notice's details: the operator's, from its data protection officer's review (the
 * software ships none), and what the server's own settings state.
 */
export const privacy = privacyDetails(false);

/** `privacy` for the Italian pages: the `_IT` settings, else the English ones. */
export const privacyIt = privacyDetails(true);

/** The bundled notice's date needs its details; without the notice it dates nothing. */
const privacyDate = (locale: string) =>
  legal.privacy.url || notices.flag(process.env, "YGG_PRIVACY_EU") === false
    ? undefined
    : inForce("YGG_PRIVACY_DATE", notices.privacyRequired(process.env), locale);

/** The day the privacy notice took effect, or undefined when the build sets none. */
export const privacyInForce = privacyDate("en-GB");

/** `privacyInForce` for the Italian pages. */
export const privacyInForceIt = privacyDate("it-IT");
