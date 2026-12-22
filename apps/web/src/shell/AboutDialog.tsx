import { Button, Dialog, DialogTrigger, Lockup, Modal } from "@yggdrasil/ui";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { useInstitution } from "../api/instance.ts";
import { build, sourceLink } from "../build.ts";
import { DevelopedBy } from "./Credit.tsx";
import { LegalLinks } from "./LegalLinks.tsx";

const messages = defineMessages({
  open: { id: "about.open", defaultMessage: "About" },
  title: { id: "about.title", defaultMessage: "About Yggdrasil" },
  summary: {
    id: "about.summary",
    defaultMessage: "Collect, view, annotate and process medical images. Encrypted in the browser.",
  },
  version: { id: "about.version", defaultMessage: "Version" },
  source: { id: "about.source", defaultMessage: "Source" },
  sourceUnknown: { id: "about.sourceUnknown", defaultMessage: "repository (commit unknown)" },
  licence: { id: "about.licence", defaultMessage: "Licence" },
  licenceName: { id: "about.licenceName", defaultMessage: "GNU AGPL v3.0 only" },
  licenceNote: {
    id: "about.licenceNote",
    defaultMessage: "Free software under the AGPL. The source link is this exact version.",
  },
  credits: { id: "about.credits", defaultMessage: "Credits" },
  creditsText: {
    id: "about.creditsText",
    defaultMessage:
      "Developed by AImageLab, University of Modena and Reggio Emilia, and contributors.",
  },
  institution: { id: "about.institution", defaultMessage: "Installation" },
  close: { id: "about.close", defaultMessage: "Close" },
});

/**
 * The About dialog: version, licence, credits and source (AGPL §13), with the legal texts. Inside
 * a `DialogTrigger`, or controlled with `isOpen` and `onOpenChange` (the Help menu's).
 */
export function AboutModal({
  isOpen,
  onOpenChange,
}: {
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const intl = useIntl();
  const known = /^[0-9a-f]{40}$/.test(build.commit);
  const source = sourceLink(build);
  const institution = useInstitution();
  const controlled = isOpen === undefined ? {} : { isOpen, onOpenChange };
  return (
    <Modal isDismissable {...controlled}>
      <Dialog title={intl.formatMessage(messages.title)} data-guide="about-dialog">
        {({ close }) => (
          <>
            <Lockup size="md" />
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.summary} />
            </p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              {institution && (
                <>
                  <dt className="font-medium">
                    <FormattedMessage {...messages.institution} />
                  </dt>
                  <dd data-guide="about-institution">{institution}</dd>
                </>
              )}
              <dt className="font-medium">
                <FormattedMessage {...messages.version} />
              </dt>
              <dd className="font-mono">{build.version}</dd>
              <dt className="font-medium">
                <FormattedMessage {...messages.source} />
              </dt>
              <dd>
                <a
                  href={source}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-signal-600 underline"
                  data-guide="about-source"
                >
                  {known ? build.commit.slice(0, 12) : intl.formatMessage(messages.sourceUnknown)}
                </a>
              </dd>
              <dt className="font-medium">
                <FormattedMessage {...messages.licence} />
              </dt>
              <dd>
                <a
                  href={known ? `${source}/LICENSE` : `${build.sourceUrl}/blob/main/LICENSE`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-signal-600 underline"
                >
                  <FormattedMessage {...messages.licenceName} />
                </a>
              </dd>
              <dt className="font-medium">
                <FormattedMessage {...messages.credits} />
              </dt>
              <dd>
                <FormattedMessage {...messages.creditsText} />
              </dd>
            </dl>
            <p className="text-xs text-fg-muted">
              <FormattedMessage {...messages.licenceNote} />
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <LegalLinks />
              <DevelopedBy />
            </div>
            <div className="flex justify-end">
              <Button variant="primary" onPress={close} autoFocus>
                <FormattedMessage {...messages.close} />
              </Button>
            </div>
          </>
        )}
      </Dialog>
    </Modal>
  );
}

/** A button opening the About dialog (the signed-out pages' footers). */
export function AboutButton() {
  return (
    <DialogTrigger>
      <Button variant="ghost" data-guide="about">
        <FormattedMessage {...messages.open} />
      </Button>
      <AboutModal />
    </DialogTrigger>
  );
}
