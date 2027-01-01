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

const MAX_HISTORY = 50;

export interface RouteStore {
  route: Route | null;
  setRoute: (route: Route) => void;
  openPanel: (page: 'subscription' | 'download-management', errorsOnly?: boolean) => void;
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
  /** 导航历史栈（详情「← 返回」用） */
  history: NavEntry[];
  clearHistory: () => void;
  popHistory: () => NavEntry | null;
}

export const useRouteStore = create<RouteStore>((set, get) => ({
  route: null,
  setRoute: (route: Route) => {
    if (route.id !== get().route?.id) startRouteSample(route.id);
    set({
      route,
    });
    setRouteToHash(route);
  },
  openPanel: (page, errorsOnly) => {
    const route = ROUTES.find((entry) => entry.id === page);
    if (!route) return;
    if (errorsOnly && page === 'subscription') set({ subscriptionFilter: { status: 'error' } });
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
    if (route) {
      if (origin !== null) {
        const entry = origin || { page: get().route?.id || page };
        set((s) => ({
          history: [...s.history, entry].slice(-MAX_HISTORY),
        }));
      }
      if (route.id !== get().route?.id) startRouteSample(route.id);
      set({ route, pendingArticle: { page, postId } });
      setRouteToHash(route);
    }
  },
  clearPendingArticle: () => set({ pendingArticle: null }),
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
