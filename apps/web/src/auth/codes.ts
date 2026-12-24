/** The codes people type to sign in, as the server takes them. */

export const EMAIL_CODE_LENGTH = 8;
export const APP_CODE_LENGTH = 6;
/** Characters of a recovery code, its dashes aside. */
export const RECOVERY_CODE_LENGTH = 16;

/** A recovery code as it is shown, in capitals and groups of four, while it is typed or pasted. */
export function recoveryCode(value: string): string {
  const letters = value
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .slice(0, RECOVERY_CODE_LENGTH);
  return letters.match(/.{1,4}/g)?.join("-") ?? "";
}
