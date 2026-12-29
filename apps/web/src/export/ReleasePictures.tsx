/**
 * A release's pictures and what is covered on them (spec §7): how many boxes black out parts, the
 * way to look through every picture instead of stating the check, what an internal release does
 * with covered parts, and what no box solves, of that only what this release holds.
 */
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { Manifest } from "@yggdrasil/specs";
import { Button, Radio, RadioGroup } from "@yggdrasil/ui";
import { ScanEye } from "lucide-react";
import { useMemo } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { mayBeCovered, type PictureRow, picturesQuery } from "../anonymize/data.ts";
import { startLookThrough } from "../anonymize/lookThrough.ts";
import { checkedOf, nextToCheck } from "../anonymize/order.ts";
import {
  countKinds,
  type UnsupportedCounts,
  unsupported,
  unsupportedText,
} from "../anonymize/supported.ts";
import type { SeriesEntry } from "../data/projectIndex.ts";
import type { Project } from "../projects/data.ts";

const messages = defineMessages({
  look: { id: "export.pictures.look", defaultMessage: "Look through the pictures" },
  or: { id: "export.pictures.or", defaultMessage: "Instead of stating it, look at each one." },
  notEnough: {
    id: "export.pictures.notEnough",
    defaultMessage: "For this release that is not enough: tick the statement too.",
  },
  covered: { id: "export.pictures.covered", defaultMessage: "Covered parts" },
  apply: { id: "export.pictures.apply", defaultMessage: "Black" },
  leave: { id: "export.pictures.leave", defaultMessage: "As they are" },
  limits: { id: "export.pictures.limits", defaultMessage: "What boxes do not solve here" },
  faces: {
    id: "export.pictures.faces",
    defaultMessage: "Faces: a CT or MRI volume of the head can show one in 3D.",
  },
  photos: {
    id: "export.pictures.photos",
    defaultMessage: "Photos: faces, tattoos, a room or a name badge.",
  },
  surfaces: {
    id: "export.pictures.surfaces",
    defaultMessage: "3D surfaces: a scan of a face is a face. Nobody looks through them.",
  },
  text: { id: "export.pictures.text", defaultMessage: "Free-text answers: nobody checks them." },
  sound: { id: "export.pictures.sound", defaultMessage: "Videos: voices in the sound." },
  files: {
    id: "export.pictures.files",
    defaultMessage: "Attached files: they go out as they were attached.",
  },
  lookDerived: { id: "export.pictures.lookDerived", defaultMessage: "Look at them" },
});
const boxesMessage = defineMessage<{ boxes: number; pictures: number }>({
  id: "export.pictures.boxes",
  defaultMessage:
    "{boxes, plural, =0 {No boxes on these pictures.} one {# box is black in the release, on # picture.} other {# boxes are black in the release, on {pictures, plural, one {# picture} other {# pictures}}.}}",
});
const lookedMessage = defineMessage<{ checked: number; total: number }>({
  id: "export.pictures.looked",
  defaultMessage: "{checked} of {total} looked at",
});
const derivedMessage = defineMessage<{ count: number }>({
  id: "export.pictures.derived",
  defaultMessage:
    "{count, plural, one {# picture was made by a processor from a covered one. It has no box and nobody checked it.} other {# pictures were made by processors from covered ones. They have no box and nobody checked them.}}",
});
const unsupportedMessage = defineMessage<{ items: string }>({
  id: "export.pictures.unsupported",
  defaultMessage:
    "Not checked in Yggdrasil, because Anonymize does not support them: {items}. Check them yourself before you tick the statement.",
});

const HEAD = /HEAD|BRAIN|SKULL|FACE|NECK|JAW|ORBIT|SINUS|MAXILL|MANDIB|DENT|EAR|WHOLE ?BODY/i;

const pluginId = (ref: string) => ref.split("@")[0];

/** What of a release's data no box solves. */
export interface Limits {
  readonly faces: boolean;
  readonly photos: boolean;
  readonly surfaces: boolean;
  readonly text: boolean;
  readonly sound: boolean;
  readonly files: boolean;
}

export function limitsOf(
  series: readonly Pick<SeriesEntry, "plugin" | "meta">[],
  /** The tasks taken, with the types the manifest gives them. */
  tasks: readonly Pick<Manifest["tasks"][number], "type">[],
): Limits {
  const header = (one: Pick<SeriesEntry, "meta">, key: string) => one.meta.header?.[key];
  return {
    faces: series.some((one) => {
      if (pluginId(one.plugin) !== "ygg.volume") return false;
      const modality = header(one, "Modality");
      if (modality !== undefined && !["CT", "MR", "PT"].includes(String(modality))) return false;
      const part = header(one, "BodyPartExamined");
      // A file that does not say what it shows may show the head.
      return part === undefined || HEAD.test(String(part));
    }),
    // A photograph: a still picture that no DICOM device wrote.
    photos: series.some(
      (one) => pluginId(one.plugin) === "ygg.image2d" && header(one, "Modality") === undefined,
    ),
    surfaces: series.some(({ plugin }) => pluginId(plugin) === "ygg.mesh"),
    text: tasks.some(({ type }) => pluginId(type) === "ygg.value.text"),
    sound: series.some(({ plugin }) => pluginId(plugin) === "ygg.video"),
    files: tasks.some(({ type }) => pluginId(type) === "ygg.attachment.file"),
  };
}

/** The pictures made from a covered one that nobody covered or checked. */
export function derivedUnchecked(
  series: readonly SeriesEntry[],
  pictures: ReadonlyMap<string, PictureRow>,
): string[] {
  return series.flatMap(({ id, meta }) => {
    const from = meta.derivedFrom && pictures.get(meta.derivedFrom.series);
    const own = pictures.get(id);
    return from && from.covers > 0 && own && own.covers === 0 && !own.checked ? [id] : [];
  });
}

/** The state of a release's pictures: what the page says and whether looking at them is enough. */
export function useReleasePictures(project: Project, series: readonly SeriesEntry[]) {
  const asked = mayBeCovered(project);
  const { data, isPending } = useQuery({ ...picturesQuery(project.id), enabled: asked });
  return useMemo(() => {
    const all = new Map((data ?? []).map((row) => [row.seriesId, row]));
    const held = new Set(series.map(({ id }) => id));
    const pictures = (data ?? []).filter(({ seriesId }) => held.has(seriesId));
    const covered = pictures.filter(({ covers }) => covers > 0);
    const others = countKinds(
      series.flatMap((one) => (one.assetCount > 0 ? [[unsupported(one), 1] as const] : [])),
    );
    const checked = checkedOf(pictures);
    return {
      pending: asked && isPending,
      pictures,
      checked,
      /** What nobody can look at in the Anonymize mode, by kind: it needs the statement. */
      unsupported: others,
      /** Every picture was looked at, there is one, and the release holds nothing else. */
      looked:
        project.anonymize &&
        pictures.length > 0 &&
        checked === pictures.length &&
        others.size === 0,
      boxes: covered.reduce((sum, { covers }) => sum + covers, 0),
      covered: covered.length,
      derived: derivedUnchecked(series, all),
    };
  }, [asked, data, isPending, project.anonymize, series]);
}

export type ReleasePictures = ReturnType<typeof useReleasePictures>;

/** Opens the Workspace on these pictures alone, in the Anonymize mode, at the first to check. */
function useLook(project: Project) {
  const navigate = useNavigate();
  return async (pictures: readonly PictureRow[]) => {
    await startLookThrough(
      project.id,
      pictures.map(({ seriesId }) => seriesId),
    );
    const first = nextToCheck(pictures, undefined) ?? pictures[0];
    await navigate({
      to: "/projects/$projectId/workspace",
      params: { projectId: project.id },
      search: {
        mode: "anonymize",
        look: "release",
        ...(first && { item: first.seriesId }),
      },
    });
  };
}

/** Beside the statement: what the release holds that nobody could check in the app. */
export function UnsupportedNote({ counts }: { counts: UnsupportedCounts }) {
  const intl = useIntl();
  if (counts.size === 0) return null;
  return (
    <p className="text-sm" data-guide="export-unsupported">
      {intl.formatMessage(unsupportedMessage, { items: unsupportedText(intl, counts) })}
    </p>
  );
}

/** The other way to share: every picture looked at, one by one. */
export function LookThrough({
  project,
  state,
  isDisabled,
}: {
  project: Project;
  state: ReleasePictures;
  isDisabled: boolean;
}) {
  const intl = useIntl();
  const look = useLook(project);
  if (!project.anonymize || state.pictures.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-guide="export-look">
      <Button isDisabled={isDisabled} onPress={() => void look(state.pictures)}>
        <ScanEye aria-hidden />
        <FormattedMessage {...messages.look} />
      </Button>
      <span role="status" className="text-sm tabular-nums" data-guide="export-looked">
        {intl.formatMessage(lookedMessage, {
          checked: state.checked,
          total: state.pictures.length,
        })}
      </span>
      {(state.checked === 0 || state.unsupported.size > 0) && (
        <span className="basis-full text-xs text-fg-muted">
          <FormattedMessage {...(state.unsupported.size > 0 ? messages.notEnough : messages.or)} />
        </span>
      )}
    </div>
  );
}

/** An internal release's choice: its covered parts black, or as they are. */
export function CoveredChoice({
  value,
  onChange,
  isDisabled,
}: {
  value: "apply" | "leave";
  onChange: (covers: "apply" | "leave") => void;
  isDisabled: boolean;
}) {
  const intl = useIntl();
  return (
    <RadioGroup
      label={intl.formatMessage(messages.covered)}
      value={value}
      onChange={(next) => onChange(next === "leave" ? "leave" : "apply")}
      isDisabled={isDisabled}
      data-guide="export-covers"
    >
      <Radio value="apply">{intl.formatMessage(messages.apply)}</Radio>
      <Radio value="leave">{intl.formatMessage(messages.leave)}</Radio>
    </RadioGroup>
  );
}

/** How many boxes the release applies, and what they cannot do for it. */
export function PictureNotes({
  project,
  state,
  limits,
  applied,
}: {
  project: Project;
  state: ReleasePictures;
  /** Null for the project's own work, which may hold personal data. */
  limits: Limits | null;
  applied: boolean;
}) {
  const intl = useIntl();
  const look = useLook(project);
  const shown = limits
    ? (["faces", "photos", "surfaces", "text", "sound", "files"] as const).filter(
        (key) => limits[key],
      )
    : [];
  const derived = state.pictures.filter(({ seriesId }) => state.derived.includes(seriesId));
  const counts = project.anonymize || state.boxes > 0;
  if (!counts && shown.length === 0) return null;
  return (
    <div className="flex flex-col gap-2 text-sm" data-guide="export-pictures">
      {counts && applied && (
        <p data-guide="export-boxes">
          {intl.formatMessage(boxesMessage, { boxes: state.boxes, pictures: state.covered })}
        </p>
      )}
      {derived.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" data-guide="export-derived">
          <p className="min-w-0 flex-[1_1_16rem]">
            {intl.formatMessage(derivedMessage, { count: derived.length })}
          </p>
          {project.anonymize && (
            <Button onPress={() => void look(derived)}>
              <FormattedMessage {...messages.lookDerived} />
            </Button>
          )}
        </div>
      )}
      {shown.length > 0 && (
        <div className="flex flex-col gap-1" data-guide="export-limits">
          <p className="font-medium">
            <FormattedMessage {...messages.limits} />
          </p>
          <ul className="flex list-disc flex-col gap-0.5 ps-5 text-fg-muted">
            {shown.map((key) => (
              <li key={key}>
                <FormattedMessage {...messages[key]} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
