/**
 * Reading a published manifest version. Since 1.72.0 the manifest schema checks every built-in
 * type's task config, where before it checked the MVP types' only; a version published before may
 * hold a config the schema now refuses. Such a version stays readable: publishing it again is
 * what the stricter check is for (its problems point into `/tasks/N/config`), never reading it.
 */
import type { ErrorObject } from "ajv";

/** A task or clinical form field: `/tasks/3`, `/structure/clinicalForm/0`. */
const ITEM = /^\/(?:tasks|structure\/clinicalForm)\/[0-9]+$/;
/** Inside one's config: `/tasks/3/config`, `/tasks/3/config/labels/0/color`. */
const CONFIG = /^\/(?:tasks|structure\/clinicalForm)\/[0-9]+\/config(?:\/|$)/;

/**
 * Whether every error of a manifest's validation lies in the config of a task or clinical form
 * field (a missing config, a config member, or the `if` that wraps them): a published version
 * with only these is read as it is.
 */
export function onlyConfigErrors(errors: readonly ErrorObject[]): boolean {
  return errors.every(
    (error) =>
      CONFIG.test(error.instancePath) ||
      (ITEM.test(error.instancePath) &&
        (error.keyword === "if" ||
          (error.keyword === "required" &&
            (error.params as { missingProperty?: string }).missingProperty === "config"))),
  );
}
