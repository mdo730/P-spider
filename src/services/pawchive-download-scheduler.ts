import { delay } from '../utils';

const REQUEST_SPACING_MS = 1200;
const COOLDOWN_KEY = 'p-spider:pawchive-cooldown';

function savedCooldown(): number {
  try {
    const deadline = Number(globalThis.localStorage.getItem(COOLDOWN_KEY));
    return Number.isFinite(deadline) && deadline > Date.now() && deadline <= 8.64e15 ? deadline : 0;
  } catch {
    return 0;
  }
}

export class PawchiveDownloadScheduler {
  private tail = Promise.resolve();
  private nextDispatchAt = 0;
  private cooldownUntil = savedCooldown();
  private busy = false;
  private reservations = 0;

  get coolingUntil(): number {
    return this.cooldownUntil;
  }

  deferUntil(deadline: number): void {
    if (!Number.isFinite(deadline) || deadline <= this.cooldownUntil || deadline <= Date.now()) return;
    this.cooldownUntil = deadline;
    try {
      globalThis.localStorage.setItem(COOLDOWN_KEY, String(deadline));
    } catch {
      // The scheduler still honors the deadline for this session.
    }
  }

  observeBusy(busy: boolean): void {
    if (this.busy && !busy) this.setDispatchSpacing();
    this.busy = busy;
  }

  private setDispatchSpacing(): void {
    this.nextDispatchAt = Date.now() + REQUEST_SPACING_MS;
  }

  tryAcquire(): (() => void) | undefined {
    if (this.busy || this.reservations > 0 ||
        Date.now() < Math.max(this.cooldownUntil, this.nextDispatchAt)) return;
    return this.reserve();
  }

  private reserve(): () => void {
    this.reservations++;
    let unlock!: () => void;
    this.tail = new Promise<void>((resolve) => { unlock = resolve; });
    return () => {
      this.reservations--;
      unlock();
    };
  }

  finishProbe(release: () => void): void {
    this.setDispatchSpacing();
    release();
  }

  async acquire(isQueued: () => boolean, background = false): Promise<(() => void) | undefined> {
    while (background && (this.busy || this.reservations > 0) && isQueued() && Date.now() >= this.cooldownUntil) {
      await delay(200);
    }
    if (!isQueued() || Date.now() < this.cooldownUntil) return;
    const previous = this.tail;
    const unlock = this.reserve();
    await previous;
    let acquired = false;
    try {
      while (isQueued()) {
        const now = Date.now();
        if (now < this.cooldownUntil) return;
        const wait = this.nextDispatchAt - now;
        if (this.busy || wait > 0) {
          await delay(this.busy ? 400 : wait);
          continue;
        }
        acquired = true;
        return () => {
          this.setDispatchSpacing();
          unlock();
        };
      }
    } finally {
      if (!acquired) unlock();
    }
  }
}

export const pawchiveScheduler = new PawchiveDownloadScheduler();
