/**
 * Holds `src/legal/notices.ts` to `src/legal/cases.json`, as `apps/api/tests/test_legal_texts.py`
 * does the API: both must judge an installation's legal texts complete, or not, alike.
 */
import { deepStrictEqual, strictEqual, throws } from "node:assert";
import table from "../src/legal/cases.json" with { type: "json" };
import { checkBackupPeriod, type Env, missing, statedDays } from "../src/legal/notices.ts";

const complete: Env = table.complete;
const without = (names: readonly string[]): Env =>
  Object.fromEntries(Object.entries(complete).filter(([name]) => !names.includes(name)));

deepStrictEqual(missing(complete), []);
for (const name of Object.keys(complete)) deepStrictEqual(missing(without([name])), [name], name);
for (const one of table.cases) {
  deepStrictEqual(missing({ ...without(one.unset), ...one.set }), one.missing, one.name);
}

strictEqual(statedDays("for 2 months, 90 days in all"), 90);
strictEqual(statedDays("90 giorni"), 90);
strictEqual(statedDays("3 mesi"), 90);
strictEqual(statedDays("as long as needed"), undefined);
const backups = (stated: string) => ({
  YGG_BACKUP_RETENTION_DAYS: "90",
  YGG_PRIVACY_BACKUP_RETENTION: stated,
});
throws(() => checkBackupPeriod(backups("30 days")), /keeps backups for 90/);
throws(
  () => checkBackupPeriod({ ...backups("120 days"), YGG_PRIVACY_BACKUP_RETENTION_IT: "30 giorni" }),
  /_IT says 30 days/,
);
for (const stated of ["90 days", "3 months", "120 days", "until replaced"]) {
  checkBackupPeriod(backups(stated));
}
console.log(`Notices: ${table.cases.length + Object.keys(complete).length} cases hold.`);
