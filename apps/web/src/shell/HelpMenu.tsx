import { Button, cn, Menu, MenuItem, MenuTrigger, Tooltip } from "@yggdrasil/ui";
import { CircleHelp, Info, Route, Sparkles } from "lucide-react";
import { useState } from "react";
import type { Key } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import {
  GuideDot,
  useGuideUntaken,
  useStartGuide,
  useStartWhatsNew,
} from "../guides/GuideContext.tsx";
import { AboutModal } from "./AboutDialog.tsx";

const messages = defineMessages({
  help: { id: "shell.help", defaultMessage: "Help" },
  guide: { id: "shell.help.guide", defaultMessage: "Guide to this page" },
  whatsNew: { id: "shell.help.whatsNew", defaultMessage: "What's new" },
  about: { id: "shell.help.about", defaultMessage: "About Yggdrasil" },
});

/**
 * The rail's Help menu: the page's guide, the latest "what's new" tours again and the About
 * dialog with the version, the licence and the legal texts. Feedback has its own button beside
 * it (`FeedbackButton`), always in view.
 */
export function HelpMenu({ collapsed = false }: { collapsed?: boolean }) {
  const intl = useIntl();
  const startGuide = useStartGuide();
  const startNews = useStartWhatsNew();
  // The page's tour not taken yet (a declined offer lives on here only): a dot until it is.
  const untaken = useGuideUntaken();
  const [about, setAbout] = useState(false);

  const onAction = (key: Key) => {
    if (key === "guide") startGuide();
    if (key === "whats-new") startNews();
    if (key === "about") setAbout(true);
  };

  return (
    <>
      <MenuTrigger>
        <Tooltip
          content={intl.formatMessage(messages.help)}
          placement="end"
          isDisabled={!collapsed}
        >
          <Button
            variant="ghost"
            className={cn(
              "relative w-full justify-start gap-2.5 px-2.5",
              collapsed && "justify-center px-0",
            )}
            data-guide="guide-button"
          >
            {untaken && <GuideDot className="absolute top-1 start-1.5" />}
            <CircleHelp aria-hidden />
            <span className={collapsed ? "sr-only" : undefined}>
              <FormattedMessage {...messages.help} />
            </span>
          </Button>
        </Tooltip>
        <Menu
          placement="top start"
          aria-label={intl.formatMessage(messages.help)}
          onAction={onAction}
        >
          <MenuItem id="guide" data-guide="menu-guide">
            <Route aria-hidden />
            <FormattedMessage {...messages.guide} />
            {untaken && <GuideDot className="ms-auto" />}
          </MenuItem>
          <MenuItem id="whats-new" data-guide="menu-whats-new">
            <Sparkles aria-hidden />
            <FormattedMessage {...messages.whatsNew} />
          </MenuItem>
          <MenuItem id="about" data-guide="about">
            <Info aria-hidden />
            <FormattedMessage {...messages.about} />
          </MenuItem>
        </Menu>
      </MenuTrigger>
      <AboutModal isOpen={about} onOpenChange={setAbout} />
    </>
  );
}
