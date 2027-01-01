import type { CSSProperties } from 'react';
import { EXPLORATION_PAGES, getSiteGroup, navigationSiteName } from '../constants/navigation';
import { useNearViewport } from '../hooks/useNearViewport';
import type { Route } from '../interfaces/Route';
import { useRouteStore } from '../stores/route';

export function SiteNavigation({ current, routes }: { current?: Route; routes: Route[] }) {
  const [navRef, inView] = useNearViewport<HTMLElement>();

  if (!current) return null;
  const group = getSiteGroup(current.id);
  if (!group) return null;
  const visibleSites = routes.filter((route) => group.includes(route.id));
  const currentIndex = visibleSites.findIndex((route) => route.id === current.id);
  if (currentIndex === -1) {
    visibleSites.push(current);
  }
  const activeIndex = currentIndex === -1 ? visibleSites.length - 1 : currentIndex;

  return (
    <nav
      ref={navRef}
      data-guide="site-navigation"
      aria-label={group === EXPLORATION_PAGES ? '探索站点' : '资讯站点'}
      className="pspider-site-navigation mx-4 sm:mx-8"
    >
      <div
        className="pspider-site-track relative inline-flex items-center"
        style={{ '--site-active-index': activeIndex } as CSSProperties}
      >
        <div className="pspider-site-pill" aria-hidden="true">
          <span
            key={current.id}
            className="pspider-site-pill-light"
            data-idle={inView && visibleSites.length > 1 ? 'true' : undefined}
          />
        </div>
        {visibleSites.map((route) => (
          <button
            key={route.id}
            type="button"
            aria-current={route.id === current.id ? 'page' : undefined}
            onClick={() => useRouteStore.getState().setRoute(route)}
            className="pspider-site-link relative flex shrink-0 items-center justify-center whitespace-nowrap text-sm font-medium text-app-text-4 hover:text-app-text-1"
          >
            <span className="pspider-site-label flex items-center gap-1.5">
              <span aria-hidden="true" className="flex items-center text-base leading-none">
                {route.icon}
              </span>
              <span className={route.id === 'home' ? 'sr-only' : undefined}>
                {navigationSiteName[route.id] ?? route.name}
              </span>
            </span>
          </button>
        ))}
      </div>
    </nav>
  );
}
