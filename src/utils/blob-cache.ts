export type ImageLane = 'regular' | 'pawchive';
export type ImageLoader = (signal: AbortSignal) => Promise<Blob>;
type ImageListener = (url?: string) => void;

interface ImageEntry {
  key: string;
  lane: ImageLane;
  load: ImageLoader;
  listeners: Set<ImageListener>;
  controller?: AbortController;
  url?: string;
  bytes: number;
}

/** LRU for unreferenced Blob URLs. Active subscribers pin their image. */
export class BlobCache {
  private entries = new Map<string, ImageEntry>();
  private idle = new Map<string, ImageEntry>();
  private waiting = new Set<ImageEntry>();
  private running = { regular: 0, pawchive: 0 };
  private idleBytes = 0;
  private keepIdle = true;
  private liveBytes = 0;
  private hits = 0;
  private shared = 0;
  private started = 0;
  private cancelled = 0;

  constructor(
    private idleBudget = 32 * 1024 * 1024,
    private maxIdleEntries = 800,
    private maxIdleImageBytes = 4 * 1024 * 1024,
    private concurrency = { regular: 6, pawchive: 2 },
  ) {}

  subscribe(
    key: string,
    lane: ImageLane,
    load: ImageLoader,
    listener: ImageListener,
  ): () => void {
    let entry = this.entries.get(key);
    if (entry) {
      if (entry.url) this.hits++;
      else this.shared++;
      if (this.idle.delete(key)) this.idleBytes -= entry.bytes;
    } else {
      entry = { key, lane, load, listeners: new Set(), bytes: 0 };
      this.entries.set(key, entry);
      this.waiting.add(entry);
    }

    const held = entry;
    held.listeners.add(listener);
    if (held.url) listener(held.url);
    this.dispatch();
    return () => {
      if (!held.listeners.delete(listener) || held.listeners.size) return;
      if (!held.url) {
        if (this.entries.get(key) === held) {
          this.cancelled++;
          this.entries.delete(key);
        }
        this.waiting.delete(held);
        held.controller?.abort();
        return;
      }
      if (!this.keepIdle || held.bytes > this.maxIdleImageBytes || !this.idleBudget) {
        this.discard(held);
        return;
      }
      this.idle.set(key, held);
      this.idleBytes += held.bytes;
      while (this.idleBytes > this.idleBudget || this.idle.size > this.maxIdleEntries) {
        const oldest = this.idle.values().next().value;
        if (oldest) this.discard(oldest);
      }
    };
  }

  setIdleEnabled(enabled: boolean): void {
    this.keepIdle = enabled;
    if (!enabled) this.clearIdle();
  }

  clearIdle(): void {
    for (const entry of this.idle.values()) this.discard(entry);
  }

  stats() {
    return {
      idleBytes: this.idleBytes,
      inUseBytes: this.liveBytes - this.idleBytes,
      idleEntries: this.idle.size,
      queued: this.waiting.size,
      running: this.running.regular + this.running.pawchive,
      hits: this.hits,
      shared: this.shared,
      started: this.started,
      cancelled: this.cancelled,
    };
  }

  private discard(entry: ImageEntry): void {
    if (this.idle.delete(entry.key)) this.idleBytes -= entry.bytes;
    this.entries.delete(entry.key);
    if (entry.url) {
      this.liveBytes -= entry.bytes;
      URL.revokeObjectURL(entry.url);
    }
  }

  private dispatch(): void {
    for (const entry of this.waiting) {
      const lane = entry.lane;
      if (this.running[lane] >= this.concurrency[lane]) continue;
      this.waiting.delete(entry);
      this.running[lane]++;
      this.started++;
      void this.load(entry).finally(() => {
        this.running[lane]--;
        this.dispatch();
      });
    }
  }

  private async load(entry: ImageEntry): Promise<void> {
    const controller = new AbortController();
    entry.controller = controller;
    try {
      const blob = await entry.load(controller.signal);
      if (controller.signal.aborted) return;
      entry.url = URL.createObjectURL(blob);
      entry.bytes = blob.size;
      this.liveBytes += entry.bytes;
    } catch {
      if (controller.signal.aborted) return;
      this.entries.delete(entry.key);
    }
    for (const listener of entry.listeners) listener(entry.url);
  }
}

export const imageBlobCache = new BlobCache();

if (typeof document !== 'undefined') {
  imageBlobCache.setIdleEnabled(!document.hidden);
  document.addEventListener('visibilitychange', () => {
    imageBlobCache.setIdleEnabled(!document.hidden);
  });
}

if (import.meta.env.DEV) {
  Object.assign(window, { pSpiderImageCacheStats: () => imageBlobCache.stats() });
}
