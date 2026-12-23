import { useQuery } from "@tanstack/react-query";
import { Outlet, useMatches, useRouterState } from "@tanstack/react-router";
import { cn, Dialog, IconButton, Logo } from "@yggdrasil/ui";
import { useMediaQuery } from "@yggdrasil/viewer-shell";
import { Menu as MenuIcon, X } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Modal, ModalOverlay } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { needsProfile } from "../account/needs.ts";
import { asksSecondStep, mustProveSecondStep } from "../auth/secondStep.ts";
import { meQuery } from "../auth/session.ts";
import { keyStatusQuery } from "../crypto/keys.ts";
import { GuideOffer } from "../guides/GuideContext.tsx";
import { KeysReplacedNotice, useKeysReplaced } from "../keys/KeysReplaced.tsx";
import { Footer } from "./Footer.tsx";
import { usePhone, usePhoneScope, WiderScreen } from "./phone.tsx";
import { Rail } from "./Rail.tsx";
import { InLayout } from "./RouteStates.tsx";
import { SecondStepNotice } from "./SecondStepNotice.tsx";

export { AccountMenu } from "./AccountMenu.tsx";

/** The welcome form loads only for the accounts that need it. */
const Welcome = lazy(async () => ({ default: (await import("../account/Welcome.tsx")).Welcome }));

/** So does the second step's set-up, which asks more code than it is worth to everybody else. */
const SecondStepSetup = lazy(async () => ({
  default: (await import("../auth/SecondStepSetup.tsx")).SecondStepSetup,
}));

const messages = defineMessages({
  skipToContent: { id: "shell.skipToContent", defaultMessage: "Skip to content" },
  openMenu: { id: "shell.openMenu", defaultMessage: "Menu" },
  closeMenu: { id: "shell.closeMenu", defaultMessage: "Close the menu" },
});

/** Below Tailwind's `md`: the rail is a drawer behind the top bar. */
const PHONE_QUERY = "(max-width: 47.99rem)";

/** Below Tailwind's `lg`: the rail is folded to its icons unless the person unfolded it. */
const NARROW_QUERY = "(max-width: 63.99rem)";

/** Where this browser remembers a folded rail: a per-viewer convenience, so it may be lost. */
const COLLAPSED_KEY = "ygg.rail.collapsed";

/** The person's choice, or `undefined` when they never folded or unfolded the rail. */
function readCollapsed(): boolean | undefined {
  try {
    const stored = localStorage.getItem(COLLAPSED_KEY);
    return stored === null ? undefined : stored === "1";
  } catch {
    return undefined;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // Without storage the rail just unfolds again next time.
  }
}

/** The phone's menu: the rail as a drawer from the start edge, closed by any navigation. */
function Drawer() {
  const intl = useIntl();
  const [open, setOpen] = useState(false);
  const pathname = useRouterState({ select: (router) => router.location.pathname });
  useEffect(() => {
    if (pathname) setOpen(false);
  }, [pathname]);
  return (
    <>
      <IconButton
        icon={MenuIcon}
        label={intl.formatMessage(messages.openMenu)}
        onPress={() => setOpen(true)}
        data-guide="nav-menu"
      />
      <ModalOverlay
        isOpen={open}
        onOpenChange={setOpen}
        isDismissable
        className="fixed inset-0 z-50 bg-ink-950/60"
      >
        <Modal className="fixed inset-y-0 start-0 w-72 max-w-[85vw] border-e border-line bg-surface text-fg shadow-overlay outline-none">
          <Dialog
            title={intl.formatMessage(messages.openMenu)}
            className="h-full gap-0 p-0 [&>h2]:sr-only"
          >
            <Rail
              offer={false}
              footer={
                <IconButton
                  icon={X}
                  label={intl.formatMessage(messages.closeMenu)}
                  onPress={() => setOpen(false)}
                  className="absolute end-2 top-2"
                />
              }
            />
          </Dialog>
        </Modal>
      </ModalOverlay>
    </>
  );
}

/**
 * The signed-in app: the navigation rail and the page, filling the window below the maintenance
 * banner, with the slim footer under it; the page scrolls inside its own area. On a phone the rail is a drawer behind a top bar.
 * Immersive pages (the workspace) bring their own chrome once the keys are unlocked; until then
 * they get the usual one, around the unlock screen.
 */
export function Layout() {
  const { data: keyStatus } = useQuery(keyStatusQuery);
  const { data: me } = useQuery(meQuery);
  const keysReplaced = useKeysReplaced();
  const [chosen, setChosen] = useState(readCollapsed);
  const phone = useMediaQuery(PHONE_QUERY);
  // Below `sm`, pages outside the phone's scope say so instead of squeezing an editor.
  const small = usePhone();
  const scope = usePhoneScope();
  // On a tablet the full rail would take a third of the width: folded unless chosen otherwise.
  const narrow = useMediaQuery(NARROW_QUERY);
  const collapsed = chosen ?? narrow;
  const immersive = useMatches({
    select: (matches) => matches.some((match) => match.staticData.immersive),
  });
  // The welcome form (profile and terms) comes before any page, the workspace included.
  const welcome = !!me && needsProfile(me);
  // An admin whose time to set the second step up is over does that before anything else (the server
  // answers nothing else either).
  const secondStep = !!me?.secondStep?.required;
  if (immersive && keyStatus?.unlocked && !welcome && !secondStep) return <Outlet />;

  const toggle = () => {
    setChosen(!collapsed);
    writeCollapsed(!collapsed);
  };
  return (
    <div className="flex h-[calc(100dvh-var(--ygg-banner-height,0px))] flex-col bg-canvas text-fg md:flex-row">
      <a
        href="#content"
        className="sr-only focus:not-sr-only focus:absolute focus:start-2 focus:top-2 focus:z-50 focus:rounded-control focus:bg-surface focus:p-2 focus:text-sm focus:focus-ring"
      >
        <FormattedMessage {...messages.skipToContent} />
      </a>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-2 md:hidden">
        <Drawer />
        <Logo size={22} />
        <div className="flex-1" />
        {phone && <GuideOffer compact />}
      </header>
      <aside
        className={cn(
          "hidden shrink-0 border-e border-line bg-surface md:block",
          collapsed ? "w-14" : "w-60",
        )}
        data-guide="rail"
      >
        <Rail collapsed={collapsed} onToggle={toggle} offer={!phone} />
      </aside>
      {/* `relative`: absolutely positioned descendants (sr-only text) are contained by the
          page's scroller instead of stretching the document. `tabIndex={-1}`: the skip link and
          route changes move focus here. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <main
          id="content"
          tabIndex={-1}
          className="relative min-h-0 min-w-0 flex-1 overflow-auto px-4 py-5 outline-none lg:px-6"
        >
          <InLayout value={true}>
            {keysReplaced && <KeysReplacedNotice key={keysReplaced} at={keysReplaced} />}
            {!secondStep && me && (asksSecondStep(me) || mustProveSecondStep(me)) && (
              <SecondStepNotice me={me} />
            )}
            {secondStep ? (
              <div className="mx-auto max-w-md py-6">
                <Suspense fallback={null}>
                  <SecondStepSetup heading="h1" onDone={() => {}} />
                </Suspense>
              </div>
            ) : welcome ? (
              <Suspense fallback={null}>
                <Welcome />
              </Suspense>
            ) : small && !scope ? (
              <WiderScreen />
            ) : (
              <Outlet />
            )}
            {/* On a phone the footer ends the page's scroll instead of taking a row of the screen. */}
            <Footer className="mt-8 border-t border-line pt-3 md:hidden" />
          </InLayout>
        </main>
        <Footer className="shrink-0 border-t border-line bg-surface px-4 py-1 max-md:hidden lg:px-6" />
      </div>
    </div>
  );
}
