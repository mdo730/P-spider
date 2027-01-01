import { recordPerformance } from '../utils/performance-samples';
import { loadCachedSitePosts, MoeyoListItem, refreshSitePosts } from './moeyo';
import { useSiteCacheStore } from '../stores/site-cache';

const ITEMS_TTL = 3 * 60 * 1000;
const REFRESH_INTERVAL = 5 * 60 * 1000;
let cache: { version: number; at: number; items: MoeyoListItem[] } | undefined;
let lastRefreshAt = 0;
let refreshedVersion = -1;
let refreshTail = Promise.resolve();
const reads = new Map<number, Promise<MoeyoListItem[] | null>>();
const refreshes = new Map<number, Promise<MoeyoListItem[] | null>>();

export function currentMoeyoItems(version: number): MoeyoListItem[] | null {
  return cache?.version === version && Date.now() - cache.at < ITEMS_TTL ? cache.items : null;
}

export function shouldRefreshMoeyoItems(version: number): boolean {
  return refreshedVersion !== version || Date.now() - lastRefreshAt > REFRESH_INTERVAL;
}

function remember(items: MoeyoListItem[] | null, version: number) {
  if (items && useSiteCacheStore.getState().version === version) {
    cache = { version, at: Date.now(), items };
  }
  return items;
}

export function readMoeyoList(version: number): Promise<MoeyoListItem[] | null> {
  const pending = reads.get(version);
  if (pending) return pending;
  const started = performance.now();
  const before = cache;
  const read = loadCachedSitePosts().then((items) => {
    // 刷新可能先于旧磁盘读取完成，缓存以联网刷新为准。
    if (cache?.version === version && cache !== before)
      return cache.items;
    return remember(items, version);
  }).finally(() => {
    reads.delete(version);
    recordPerformance('moeyo-list-read-ms', performance.now() - started, 'moeyo');
  });
  reads.set(version, read);
  return read;
}

export function refreshMoeyoList(version: number): Promise<MoeyoListItem[] | null> {
  const pending = refreshes.get(version);
  if (pending) {
    recordPerformance('moeyo-list-request-shared', 1, 'moeyo');
    return pending;
  }

  const refresh = refreshTail.then(async () => {
    if (useSiteCacheStore.getState().version !== version) return null;
    const started = performance.now();
    try {
      const items = await refreshSitePosts();
      if (useSiteCacheStore.getState().version === version) {
        lastRefreshAt = Date.now();
        refreshedVersion = version;
      }
      return remember(items, version);
    } finally {
      recordPerformance('moeyo-list-refresh-ms', performance.now() - started, 'moeyo');
    }
  }).finally(() => refreshes.delete(version));
  refreshTail = refresh.then(() => undefined, () => undefined);
  refreshes.set(version, refresh);
  return refresh;
}
