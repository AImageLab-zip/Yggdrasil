import { useQuery } from "@tanstack/react-query";
import { Lockup } from "@yggdrasil/ui";
import { ArrowUpRight } from "lucide-react";
import type { ReactNode } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { instanceQuery } from "../api/instance.ts";
import { GuideButton } from "../guides/GuideContext.tsx";
import { LanguageButton } from "../i18n/LocaleSwitch.tsx";
import { AboutButton } from "./AboutDialog.tsx";
import { DevelopedBy, InstitutionName } from "./Credit.tsx";
import { LegalLinks } from "./LegalLinks.tsx";

const messages = defineMessages({
  headline: {
    id: "publicFrame.headline",
    defaultMessage: "Medical images for research, encrypted in your browser.",
  },
  site: { id: "publicFrame.site", defaultMessage: "About Yggdrasil" },
  newTab: { id: "publicFrame.newTab", defaultMessage: "(opens in a new tab)" },
});

/**
 * The frame of the signed-out pages that sign in or sign up: a dark panel naming the platform and
 * the institution beside the form (above 768px), and the footer's links to the public site, the
 * legal texts, the language, the guide and the About dialog.
 */
export function PublicFrame({
  children,
  guide,
}: {
  children: ReactNode;
  /** The language button's anchor, which the page's tour names. */
  guide: string;
}) {
  const intl = useIntl();
  const site = useQuery(instanceQuery).data?.siteUrl;
  return (
    <div className="flex min-h-[calc(100dvh-var(--ygg-banner-height,0px))] bg-surface text-fg">
      <aside
        data-theme="dark"
        className="hidden w-1/2 max-w-3xl flex-col justify-between gap-8 bg-ink-950 p-12 text-fg md:flex"
      >
        <Lockup size="md" />
        <div className="flex max-w-lg flex-col gap-4">
          <p className="text-2xl font-semibold tracking-tight">
            <FormattedMessage {...messages.headline} />
          </p>
          <InstitutionName className="text-base" />
        </div>
        <DevelopedBy />
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-1 items-center justify-center px-4 py-10">
          {/* Fields as tall as the buttons they come with, and on a phone in 16 px: iOS zooms the
              page into a field with smaller text. */}
          <div className="flex w-full max-w-sm flex-col gap-6 [&_[data-rac]>input]:h-10 max-sm:[&_[data-rac]>input]:text-base">
            <div className="flex flex-col gap-1 md:hidden">
              <Lockup size="md" />
              <InstitutionName />
            </div>
            {children}
          </div>
        </div>
        <footer className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 border-t border-line px-4 py-2 text-sm">
          {site && (
            <a
              href={site}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-control text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
              data-guide="public-site"
            >
              <FormattedMessage {...messages.site} />
              <ArrowUpRight aria-hidden className="size-3.5" />
              <span className="sr-only"> {intl.formatMessage(messages.newTab)}</span>
            </a>
          )}
          <LegalLinks />
          <div className="flex flex-wrap gap-1">
            <LanguageButton guide={guide} />
            <GuideButton />
            <AboutButton />
          </div>
          <DevelopedBy className="text-sm md:hidden" />
        </footer>
      </main>
    </div>
  );
}
