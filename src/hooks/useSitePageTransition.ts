import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { getSiteGroup } from '../constants/navigation';
import type { Route } from '../interfaces/Route';

interface PageTransition {
  ready: Promise<void>;
  finished: Promise<void>;
  skipTransition: () => void;
}

type TransitionDocument = Document & {
  startViewTransition?: (update: () => void) => PageTransition;
};

const SITE_LOAD_GRACE_MS = 120;

export function useSitePageTransition(route: Route | null): Route | null {
  const [displayed, setDisplayed] = useState(route);
  const lastDisplayed = useRef(route);

  useLayoutEffect(() => {
    const before = getSiteGroup(lastDisplayed.current?.id);
    const after = getSiteGroup(route?.id);
    const doc: TransitionDocument = document;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    const commit = () => {
      lastDisplayed.current = route;
      setDisplayed(route);
    };
    if (!route || !before || !after || lastDisplayed.current?.id === route.id ||
      reducedMotion.matches || doc.hidden || !doc.startViewTransition) {
      commit();
      return;
    }

    let cancelled = false;
    let started = false;
    let transition: PageTransition | undefined;
    let ownsSnapshot = false;
    const root = doc.documentElement;
    const clearSnapshot = () => {
      if (!ownsSnapshot) return;
      delete root.dataset.sitePageTransition;
      ownsSnapshot = false;
    };

    const swap = () => {
      if (cancelled || started) return;
      started = true;
      window.clearTimeout(deadline);
      if (reducedMotion.matches || doc.hidden) {
        commit();
        return;
      }
      root.dataset.sitePageTransition = before === after ? 'tab' : 'group';
      ownsSnapshot = true;
      try {
        transition = doc.startViewTransition?.(() => {
          if (!cancelled) flushSync(commit);
        });
        void transition?.ready.catch(() => undefined);
        void transition?.finished.then(clearSnapshot, clearSnapshot);
      } catch {
        clearSnapshot();
        commit();
      }
    };

    const deadline = window.setTimeout(swap, SITE_LOAD_GRACE_MS);
    void Promise.resolve(route.preload?.()).then(swap, swap);
    return () => {
      cancelled = true;
      window.clearTimeout(deadline);
      transition?.skipTransition();
      clearSnapshot();
    };
  }, [route]);

  return getSiteGroup(displayed?.id) && getSiteGroup(route?.id) ? displayed : route;
}
