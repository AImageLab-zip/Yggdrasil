// A published version whose config the stricter 1.72.0 schema refuses is still read
// (`onlyConfigErrors`); any other schema failure is not.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { onlyConfigErrors, validate } from "../src/index.ts";

const invalid = path.resolve(import.meta.dirname, "../fixtures/manifest/v1/invalid");
const errorsOf = (file: string) => {
  const result = validate(
    "urn:ygg:schema:manifest:1",
    JSON.parse(readFileSync(path.join(invalid, file), "utf8")),
  );
  if (result.ok) throw new Error(`${file} validates`);
  return result.errors;
};

describe("onlyConfigErrors", () => {
  it.each([
    "angle-config-unknown-key.json",
    "temporal-phases-without-config.json",
    "ontology-term-form-field-without-terms.json",
    "labelmap-config-unknown-key.json",
  ])("reads a version whose only problems are configs: %s", (file) => {
    expect(onlyConfigErrors(errorsOf(file))).toBe(true);
  });

  it.each([
    "series-task-without-modality.json",
    "task-without-name.json",
    "correction-on-geometry.json",
    "unknown-top-level-field.json",
  ])("refuses any other problem: %s", (file) => {
    expect(onlyConfigErrors(errorsOf(file))).toBe(false);
  });
});
