import { recordPerformance } from '../utils/performance-samples';
import { fetchIntelFeed, HpoiIntelPage, HpoiIntelSubType } from './hpoi-intel';

const CACHE_LIMIT = 4;
const CACHE_TTL = 3 * 60 * 1000;
const sessions = new Map<string, IntelFeedSession>();

interface FeedSnapshot {
  items: HpoiIntelPage['items'];
  cursor?: string;
  loading: boolean;
  loadingMore: boolean;
}

class IntelFeedSession {
  private generation = 0;
  private loadedAt = 0;
  private firstRequest?: Promise<void>;
  private moreRequest?: Promise<void>;
  private listeners = new Set<() => void>();
  private state: FeedSnapshot;

  constructor(
    readonly version: number,
    private categoryId: number,
    private subType: HpoiIntelSubType,
    initialItems: FeedSnapshot['items'],
  ) {
    this.state = {
      items: initialItems,
      loading: initialItems.length === 0,
      loadingMore: false,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  snapshot = (): FeedSnapshot => this.state;

  hasPendingRequest(): boolean {
    return Boolean(this.firstRequest || this.moreRequest);
  }

  private update(change: Partial<FeedSnapshot>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private async request(lastTime?: string): Promise<HpoiIntelPage> {
    const started = performance.now();
    try {
      return await fetchIntelFeed({ categoryId: this.categoryId, subType: this.subType, lastTime });
    } finally {
      recordPerformance('intel-request-ms', performance.now() - started, 'intel');
    }
  }

  load(force = false): Promise<void> {
    if (this.firstRequest) {
      recordPerformance('intel-request-shared', 1, 'intel');
      return this.firstRequest;
    }
    if (!force && this.loadedAt && Date.now() - this.loadedAt < CACHE_TTL) {
      recordPerformance('intel-feed-cache-hit', 1, 'intel');
      return Promise.resolve();
    }

    const generation = ++this.generation;
    this.moreRequest = undefined;
    this.firstRequest = this.request().then((page) => {
      if (generation !== this.generation) return;
      this.loadedAt = Date.now();
      this.update({ items: page.items, cursor: page.lastTime });
    }).finally(() => {
      this.firstRequest = undefined;
      this.update({ loading: false });
      pruneSessions();
    });
    this.update({ loading: true, loadingMore: false });
    return this.firstRequest;
  }

  loadMore(): Promise<void> {
    if (this.moreRequest) {
      recordPerformance('intel-request-shared', 1, 'intel');
      return this.moreRequest;
    }
    const cursor = this.state.cursor;
    if (!cursor || this.firstRequest) return Promise.resolve();

    const generation = this.generation;
    this.moreRequest = this.request(cursor).then((page) => {
      if (generation !== this.generation) return;
      this.update({
        items: [...this.state.items, ...page.items],
        cursor: page.lastTime === cursor ? undefined : page.lastTime,
      });
    }).catch((error: unknown) => {
      if (generation === this.generation) throw error;
    }).finally(() => {
      if (generation === this.generation) {
        this.moreRequest = undefined;
        this.update({ loadingMore: false });
        pruneSessions();
      }
    });
    this.update({ loadingMore: true });
    return this.moreRequest;
  }
}

function pruneSessions(protectedSession?: IntelFeedSession): void {
  if (sessions.size <= CACHE_LIMIT) return;
  for (const [key, session] of sessions) {
    if (session !== protectedSession && !session.hasPendingRequest()) sessions.delete(key);
    if (sessions.size <= CACHE_LIMIT) return;
  }
}

export function getIntelFeedSession(categoryId: number, subType: HpoiIntelSubType, version: number) {
  const key = `${categoryId}:${subType}`;
  const previous = sessions.get(key);
  const session = previous?.version === version
    ? previous
    : new IntelFeedSession(version, categoryId, subType, previous?.snapshot().items ?? []);
  sessions.delete(key);
  sessions.set(key, session);
  pruneSessions(session);
  return session;
}
