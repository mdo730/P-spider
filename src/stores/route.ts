import { create } from 'zustand';
import { ROUTES } from '../constants/routes';
import { Route } from '../interfaces/Route';
import { startRouteSample } from '../utils/performance-samples';
import type { SubscriptionFilter } from '../utils/filter-subscriptions';

function getRouteFromHash(): Route | null {
  if (!location.hash) return null;

  return ROUTES.find((route) => route.id === location.hash.slice(1)) || null;
}

function setRouteToHash(route: Route) {
  location.hash = route.id;
}

/** 导航历史栈条目（用于详情「← 返回」） */
export interface NavEntry {
  page: string;
  postId?: string;
  focusId?: string;
}

interface HpoiCompany {
  id: number;
  name: string;
}

interface HpoiCompanyNavigation extends HpoiCompany {
  origin?: NavEntry;
  fromIntel: boolean;
}

const MAX_HISTORY = 50;

export interface RouteStore {
  route: Route | null;
  setRoute: (route: Route) => void;
  openPanel: (page: 'subscription' | 'download-management') => void;
  returnFromPanel: () => void;
  subscriptionFilter: SubscriptionFilter;
  setSubscriptionFilter: (update: SubscriptionFilter | ((previous: SubscriptionFilter) => SubscriptionFilter)) => void;
  /** 跨页跳转并打开指定文章（时间流「查看正文」用） */
  pendingArticle: { page: string; postId: string } | null;
  /**
   * 跳转并打开指定文章。origin：入栈的“来源”条目；
   * 不传则用当前页；传 null 表示**不入栈**（供“返回”自身使用，避免来回叠加）。
   */
  openArticle: (page: string, postId: string, origin?: NavEntry | null) => void;
  clearPendingArticle: () => void;
  pendingHpoiCompany: HpoiCompanyNavigation | null;
  /** id 是厂商 URL 中的 ID；跨站详情传入来源 page 和 postId。 */
  openHpoiCompany: (company: HpoiCompany, origin?: NavEntry) => void;
  consumeHpoiCompany: (entry: HpoiCompanyNavigation, useIntelHistory: boolean) => boolean;
  /** 导航历史栈（详情「← 返回」用） */
  history: NavEntry[];
  clearHistory: () => void;
  popHistory: () => NavEntry | null;
}

export const useRouteStore = create<RouteStore>((set, get) => ({
  route: null,
  setRoute: (route: Route) => {
    if (route.id !== get().route?.id) startRouteSample(route.id);
    set((state) => ({
      route,
      pendingHpoiCompany: route.id === 'intel' ? state.pendingHpoiCompany : null,
    }));
    setRouteToHash(route);
  },
  openPanel: (page) => {
    const route = ROUTES.find((entry) => entry.id === page);
    if (!route) return;
    if (page === 'subscription' && ['alerts', 'error'].includes(get().subscriptionFilter.status ?? '')) {
      set({ subscriptionFilter: {} });
    }
    const origin = get().route;
    if (origin?.id === page) return;
    if (origin) {
      const focusId = document.activeElement?.id || undefined;
      set((state) => ({ history: [...state.history, { page: origin.id, focusId }].slice(-MAX_HISTORY) }));
    }
    get().setRoute(route);
  },
  returnFromPanel: () => {
    const origin = get().popHistory();
    if (origin?.postId) {
      get().openArticle(origin.page, origin.postId, null);
      return;
    }
    const route = ROUTES.find((entry) => entry.id === origin?.page);
    if (route) {
      get().setRoute(route);
      const focusId = origin?.focusId;
      if (focusId) requestAnimationFrame(() => document.getElementById(focusId)?.focus({ preventScroll: true }));
    }
  },
  subscriptionFilter: {},
  setSubscriptionFilter: (update) => set((state) => ({
    subscriptionFilter: typeof update === 'function' ? update(state.subscriptionFilter) : update,
  })),
  pendingArticle: null,
  openArticle: (page: string, postId: string, origin?: NavEntry | null) => {
    const route = ROUTES.find((r) => r.id === page) || null;
    if (!route) return;
    if (route.id !== get().route?.id) startRouteSample(route.id);
    set((state) => {
      const entry = origin === null
        ? null
        : origin ?? state.pendingHpoiCompany?.origin ?? { page: state.route?.id || page };
      return {
        route,
        history: entry ? [...state.history, entry].slice(-MAX_HISTORY) : state.history,
        pendingArticle: { page, postId },
        pendingHpoiCompany: null,
      };
    });
    setRouteToHash(route);
  },
  clearPendingArticle: () => set({ pendingArticle: null }),
  pendingHpoiCompany: null,
  openHpoiCompany: ({ id, name }, origin) => {
    const route = ROUTES.find((entry) => entry.id === 'intel');
    const label = name.trim();
    if (!route || !Number.isSafeInteger(id) || id <= 0 || !label) return;
    const state = get();
    const currentPage = state.route?.id;
    if (currentPage !== route.id) startRouteSample(route.id);
    set({
      route,
      pendingArticle: null,
      pendingHpoiCompany: {
        id,
        name: label,
        origin: origin ?? state.pendingHpoiCompany?.origin ??
          (currentPage && currentPage !== route.id ? { page: currentPage } : undefined),
        fromIntel: state.pendingHpoiCompany?.fromIntel ??
          (currentPage === route.id && !state.pendingArticle),
      },
    });
    setRouteToHash(route);
  },
  // 等 Intel 确认打开后才记录来源，避免被新导航替换的请求留下历史条目。
  consumeHpoiCompany: (entry, useIntelHistory) => {
    const state = get();
    if (state.route?.id !== 'intel' || state.pendingHpoiCompany !== entry) return false;
    set({
      pendingHpoiCompany: null,
      history: !useIntelHistory && entry.origin
        ? [...state.history, entry.origin].slice(-MAX_HISTORY)
        : state.history,
    });
    return true;
  },
  history: [],
  clearHistory: () => set({ history: [] }),
  popHistory: () => {
    const h = get().history;
    if (h.length === 0) return null;
    const last = h[h.length - 1];
    set({ history: h.slice(0, -1) });
    return last;
  },
}));

// 推迟设置 route，避免因循环引用导致报错
setTimeout(() => {
  useRouteStore.setState({
    route: getRouteFromHash() || ROUTES[0],
  });
}, 10);
