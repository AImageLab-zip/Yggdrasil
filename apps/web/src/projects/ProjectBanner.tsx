import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { KEYED } from "../crypto/keys.ts";
import { PictureCanvas } from "../data/PictureCanvas.tsx";
import { bannerQuery } from "../data/pictures.ts";
import { generatedBanner } from "./banner.ts";
import type { Project } from "./data.ts";
import { verifiedManifest } from "./published.ts";

type BannerProject = Pick<Project, "id" | "title" | "status" | "manifestVersion" | "bannerAssetId">;

/** Whether the project's keys may be read: it has been keyed and is not suspended. */
const keyed = (project: Pick<Project, "status">) =>
  project.status !== "shell" && project.status !== "suspended";

/** The plugin of the first modality of the project's verified manifest, if it has one. */
function useFirstModality(project: BannerProject): string | undefined {
  const { data } = useQuery({
    queryKey: [...KEYED, project.id, "banner-modality", project.manifestVersion ?? 0],
    queryFn: async ({ client }) =>
      (await verifiedManifest(client, project.id)).modalities?.[0]?.plugin ?? null,
    enabled: keyed(project) && (project.manifestVersion ?? 0) > 0,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  return data ?? undefined;
}

/** The banner drawn for a project without one (`generatedBanner`). */
export function GeneratedBanner({
  title,
  modality,
  className,
}: {
  title: string;
  modality?: string | undefined;
  className?: string;
}) {
  const id = useId();
  const { from, to, rings } = generatedBanner(title, modality);
  return (
    <svg
      viewBox="0 0 300 100"
      preserveAspectRatio="xMidYMid slice"
      className={className}
      aria-hidden
      data-state="generated"
    >
      <defs>
        <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={from} />
          <stop offset="1" stopColor={to} />
        </linearGradient>
      </defs>
      <rect width="300" height="100" fill={`url(#${id}-fill)`} />
      {/* Each ring is drawn as a square cell: corners are square everywhere (DESIGN.md). */}
      {rings.map((ring) => (
        <rect
          key={`${ring.cx}-${ring.cy}-${ring.r}`}
          x={ring.cx - ring.r}
          y={ring.cy - ring.r}
          width={ring.r * 2}
          height={ring.r * 2}
          fill="none"
          stroke="white"
          strokeOpacity={0.14}
          strokeWidth={6}
        />
      ))}
    </svg>
  );
}

/**
 * The project's banner (spec §4): its banner image decrypted in page memory and drawn on a
 * canvas, or, without one (or while it loads, or when it cannot be read), one generated from
 * the title in the colour of its first modality. Decorative: the title is beside it.
 */
export function ProjectBanner({
  project,
  className,
  guide = "project-banner",
}: {
  project: BannerProject;
  className?: string;
  guide?: string;
}) {
  const assetId = project.bannerAssetId ?? null;
  const picture = useQuery({
    ...bannerQuery(project.id, assetId ?? ""),
    enabled: assetId !== null && keyed(project),
  });
  const modality = useFirstModality(project);
  // The caller gives the width; the height follows.
  const classes = `block aspect-[3/1] overflow-hidden rounded-panel bg-subtle ${className ?? ""}`;
  return (
    <div className={classes} data-guide={guide}>
      {assetId !== null && picture.data ? (
        <PictureCanvas
          picture={picture.data}
          maxSide={1200}
          className="size-full object-cover"
          data-guide={`${guide}-image`}
        />
      ) : (
        <GeneratedBanner title={project.title} modality={modality} className="size-full" />
      )}
    </div>
  );
}
