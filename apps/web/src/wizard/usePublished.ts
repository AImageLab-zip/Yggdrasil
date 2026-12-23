/**
 * The published version an edit starts from, as Settings and the conversation about a published
 * project (`guided/`) read it: its exact text, checked against the project's verified log, and
 * the same text with the names and guidelines this app could open.
 */
import { useQuery } from "@tanstack/react-query";
import type { Project } from "../projects/data.ts";
import { manifestQuery } from "../projects/published.ts";
import { hasEncryptedText, openedManifestQuery } from "./text.ts";

export interface PublishedText {
  /** The latest version's number; 0 before the first. */
  readonly version: number;
  /** The manifest's bytes as the server holds them. */
  readonly exact: string | undefined;
  /** The version as members read it, which an edit starts from. */
  readonly base: string | undefined;
  /** Whether it encrypts its names and guidelines. */
  readonly encrypted: boolean;
  readonly loaded: boolean;
  readonly error: unknown;
}

export function usePublishedText(project: Project): PublishedText {
  const version = project.manifestVersion ?? 0;
  const published = useQuery({ ...manifestQuery(project.id, version), enabled: version > 0 });
  const exact = published.data?.manifest;
  const opened = useQuery({
    ...openedManifestQuery(project.id, version, exact ?? ""),
    enabled: exact !== undefined,
  });
  return {
    version,
    exact,
    base: opened.data?.text,
    encrypted: opened.data?.encrypted ?? hasEncryptedText(exact ?? ""),
    loaded: version === 0 || (exact !== undefined && !opened.isPending),
    error: published.error ?? opened.error,
  };
}
