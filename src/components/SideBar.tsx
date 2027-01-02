import {
  MoreOutlined,
  BellOutlined,
  CompassOutlined,
} from '@ant-design/icons';
import clsx from 'clsx';
import React, { useEffect, useRef, useState } from 'react';
import { EXPLORATION_PAGES, FOOTER_PAGES, MORE_PAGES, NEWS_PAGES } from '../constants/navigation';
import type { Route } from '../interfaces/Route';
import { useRouteStore } from '../stores/route';
import { useSettingsStore } from '../stores/settings';
import { useUpdateStore } from '../stores/update';
import {
  SIDEBAR_GRADIENT,
  SIDEBAR_GRADIENT_DARK,
  SIDEBAR_GRADIENT_SPECTATOR,
  SIDEBAR_GRADIENT_SPECTATOR_DARK,
} from '../constants/antd-theme';
import { useEffectiveTheme } from '../utils/theme';
import { Account } from './Account';

interface NavigationItemProps {
  label: string;
  icon: React.ReactNode;
  active?: boolean;
  iconOnly?: boolean;
  dot?: boolean;
  onClick: () => void;
  expanded?: boolean;
}

function NavigationItem({ label, icon, active, iconOnly, dot, onClick, expanded }: NavigationItemProps) {
  return (
    <li className={clsx('text-ant-color-white', iconOnly ? 'flex justify-center' : 'pr-2')}>
      <button
        type="button"
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        aria-expanded={expanded}
        aria-controls={expanded !== undefined ? 'sidebar-more-pages' : undefined}
        title={dot ? label + ' · 有可用更新' : iconOnly ? label : undefined}
        aria-description={dot ? '有可用更新' : undefined}
        onClick={onClick}
        className={clsx(
          'flex items-center rounded-md transition-colors focus-visible:outline focus-visible:outline-2',
          iconOnly ? 'h-11 w-11 justify-center' : 'w-full gap-3 px-4 py-2 text-left',
          active ? 'sidebar-item-active' : 'hover:bg-white/20',
        )}
      >
        <span className="relative inline-flex shrink-0 items-center text-lg leading-none" aria-hidden>
          {icon}
          {dot && <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-red-500" />}
        </span>
        {!iconOnly && <span className="min-w-0 truncate">{label}</span>}
        {dot && <span className="sr-only">有可用更新</span>}
      </button>
    </li>
  );
}

export function SideBar({ routes }: { routes: Route[] }) {
  const current = useRouteStore((state) => state.route);
  const selected = current?.id;
  const iconOnly = useSettingsStore((state) => state.sidebar?.iconOnly === true);
  const pinned = useSettingsStore((state) => state.sidebar?.subscriptionPinned === true);
  const spectator = useSettingsStore((state) => state.app?.spectator === true);
  const hasUpdate = useUpdateStore((state) => state.hasUpdate);
  const theme = useEffectiveTheme();
  const gradient = theme === 'dark'
    ? spectator ? SIDEBAR_GRADIENT_SPECTATOR_DARK : SIDEBAR_GRADIENT_DARK
    : spectator ? SIDEBAR_GRADIENT_SPECTATOR : SIDEBAR_GRADIENT;

  const [moreOpen, setMoreOpen] = useState(false);
  const lastExplore = useRef<string>();
  const lastNews = useRef<string>();
  const exploring = selected !== undefined && EXPLORATION_PAGES.includes(selected);
  const readingNews = selected !== undefined && NEWS_PAGES.includes(selected);
  const inMore = selected !== undefined && MORE_PAGES.includes(selected);
  const more = routes.filter((route) => MORE_PAGES.includes(route.id));

  useEffect(() => {
    if (exploring) lastExplore.current = selected;
    if (readingNews) lastNews.current = selected;
    if (inMore) setMoreOpen(true);
  }, [exploring, readingNews, inMore, selected]);

  useEffect(() => {
    if (!selected || routes.some((route) => route.id === selected)) return;
    const fallback = routes.find((route) => route.id === 'timeline') ?? routes[0];
    if (fallback) useRouteStore.getState().setRoute(fallback);
  }, [routes, selected]);

  if (!current) return null;

  const navigate = (route: Route) => {
    const store = useRouteStore.getState();
    store.clearHistory();
    store.setRoute(route);
  };
  const groupRoute = (group: string[], last?: string) => {
    const available = routes.filter((route) => group.includes(route.id));
    return available.find((route) => route.id === last) ?? available[0];
  };
  const timeline = routes.find((route) => route.id === 'timeline');
  const library = routes.find((route) => route.id === 'library');
  const explore = groupRoute(EXPLORATION_PAGES, lastExplore.current);
  const news = groupRoute(NEWS_PAGES, lastNews.current);

  return (
    <aside
      aria-label="侧边栏"
      style={{ backgroundImage: 'linear-gradient(180deg, ' + gradient.top + ' 0%, ' + gradient.top + ' 80%, ' + gradient.bottom + ' 100%)' }}
      className={clsx(
        'fixed left-0 top-0 bottom-[52px] z-40 flex flex-col overflow-hidden transition-all',
        iconOnly ? 'w-14' : 'w-52',
      )}
    >
      <div className="relative shrink-0"><Account /></div>
      <nav data-guide="main-navigation" aria-label="页面导航" className="min-h-0 flex-1 overflow-y-auto">
        <ul className="space-y-1 py-4">
          {timeline && <NavigationItem label="动态" icon={timeline.icon} iconOnly={iconOnly} active={selected === 'timeline'} onClick={() => navigate(timeline)} />}
          {explore && <NavigationItem label="探索" icon={<CompassOutlined />} iconOnly={iconOnly} active={exploring} onClick={() => navigate(explore)} />}
          {news && <NavigationItem label="资讯" icon={news.icon} iconOnly={iconOnly} active={readingNews} onClick={() => navigate(news)} />}
          {library && <NavigationItem label="本地库" icon={library.icon} iconOnly={iconOnly} active={selected === library.id} onClick={() => navigate(library)} />}
          {pinned && <NavigationItem label="订阅管理" icon={<BellOutlined />} iconOnly={iconOnly} active={selected === 'subscription'} onClick={() => useRouteStore.getState().openPanel('subscription')} />}
          {more.length > 0 && <NavigationItem label="更多功能" icon={<MoreOutlined rotate={90} />} iconOnly={iconOnly} active={inMore && !moreOpen} expanded={moreOpen} onClick={() => setMoreOpen((open) => !open)} />}
        </ul>
        <ul id="sidebar-more-pages" hidden={!moreOpen} className={clsx('space-y-1 pb-3', !iconOnly && 'pl-3')}>
          {more.map((route) => (
            <NavigationItem key={route.id} label={route.name} icon={route.icon} iconOnly={iconOnly} active={selected === route.id} onClick={() => navigate(route)} />
          ))}
        </ul>
      </nav>
      <nav aria-label="侧栏底部" className="shrink-0">
        <ul className="space-y-1 pb-3 pt-1">
          {FOOTER_PAGES.map((id) => {
            const route = routes.find((item) => item.id === id);
            return route && (
              <NavigationItem
                key={id}
                label={route.name}
                icon={route.icon}
                iconOnly={iconOnly}
                active={selected === id}
                dot={id === 'about' && hasUpdate}
                onClick={() => navigate(route)}
              />
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
