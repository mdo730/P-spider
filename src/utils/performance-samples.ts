type MeasuredPage = 'library' | 'intel' | 'moeyo';
type Metric =
  | 'route-commit-ms'
  | 'route-paint-ms'
  | 'list-paint-ms'
  | 'list-mounted-items'
  | 'long-task-ms'
  | 'startup-paint-ms'
  | 'library-index-fallback'
  | 'library-index-read-ms'
  | 'library-index-parse-ms'
  | 'library-root-rollup-ms'
  | 'library-root-cache-hit'
  | 'library-root-count-ms'
  | 'library-detail-query-ms'
  | 'library-tags-revision'
  | 'intel-request-ms'
  | 'intel-request-shared'
  | 'intel-feed-cache-hit'
  | 'moeyo-list-cache-hit'
  | 'moeyo-list-read-ms'
  | 'moeyo-list-refresh-ms'
  | 'moeyo-list-request-shared';

interface Sample {
  metric: Metric;
  value: number;
  page?: MeasuredPage;
}

const samples: Sample[] = [];
const SAMPLE_LIMIT = 512;
let next = 0;
let activeNavigation:
  | { page: MeasuredPage; started: number; firstListRecorded: boolean }
  | undefined;

export function recordPerformance(
  metric: Metric,
  value: number,
  page?: MeasuredPage,
): void {
  samples[next] = { metric, value, page };
  next = (next + 1) % SAMPLE_LIMIT;
}

export function startRouteSample(id: string | undefined): void {
  activeNavigation =
    id === 'library' || id === 'intel' || id === 'moeyo'
      ? { page: id, started: performance.now(), firstListRecorded: false }
      : undefined;
}

export function sampleRouteCommit(id: string | undefined): () => void {
  const nav = activeNavigation;
  if (!nav || nav.page !== id) return () => undefined;
  recordPerformance('route-commit-ms', performance.now() - nav.started, nav.page);
  return afterPaint(() => {
    if (activeNavigation === nav)
      recordPerformance('route-paint-ms', performance.now() - nav.started, nav.page);
  });
}

export function sampleListPaint(page: MeasuredPage, mounted: number): () => void {
  const nav = activeNavigation;
  if (mounted === 0 || !nav || nav.page !== page || nav.firstListRecorded)
    return () => undefined;
  return afterPaint(() => {
    if (activeNavigation !== nav || nav.firstListRecorded) return;
    nav.firstListRecorded = true;
    recordPerformance('list-paint-ms', performance.now() - nav.started, page);
    recordPerformance('list-mounted-items', mounted, page);
  });
}

export function afterPaint(callback: () => void): () => void {
  let second = 0;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(callback);
  });
  return () => {
    cancelAnimationFrame(first);
    cancelAnimationFrame(second);
  };
}

export function observeLongTasks(): () => void {
  if (!globalThis.PerformanceObserver?.supportedEntryTypes.includes('longtask'))
    return () => undefined;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      recordPerformance('long-task-ms', entry.duration);
  });
  observer.observe({ type: 'longtask', buffered: true });
  return () => observer.disconnect();
}

// 仅开发模式暴露本机数值快照，方便 DevTools 复测。
if (import.meta.env.DEV) {
  Object.assign(window, {
    pSpiderPerformanceSamples: () => [
      ...samples.slice(next),
      ...samples.slice(0, next),
    ].map((sample) => ({ ...sample })),
  });
}
