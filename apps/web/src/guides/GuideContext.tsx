/**
 * The in-page guides of the app (spec §12): every page registers its tour (`usePageGuide`), the
 * Guide button starts it, and the page's first-run tour or the "what's new" tour is offered once
 * per account (on any of its devices), in the header, without starting on its own. A page may ask
 * for its first-run tour to start by itself instead (the workspace's): once per account too, and
 * it can be left at any step.
 */
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import type { Tour } from "@yggdrasil/specs";
import { Button, cn, GuideHighlight, type GuideStep, IconButton } from "@yggdrasil/ui";
import { CROWDED_QUERY, useMediaQuery } from "@yggdrasil/viewer-shell";
import { CircleHelp, Sparkles, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { guideMessages } from "./labels.ts";
import { concatTours, guideLabels, resolveTour } from "./resolve.ts";
import {
  type GuideRemote,
  type GuideState,
  guideChange,
  mergeGuideStates,
  readGuideState,
  serverGuides,
  tourTaken,
  unseenNews,
  withNewsSeen,
  withSeen,
  withTaken,
  writeGuideState,
} from "./store.ts";
import { TOURS } from "./tours.ts";
import { WHATS_NEW, type WhatsNew } from "./whatsNew.ts";

/** A page's tour and, when it has one, the key of its first-run offer (`project.admin`). */
export interface PageGuide {
  readonly tour: Tour;
  readonly firstRun?: string;
  /** The first-run tour starts by itself, once per account, instead of being offered. */
  readonly autoStart?: boolean;
}

export type GuideOfferKind = "first-run" | "whats-new";

interface GuideApi {
  register: (id: symbol, guide: PageGuide | null) => void;
  /** The page's tour, or the app's own when the page has none. */
  readonly current: PageGuide;
  start: (tour?: Tour) => void;
  /** Shows the latest "what's new" tours again (the Help menu's What's new). */
  startNews: () => void;
  readonly offer: GuideOfferKind | null;
  takeOffer: () => void;
  dismissOffer: () => void;
  /** The page has a first-run tour the account has not taken: the Guide button shows a dot. */
  readonly untaken: boolean;
  /** A walkthrough is on screen (pages may show examples for it, `useGuideRunning`). */
  readonly running: boolean;
  /** A walkthrough is on screen or about to start by itself: other first-time guides wait. */
  readonly busy: boolean;
  /**
   * Whether the account has been through guide `key` (`useFirstTime`); undefined until its
   * state is known.
   */
  done: (key: string) => boolean | undefined;
  /** Records that the account has been through guide `key`. */
  finish: (key: string) => void;
}

const GuideContext = createContext<GuideApi | null>(null);

const APP_GUIDE: PageGuide = { tour: TOURS.app };

/** How many of the latest "what's new" entries the Help menu's What's new shows again. */
const NEWS_REPLAYED = 3;

export function GuideProvider({
  children,
  news = WHATS_NEW,
  remote = serverGuides,
}: {
  children: ReactNode;
  /** The "what's new" entries (tests pass their own). */
  news?: readonly WhatsNew[];
  /** The account's state on the server (tests pass their own). */
  remote?: GuideRemote;
}) {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  const userId = me?.id;
  const [pages, setPages] = useState<ReadonlyMap<symbol, PageGuide>>(new Map());
  const [running, setRunning] = useState<readonly GuideStep[] | null>(null);
  const [state, setState] = useState<GuideState | null>(null);
  const stateRef = useRef<GuideState | null>(null);
  stateRef.current = state;

  // Offers wait for the server's state, so a tour seen on another device is not offered here;
  // without an answer this device's copy decides.
  const signedIn = me != null;
  useEffect(() => {
    if (!userId) {
      setState(null);
      return;
    }
    let current = true;
    setState(null);
    void (async () => {
      const local = readGuideState(userId);
      const server = signedIn ? await remote.read() : undefined;
      if (!current) return;
      const merged = server ? mergeGuideStates(local, server, news) : local;
      const { start } = unseenNews(merged, news);
      const next = start ?? merged;
      writeGuideState(userId, next);
      setState(next);
      const change = server && guideChange(server, next);
      if (change) void remote.change(change);
    })();
    return () => {
      current = false;
    };
  }, [userId, signedIn, news, remote]);

  const update = useCallback(
    (change: (state: GuideState) => GuideState) => {
      if (!userId) return;
      const before = stateRef.current ?? readGuideState(userId);
      const next = change(before);
      stateRef.current = next;
      writeGuideState(userId, next);
      setState(next);
      const diff = guideChange(before, next);
      if (diff && signedIn) void remote.change(diff);
    },
    [userId, signedIn, remote],
  );

  const register = useCallback((id: symbol, guide: PageGuide | null) => {
    setPages((previous) => {
      if ((previous.get(id) ?? null) === guide) return previous;
      const next = new Map(previous);
      next.delete(id);
      if (guide) next.set(id, guide);
      return next;
    });
  }, []);

  // The most recently registered page wins: nested pages register after their parents.
  const current = useMemo(() => [...pages.values()].at(-1) ?? APP_GUIDE, [pages]);

  // A tour belongs to the page it started on.
  const pathname = useRouterState({ select: (router) => router.location.pathname });
  useEffect(() => {
    setRunning(null);
  }, [pathname]);

  const start = useCallback(
    (tour?: Tour) => {
      const shown = tour ?? current.tour;
      setRunning(resolveTour(intl, shown));
      const firstRun = current.firstRun;
      if (!tour && firstRun) update((s) => withTaken(s, firstRun));
    },
    [intl, current, update],
  );

  const unseen = state ? unseenNews(state, news).unseen : [];
  const newsTour =
    unseen.length > 0
      ? concatTours(
          "whats-new",
          unseen.map((entry) => entry.tour),
        )
      : null;
  const firstRun = current.firstRun;
  const offer: GuideOfferKind | null = !state
    ? null
    : newsTour
      ? "whats-new"
      : firstRun && !state.seen.includes(firstRun) && !current.autoStart
        ? "first-run"
        : null;

  // A page whose first-run tour starts by itself: once the account's state is known and says it
  // has not been through it, and nothing else is running. Starting records it as taken, so
  // leaving it at any step is final; the Guide button still shows it again.
  const autoStart =
    state !== null &&
    current.autoStart === true &&
    firstRun !== undefined &&
    !state.seen.includes(firstRun) &&
    running === null;
  useEffect(() => {
    if (autoStart) start();
  }, [autoStart, start]);

  const startNews = () => {
    const tour = concatTours(
      "whats-new",
      news.slice(-NEWS_REPLAYED).map((entry) => entry.tour),
    );
    if (tour) setRunning(resolveTour(intl, tour));
  };

  const api: GuideApi = {
    register,
    current,
    start,
    startNews,
    offer,
    takeOffer: () => {
      if (offer === "whats-new" && newsTour) {
        update((s) => withNewsSeen(s, news));
        setRunning(resolveTour(intl, newsTour));
      } else if (offer === "first-run") {
        start();
      }
    },
    dismissOffer: () => {
      if (offer === "whats-new") update((s) => withNewsSeen(s, news));
      else if (offer === "first-run" && firstRun) update((s) => withSeen(s, firstRun));
    },
    untaken: state !== null && firstRun !== undefined && !tourTaken(state, firstRun),
    running: running !== null,
    busy: running !== null || autoStart,
    done: (key) => (state ? state.seen.includes(key) : undefined),
    finish: (key) => update((s) => withSeen(s, key)),
  };

  return (
    <GuideContext.Provider value={api}>
      {children}
      <GuideHighlight steps={running} labels={guideLabels(intl)} onClose={() => setRunning(null)} />
    </GuideContext.Provider>
  );
}

/** Outside a provider (component tests) pages register nothing and the controls do nothing. */
const NO_GUIDES: GuideApi = {
  register: () => {},
  current: APP_GUIDE,
  start: () => {},
  startNews: () => {},
  offer: null,
  takeOffer: () => {},
  dismissOffer: () => {},
  untaken: false,
  running: false,
  busy: false,
  done: () => true,
  finish: () => {},
};

function useGuideApi(): GuideApi {
  return useContext(GuideContext) ?? NO_GUIDES;
}

/**
 * Registers the page's tour while the page is mounted; `tour` must keep its identity between
 * renders (a module constant or a memoized value). `firstRun` names the page's first-run offer,
 * per role where the page differs by role.
 */
export function usePageGuide(
  tour: Tour | null | undefined,
  firstRun?: string,
  { autoStart = false }: { autoStart?: boolean } = {},
): void {
  const { register } = useGuideApi();
  const id = useRef(Symbol("page-guide"));
  const guide = useMemo(
    () => (tour ? { tour, ...(firstRun && { firstRun }), ...(autoStart && { autoStart }) } : null),
    [tour, firstRun, autoStart],
  );
  useEffect(() => register(id.current, guide), [register, guide]);
  useEffect(() => {
    const own = id.current;
    return () => register(own, null);
  }, [register]);
}

/** Starts the current page's tour (or `tour`), for buttons outside the app header. */
export function useStartGuide(): (tour?: Tour) => void {
  return useGuideApi().start;
}

/** Shows the latest "what's new" tours again. */
export function useStartWhatsNew(): () => void {
  return useGuideApi().startNews;
}

/**
 * Whether the page's first-run tour is still to be taken: the Guide button shows a dot until then
 * (a declined offer leaves the tour in Help only).
 */
export function useGuideUntaken(): boolean {
  return useGuideApi().untaken;
}

/** The dot on a Guide button while the page's tour is still to be taken. */
export function GuideDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("pointer-events-none size-2 rounded-full bg-guide-amber", className)}
      data-guide="guide-dot"
    />
  );
}

/**
 * A guide every account goes through once (`AnnotationPrimer`): `due` once the account's state
 * says it has not yet (never while that state is loading), `finish` records that it has, on the
 * server as well, so no other device shows it again.
 */
export function useFirstTime(key: string): { due: boolean; finish: () => void } {
  const { done, finish } = useGuideApi();
  return { due: done(key) === false, finish: () => finish(key) };
}

/**
 * Whether a walkthrough is on screen or about to start by itself: a page's other first-time guide
 * (`AnnotationPrimer`) waits for it rather than opening over it.
 */
export function useGuideBusy(): boolean {
  return useGuideApi().busy;
}

/** Whether a walkthrough is on screen: pages show examples of what their tour points at. */
export function useGuideRunning(): boolean {
  return useGuideApi().running;
}

/** The header's Guide button. */
export function GuideButton() {
  const { start, untaken } = useGuideApi();
  return (
    <Button variant="ghost" onPress={() => start()} className="relative" data-guide="guide-button">
      {untaken && <GuideDot className="absolute top-1 start-1" />}
      <CircleHelp aria-hidden />
      <span className="max-sm:sr-only">
        <FormattedMessage {...guideMessages.guide} />
      </span>
    </Button>
  );
}

/**
 * The offer of the page's first-run tour, or of the "what's new" tour after an upgrade: shown
 * once, in the header, until it is taken or declined. `compact` (the workspace's top bar, which
 * has no pixel to spare) shows the buttons only: "New here?" for assistive technology, "What's new"
 * on the button; below 1440px the button is an icon, named (and its tooltip) by its words.
 */
export function GuideOffer({
  compact = false,
  iconOnly = false,
  stacked = false,
}: {
  compact?: boolean;
  /** Its way in as an icon, its name in a tooltip (the workspace's top bar). */
  iconOnly?: boolean;
  /** The navigation rail's: the words above the buttons, in a narrow column. */
  stacked?: boolean;
}) {
  const intl = useIntl();
  const { offer, takeOffer, dismissOffer } = useGuideApi();
  const crowded = useMediaQuery(CROWDED_QUERY);
  if (!offer) return null;
  const whatsNew = offer === "whats-new";
  const take = whatsNew
    ? compact
      ? guideMessages.whatsNew
      : guideMessages.show
    : guideMessages.take;
  if (stacked) {
    return (
      <div
        className="flex flex-col gap-1.5 rounded-panel border border-signal-200 bg-signal-50 p-2 text-sm"
        data-guide="guide-offer"
      >
        <div className="flex items-center justify-between gap-1">
          <span className="text-fg-muted">
            <FormattedMessage {...(whatsNew ? guideMessages.whatsNew : guideMessages.firstRun)} />
          </span>
          <IconButton
            icon={X}
            label={intl.formatMessage(guideMessages.dismiss)}
            onPress={dismissOffer}
            className="size-7"
            data-guide="guide-offer-dismiss"
          />
        </div>
        <Button variant="secondary" onPress={takeOffer} data-guide="guide-offer-take">
          <Sparkles aria-hidden />
          <FormattedMessage {...take} />
        </Button>
      </div>
    );
  }
  return (
    <div className="flex shrink-0 items-center gap-1 text-sm" data-guide="guide-offer">
      {!(compact && whatsNew) && (
        <span className={compact ? "sr-only" : "text-fg-muted max-md:sr-only"}>
          <FormattedMessage {...(whatsNew ? guideMessages.whatsNew : guideMessages.firstRun)} />
        </span>
      )}
      {(compact && crowded) || iconOnly ? (
        <IconButton
          icon={Sparkles}
          variant="secondary"
          label={intl.formatMessage(take)}
          onPress={takeOffer}
          data-guide="guide-offer-take"
        />
      ) : (
        <Button variant="secondary" onPress={takeOffer} data-guide="guide-offer-take">
          <Sparkles aria-hidden />
          <FormattedMessage {...take} />
        </Button>
      )}
      <IconButton
        icon={X}
        label={intl.formatMessage(guideMessages.dismiss)}
        onPress={dismissOffer}
        data-guide="guide-offer-dismiss"
      />
    </div>
  );
}
