/**
 * Which legal texts this build publishes, from its settings. `ygg_api.legal_notices` judges the
 * same settings by the same rule, since the API keeps public sign-up closed while a text is missing;
 * `cases.json` holds both to it (`scripts/check-notices.ts`, `apps/api/tests/test_legal_texts.py`).
 *
 * A text with an address of its own (`YGG_PRIVACY_URL`, `YGG_TERMS_URL`) is the operator's and takes
 * the place of the bundled one. The bundled privacy notice is written for an operator in the
 * European Union: with `YGG_PRIVACY_EU` no it is never published. Otherwise a bundled text is
 * published once every detail it states is set.
 */
export type Env = Record<string, string | undefined>;

export const OPERATOR_SETTINGS = [
  "YGG_OPERATOR",
  "YGG_OPERATOR_ADDRESS",
  "YGG_OPERATOR_EMAIL",
  "YGG_OPERATOR_COURTS",
] as const;

/** The privacy notice's own details, from the operator's data protection officer. */
export const PRIVACY_SETTINGS = {
  dpo: "YGG_PRIVACY_DPO",
  basisResearch: "YGG_PRIVACY_BASIS_RESEARCH",
  basisAccounts: "YGG_PRIVACY_BASIS_ACCOUNTS",
  basisRequests: "YGG_PRIVACY_BASIS_REQUESTS",
  basisSecurity: "YGG_PRIVACY_BASIS_SECURITY",
  accountRetention: "YGG_PRIVACY_ACCOUNT_RETENTION",
  logRetention: "YGG_PRIVACY_LOG_RETENTION",
  backupRetention: "YGG_PRIVACY_BACKUP_RETENTION",
  hosting: "YGG_PRIVACY_HOSTING",
  emailProvider: "YGG_PRIVACY_EMAIL_PROVIDER",
} as const;

export const text = (env: Env, name: string): string | undefined => env[name]?.trim() || undefined;

/** A yes or no, in the words the API's settings take; undefined while unset. */
export function flag(env: Env, name: string): boolean | undefined {
  const value = text(env, name)?.toLowerCase();
  if (value === undefined) return undefined;
  if (["1", "true", "t", "yes", "y", "on"].includes(value)) return true;
  if (["0", "false", "f", "no", "n", "off"].includes(value)) return false;
  throw new Error(`${name}: "${value}" is neither yes nor no`);
}

/** A period in days, as the API's setting of the same name; undefined when unset or 0. */
export function days(env: Env, name: string, least: number): number | undefined {
  const value = text(env, name) ?? "0";
  if (value === "0") return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < least) {
    throw new Error(`${name}: "${value}" is not 0 or a number of days >= ${least}`);
  }
  return number;
}

/** Days after which the server deletes unused accounts; undefined while it only lists them. */
export const accountRetentionDays = (env: Env): number | undefined => {
  const period = days(env, "YGG_ACCOUNT_RETENTION_DAYS", 90);
  return flag(env, "YGG_ACCOUNT_RETENTION_APPLY") ? period : undefined;
};

/** Days `ygg-admin backup --prune` keeps the past; undefined when it keeps the last state only. */
export const backupRetentionDays = (env: Env): number | undefined =>
  days(env, "YGG_BACKUP_RETENTION_DAYS", 1);

/** The details the bundled privacy notice needs: those a setting of the server states need none. */
export function privacyRequired(env: Env): string[] {
  const stated: string[] = [
    ...(accountRetentionDays(env) ? [PRIVACY_SETTINGS.accountRetention] : []),
    ...(backupRetentionDays(env) ? [PRIVACY_SETTINGS.backupRetention] : []),
  ];
  return [...OPERATOR_SETTINGS, ...Object.values(PRIVACY_SETTINGS)].filter(
    (name) => !stated.includes(name),
  );
}

export interface LegalText {
  /** Where the operator publishes its own. */
  readonly url?: string;
  /** The settings to set before there is one; empty: it is published. */
  readonly missing: readonly string[];
}

const unset = (env: Env, names: readonly string[]) => names.filter((name) => !text(env, name));

function own(env: Env, name: string): LegalText | undefined {
  const value = text(env, name);
  if (!value) return undefined;
  if (new URL(value).protocol !== "https:") throw new Error(`${name}: "${value}" is not https`);
  return { url: value, missing: [] };
}

export const terms = (env: Env): LegalText =>
  own(env, "YGG_TERMS_URL") ?? { missing: unset(env, OPERATOR_SETTINGS) };

export const privacy = (env: Env): LegalText =>
  own(env, "YGG_PRIVACY_URL") ?? {
    missing:
      flag(env, "YGG_PRIVACY_EU") === false
        ? ["YGG_PRIVACY_URL"]
        : unset(env, privacyRequired(env)),
  };

/** Every setting a text still waits for. */
export const missing = (env: Env): string[] => [
  ...new Set([...terms(env).missing, ...privacy(env).missing]),
];

const UNIT_DAYS: [RegExp, number][] = [
  [/^(days?|giorn[oi])/i, 1],
  [/^(weeks?|settiman[ae])/i, 7],
  [/^(months?|mes[ei])/i, 30],
  [/^(years?|ann[oi])/i, 365],
];

/** The longest period a text names, in days; undefined when it names none in digits. */
export function statedDays(value: string): number | undefined {
  const found = [...value.matchAll(/(\d+)\s*(\p{L}+)/gu)].flatMap(([, count, unit]) => {
    const size = UNIT_DAYS.find(([name]) => name.test(unit ?? ""))?.[1];
    return size ? [Number(count) * size] : [];
  });
  return found.length > 0 ? Math.max(...found) : undefined;
}

/** Refuses a stated backup period shorter than what the server's own backups keep. */
export function checkBackupPeriod(env: Env): void {
  const kept = backupRetentionDays(env);
  if (!kept) return;
  for (const name of [PRIVACY_SETTINGS.backupRetention, `${PRIVACY_SETTINGS.backupRetention}_IT`]) {
    const stated = statedDays(text(env, name) ?? "");
    if (stated !== undefined && stated < kept) {
      throw new Error(
        `${name} says ${stated} days, but YGG_BACKUP_RETENTION_DAYS keeps backups for ${kept}`,
      );
    }
  }
}
