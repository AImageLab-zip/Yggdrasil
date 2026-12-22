import { useQueryClient } from "@tanstack/react-query";
import { useMatches, useParams, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useIntl } from "react-intl";
import { type TitleKey, titles } from "./titles.ts";

/** The product's name, the last part of every document title. */
const PRODUCT = "Yggdrasil";

/** How many frames focus waits for a lazily loaded page's heading before it takes `main`. */
const HEADING_FRAMES = 60;

/**
 * The title of the project `projectId` as the query cache holds it, following the cache. It only
 * reads: an observer of its own (without the project query's `queryFn`) would replace the
 * query's options and break its next fetch, and importing the project query would pull the
 * project data module into the entry chunk.
 */
function useCachedProjectTitle(projectId: string | undefined): string | undefined {
  const cache = useQueryClient().getQueryCache();
  // The cache tells its listeners synchronously, also while another component renders (a
  // `useQuery` adding its observer): told then, this hook would update the title during that
  // render, which React refuses. The change is passed on after the render instead.
  const subscribe = useCallback(
    (onChange: () => void) => {
      let live = true;
      const unsubscribe = cache.subscribe(() => {
        queueMicrotask(() => {
          if (live) onChange();
        });
      });
      return () => {
        live = false;
        unsubscribe();
      };
    },
    [cache],
  );
  return useSyncExternalStore(subscribe, () => {
    if (!projectId) return undefined;
    const data = cache.find({ queryKey: ["projects", projectId], exact: true })?.state.data;
    const title = (data as { title?: unknown } | undefined)?.title;
    return typeof title === "string" ? title : undefined;
  });
}

/**
 * The document title, "People · Lung nodules · Yggdrasil" (WCAG 2.4.2): the routes'
 * `staticData.title`, deepest first, and on project routes the project's title from the cache
 * (a title never fetches). On each client navigation to another path, focus moves to the page's
 * heading (or its main landmark), so a screen reader says where the user now is (WCAG 2.4.3,
 * 4.1.3); focus the page set itself, inside `main`, is left alone.
 */
export function RouteTitle() {
  const intl = useIntl();
  // One string, so the title re-renders only when it changes: the routes' title keys, deepest
  // first, or the not-found or error state.
  const key = useMatches({
    select: (matches) => {
      // `_notFound`: the match that renders a not-found path (`/no-such-page` signed in or out).
      if (matches.some((match) => match.status === "notFound" || match._notFound))
        return "notFound";
      if (matches.some((match) => match.status === "error")) return "error";
      return matches
        .flatMap((match) => (match.staticData.title ? [match.staticData.title] : []))
        .reverse()
        .join(" ");
    },
  });
  const notFound = key === "notFound";
  const { projectId } = useParams({ strict: false }) as { projectId?: string };
  const projectTitle = useCachedProjectTitle(projectId);
  const pages = key ? (key.split(" ") as TitleKey[]) : [];
  const parts = pages.map((page) => intl.formatMessage(titles[page]));
  // The project goes after the page's own name: "People · Lung nodules".
  if (projectTitle && !notFound) parts.splice(Math.min(1, parts.length), 0, projectTitle);
  const title = [...parts, PRODUCT].join(" · ");
  useEffect(() => {
    document.title = title;
  }, [title]);

  // The resolved location: the new page has loaded (lazy chunks, loaders) by then.
  const pathname = useRouterState({ select: (router) => router.resolvedLocation?.pathname });
  const first = useRef(true);
  useEffect(() => {
    if (!pathname) return;
    if (first.current) {
      first.current = false;
      return;
    }
    let frames = 0;
    let frame = 0;
    const step = () => {
      const main = document.querySelector<HTMLElement>("main");
      const active = document.activeElement;
      // The page focused something of its own (a form field): keep it.
      if (main && active && active !== main && main.contains(active)) return;
      const heading = main?.querySelector<HTMLElement>("h1");
      if (!heading && frames++ < HEADING_FRAMES) {
        frame = requestAnimationFrame(step);
        return;
      }
      const target = heading ?? main;
      if (!target) return;
      if (!target.hasAttribute("tabindex")) {
        target.tabIndex = -1;
        target.classList.add("outline-none");
      }
      target.focus({ preventScroll: true });
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [pathname]);
  return null;
}
