/**
 * The project's banner image in the wizard's Basics step (spec §11 step 2): pick a PNG or JPEG
 * picture, move the 3:1 crop along the picture, then store it (`projects/banner.ts`), which
 * replaces the banner before at once, with no new manifest version. Removing it deletes it.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Slider } from "@yggdrasil/ui";
import { ImagePlus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { ExampleRefused } from "../guides/examples.ts";
import {
  BANNER_HEIGHT,
  BANNER_WIDTH,
  cropOf,
  drawCrop,
  loadBannerSource,
  removeBanner,
  storeBanner,
} from "../projects/banner.ts";
import { type Project, projectKeysQuery } from "../projects/data.ts";
import { ProjectBanner } from "../projects/ProjectBanner.tsx";
import { Failure, GoToStep, Notice, Section } from "./parts.tsx";

const messages = defineMessages({
  title: { id: "wizard.banner.title", defaultMessage: "Banner" },
  text: {
    id: "wizard.banner.text",
    defaultMessage:
      "Shown on the project's card and page. PNG or JPEG up to 20 MB, cropped to 3:1, stripped of metadata and encrypted on this device: only members see it. Without one, a pattern is drawn. Never put patient data in it.",
  },
  later: {
    id: "wizard.banner.later",
    defaultMessage: "Needs encryption on.",
  },
  choose: { id: "wizard.banner.choose", defaultMessage: "Choose a picture" },
  remove: { id: "wizard.banner.remove", defaultMessage: "Remove the banner" },
  position: { id: "wizard.banner.position", defaultMessage: "Crop position" },
  preview: { id: "wizard.banner.preview", defaultMessage: "The banner as it will be stored" },
  use: { id: "wizard.banner.use", defaultMessage: "Use as banner" },
  cancel: { id: "wizard.banner.cancel", defaultMessage: "Cancel" },
  storing: { id: "wizard.banner.storing", defaultMessage: "Encrypting and uploading the banner…" },
  tooLarge: {
    id: "wizard.banner.tooLarge",
    defaultMessage: "The picture is larger than 20 MB.",
  },
  format: {
    id: "wizard.banner.format",
    defaultMessage: "Not a PNG or JPEG picture this browser can read.",
  },
});

/** The preview's size, in canvas pixels. */
const PREVIEW_WIDTH = BANNER_WIDTH / 2;
const PREVIEW_HEIGHT = BANNER_HEIGHT / 2;

/** A picked picture being cropped: drawn upright on a canvas of this page's memory. */
interface Cropping {
  readonly source: HTMLCanvasElement;
  readonly position: number;
}

function CropPreview({ cropping }: { cropping: Cropping }) {
  const intl = useIntl();
  const ref = useRef<HTMLCanvasElement>(null);
  const { source, position } = cropping;
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    drawCrop(source, cropOf(source.width, source.height, position / 100), canvas);
  }, [source, position]);
  return (
    <canvas
      ref={ref}
      width={PREVIEW_WIDTH}
      height={PREVIEW_HEIGHT}
      role="img"
      aria-label={intl.formatMessage(messages.preview)}
      className="aspect-[3/1] w-full max-w-md rounded-panel border border-line bg-black"
      data-guide="wizard-banner-preview"
    />
  );
}

export function BannerEditor({ project }: { project: Project }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const keys = useQuery({ ...projectKeysQuery(project.id), enabled: project.epoch > 0 });
  const holdsKey = !!keys.data?.epochs.includes(project.epoch);
  const canEdit = !!project.membership?.permissions.includes("manifest.edit");
  const [cropping, setCropping] = useState<Cropping | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const done = (current: Cropping | null) => {
    // Nothing of the picture stays in page memory once it is stored or dropped.
    if (current) current.source.width = 0;
    setCropping(null);
  };
  const failed = (caught: unknown) =>
    setError(
      caught instanceof ExampleRefused
        ? intl.formatMessage(caught.code === "too-large" ? messages.tooLarge : messages.format)
        : errorMessage(intl, caught),
    );
  const pick = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const source = await loadBannerSource(file);
      done(cropping);
      setCropping({ source, position: 50 });
    } catch (caught) {
      failed(caught);
    } finally {
      setBusy(false);
    }
  };
  const use = async () => {
    if (!cropping) return;
    setBusy(true);
    setError(null);
    try {
      const { source, position } = cropping;
      await storeBanner(
        queryClient,
        project.id,
        source,
        cropOf(source.width, source.height, position / 100),
      );
      done(cropping);
    } catch (caught) {
      failed(caught);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!project.bannerAssetId) return;
    setBusy(true);
    setError(null);
    try {
      await removeBanner(queryClient, project.id, project.bannerAssetId);
    } catch (caught) {
      failed(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title={intl.formatMessage(messages.title)}
      guide="wizard-banner"
      help={<FormattedMessage {...messages.text} />}
    >
      <Failure error={keys.error} />
      {!holdsKey ? (
        <Notice>
          <FormattedMessage {...messages.later} />
          <GoToStep step="keys" />
        </Notice>
      ) : cropping ? (
        <div className="flex flex-col gap-3">
          <CropPreview cropping={cropping} />
          <Slider
            className="max-w-md"
            label={intl.formatMessage(messages.position)}
            unit="%"
            minValue={0}
            maxValue={100}
            step={1}
            value={cropping.position}
            onChange={(position) => setCropping({ ...cropping, position })}
            isDisabled={busy}
            data-guide="wizard-banner-position"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              onPress={() => void use()}
              isPending={busy}
              data-guide="wizard-banner-use"
            >
              <FormattedMessage {...messages.use} />
            </Button>
            <Button variant="secondary" onPress={() => done(cropping)} isDisabled={busy}>
              <FormattedMessage {...messages.cancel} />
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <ProjectBanner
            project={project}
            className="w-full max-w-md"
            guide="wizard-banner-current"
          />
          <div className="flex flex-wrap items-center gap-2">
            <FileTrigger
              acceptedFileTypes={["image/png", "image/jpeg", ".png", ".jpg", ".jpeg"]}
              onSelect={(files) => void pick(files)}
            >
              <Button
                variant="secondary"
                isDisabled={!canEdit || busy}
                data-guide="wizard-banner-choose"
              >
                <ImagePlus aria-hidden />
                <FormattedMessage {...messages.choose} />
              </Button>
            </FileTrigger>
            {project.bannerAssetId && (
              <Button
                variant="secondary"
                onPress={() => void remove()}
                isDisabled={!canEdit || busy}
                data-guide="wizard-banner-remove"
              >
                <Trash2 aria-hidden />
                <FormattedMessage {...messages.remove} />
              </Button>
            )}
          </div>
        </div>
      )}
      {busy && cropping && (
        <p role="status" className="text-xs text-fg-muted">
          <FormattedMessage {...messages.storing} />
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-error-fg">
          {error}
        </p>
      )}
    </Section>
  );
}
