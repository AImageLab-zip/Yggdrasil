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
 *   of use and the privacy notice. Unset, those pages show placeholders: the software ships no
 *   operator's details.
 * - `YGG_INSTITUTION_NAME`: the institution that runs this installation, as the web app names it
 *   (spec §16). The landing page's hero names it; unset, it names no institution.
 * - `YGG_PUBLIC_SIGN_UP`: the API's setting of the same name. True, the hero offers "Try the demo",
 *   which opens the web app's `/sign-up` route; unset, it does not.
 * - `YGG_DEMO_ACCOUNT_RETENTION_DAYS`: the API's setting of the same name, for the privacy notice.
 *   A number of days (at least 30), idle demo accounts are deleted after it; unset, 0 or empty,
 *   they are kept as other accounts are.
 * - `YGG_LLM_PROVIDER_NAME`: the AI model provider the API's LLM assistant uses, as the privacy
 *   notice names it ("Anthropic"). Unset, the notice says AI models may be used without naming one.
 * - `YGG_TERMS_DATE`: the date (YYYY-MM-DD) the terms of use took effect, printed under them; set,
 *   every operator setting is required. Unset, the terms show no date.
 * - `YGG_PRIVACY_*` (`privacySettings` below): the privacy notice's details from the operator's
 *   data protection officer, each with an optional `_IT` variant for the Italian page.
 *   `YGG_PRIVACY_DATE` (YYYY-MM-DD), printed under the notice, requires every one of them and
 *   every operator setting; unset, the notice shows no date. An unset detail shows a placeholder.
 */

function url(name: string, fallback: string): string {
  const value = process.env[name] || fallback;
  // Throws on a malformed value, so a bad setting fails the build rather than the links.
  return new URL(value).href.replace(/\/$/, "");
}

const optional = (name: string): string | undefined =>
  process.env[name] ? url(name, "") : undefined;

export const siteUrl = url("YGG_SITE_URL", "http://localhost:4321");
export const appUrl = url("YGG_APP_URL", "http://localhost:5173");
export const sourceUrl = url("YGG_SOURCE_URL", "https://github.com/AImageLab-zip/yggdrasil4");
export const statusUrl = optional("YGG_STATUS_URL");
export const securityContact = url("YGG_SECURITY_CONTACT", `${sourceUrl}/security/advisories/new`);

/** The security contact as a reader sees it: a `mailto:` address without its scheme. */
export const securityContactLabel = securityContact.replace(/^mailto:/, "");

/** "Edit page" on the docs, linking into the source host: only when the build asks for it. */
export const editLinks = /^(true|1|yes|on)$/i.test(process.env.YGG_EDIT_LINKS?.trim() ?? "");

/** The public request form of the web app (spec §16; architecture §15, deviation 6). */
export const requestUrl = `${appUrl}/request`;

/** The web app's public sign-up, when the build says the API takes sign-ups (spec §9). */
export const signUpUrl = /^(true|1|yes|on)$/i.test(process.env.YGG_PUBLIC_SIGN_UP?.trim() ?? "")
  ? `${appUrl}/sign-up`
  : undefined;

/** Days idle demo accounts are kept, when the API deletes them (spec §9); else undefined. */
export const demoAccountRetentionDays = ((): number | undefined => {
  const value = process.env.YGG_DEMO_ACCOUNT_RETENTION_DAYS?.trim() ?? "";
  if (value === "" || value === "0") return undefined;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 30) {
    throw new Error(
      `YGG_DEMO_ACCOUNT_RETENTION_DAYS: "${value}" is not 0 or a number of days >= 30`,
    );
  }
  return days;
})();

/** The privacy notice's retention line for demo accounts, in English and in Italian. */
export const demoAccountRetention =
  demoAccountRetentionDays === undefined
    ? "As for any account (above)."
    : `While you are a member of a project, have a pending invitation or a request to join waiting; otherwise deleted ${demoAccountRetentionDays} days after your last sign-in or use, with your sessions, passkeys and keys.`;

export const demoAccountRetentionIt =
  demoAccountRetentionDays === undefined
    ? "Come per ogni account (sopra)."
    : `Finché sei membro di un progetto, hai un invito in sospeso o una richiesta di partecipazione in attesa; altrimenti è eliminato ${demoAccountRetentionDays} giorni dopo l'ultimo accesso o utilizzo, con le tue sessioni, passkey e chiavi.`;

/** A file or directory of the repository, on the source host, at the default branch. */
export const sourceFile = (path: string): string =>
  `${sourceUrl}/${path.endsWith("/") ? "tree" : "blob"}/main/${path.replace(/\/$/, "")}`;

const text = (name: string): string | undefined => process.env[name]?.trim() || undefined;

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

/** The operator's details, or the placeholders an operator fills in (spec §16). */
export const operator = {
  name: text("YGG_OPERATOR") ?? "[PLACEHOLDER: the operator, the institution running this service]",
  address: text("YGG_OPERATOR_ADDRESS") ?? "[PLACEHOLDER: the operator's address]",
  email: text("YGG_OPERATOR_EMAIL"),
  courts: text("YGG_OPERATOR_COURTS") ?? "[PLACEHOLDER: the courts with jurisdiction]",
};

/** `operator` for the Italian pages: the same settings, the placeholders in Italian. */
export const operatorIt = {
  name:
    text("YGG_OPERATOR") ?? "[SEGNAPOSTO: il gestore, l'istituzione che gestisce questo servizio]",
  address: text("YGG_OPERATOR_ADDRESS") ?? "[SEGNAPOSTO: l'indirizzo del gestore]",
  email: text("YGG_OPERATOR_EMAIL"),
  courts: text("YGG_OPERATOR_COURTS") ?? "[SEGNAPOSTO: il foro competente]",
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

const OPERATOR_SETTINGS = [
  "YGG_OPERATOR",
  "YGG_OPERATOR_ADDRESS",
  "YGG_OPERATOR_EMAIL",
  "YGG_OPERATOR_COURTS",
] as const;

/** The day the terms of use took effect ("10 October 2026"), or undefined when the build sets none. */
export const termsInForce = inForce("YGG_TERMS_DATE", OPERATOR_SETTINGS, "en-GB");

/** `termsInForce` for the Italian pages ("10 ottobre 2026"). */
export const termsInForceIt = inForce("YGG_TERMS_DATE", OPERATOR_SETTINGS, "it-IT");

/**
 * The privacy notice's details: each setting, with its placeholder in English and in Italian.
 * They are the operator's, from its data protection officer's review; the software ships none.
 */
const privacySettings = {
  dpo: [
    "YGG_PRIVACY_DPO",
    "the DPO's name or office, and email address",
    "nome o ufficio dell'RPD e indirizzo email",
  ],
  basisResearch: [
    "YGG_PRIVACY_BASIS_RESEARCH",
    "the legal basis, for example Art. 6(1)(e) and 9(2)(j), scientific research in the public interest",
    "la base giuridica, per esempio art. 6, par. 1, lett. e) e art. 9, par. 2, lett. j), ricerca scientifica nel pubblico interesse",
  ],
  basisAccounts: [
    "YGG_PRIVACY_BASIS_ACCOUNTS",
    "the legal basis, for example Art. 6(1)(b), performance of the terms of use",
    "la base giuridica, per esempio art. 6, par. 1, lett. b), esecuzione delle condizioni d'uso",
  ],
  basisRequests: [
    "YGG_PRIVACY_BASIS_REQUESTS",
    "the legal basis, for example Art. 6(1)(b), steps taken at your request before an agreement",
    "la base giuridica, per esempio art. 6, par. 1, lett. b), misure precontrattuali adottate su tua richiesta",
  ],
  basisSecurity: [
    "YGG_PRIVACY_BASIS_SECURITY",
    "the legal basis, for example Art. 6(1)(f) legitimate interest, or 6(1)(e) for a public body",
    "la base giuridica, per esempio art. 6, par. 1, lett. f), legittimo interesse, oppure art. 6, par. 1, lett. e), per un ente pubblico",
  ],
  accountRetention: [
    "YGG_PRIVACY_ACCOUNT_RETENTION",
    "how long an unused account is kept, and how to ask for its deletion",
    "per quanto tempo è conservato un account inutilizzato e come chiederne la cancellazione",
  ],
  logRetention: [
    "YGG_PRIVACY_LOG_RETENTION",
    "log retention, for example 30 days",
    "conservazione dei log, per esempio 30 giorni",
  ],
  backupRetention: [
    "YGG_PRIVACY_BACKUP_RETENTION",
    "backup retention, for example 90 days",
    "conservazione dei backup, per esempio 90 giorni",
  ],
  hosting: [
    "YGG_PRIVACY_HOSTING",
    "the infrastructure provider, for example the operator's own data centre",
    "il fornitore dell'infrastruttura, per esempio il data center del gestore",
  ],
  emailProvider: ["YGG_PRIVACY_EMAIL_PROVIDER", "the SMTP provider", "il fornitore SMTP"],
} as const;

type PrivacyDetails = Record<keyof typeof privacySettings, string>;

function privacyDetails(italian: boolean): PrivacyDetails {
  return Object.fromEntries(
    Object.entries(privacySettings).map(([key, [name, en, it]]) => [
      key,
      italian
        ? (text(`${name}_IT`) ?? text(name) ?? `[SEGNAPOSTO: ${it}]`)
        : (text(name) ?? `[PLACEHOLDER: ${en}]`),
    ]),
  ) as PrivacyDetails;
}

/** The privacy notice's details, or the placeholders an operator fills in. */
export const privacy = privacyDetails(false);

/** `privacy` for the Italian pages: the `_IT` settings, else the English ones. */
export const privacyIt = privacyDetails(true);

const PRIVACY_REQUIRED = [
  ...OPERATOR_SETTINGS,
  ...Object.values(privacySettings).map(([name]) => name),
];

/** The day the privacy notice took effect, or undefined when the build sets none. */
export const privacyInForce = inForce("YGG_PRIVACY_DATE", PRIVACY_REQUIRED, "en-GB");

/** `privacyInForce` for the Italian pages. */
export const privacyInForceIt = inForce("YGG_PRIVACY_DATE", PRIVACY_REQUIRED, "it-IT");
