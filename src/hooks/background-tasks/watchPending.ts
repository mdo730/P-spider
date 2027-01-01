import { listen } from '@tauri-apps/api/event';

// 先注册再补取，覆盖启动期间和接收下一条通知时仍在处理上一条的情况。
// 注册失败保留旧频率。正常情况下每分钟检查一次，兜底处理漏发的通知。
export function watchPending<T>(
  event: string,
  take: () => Promise<T | null>,
  consume: (value: T) => Promise<void>,
) {
  if (!('__TAURI__' in window || '__TAURI_INTERNALS__' in window)) return;
  let stopped = false;
  let busy = false;
  let requested = false;
  let timer: number | undefined;
  let unlisten: (() => void) | undefined;

  const drain = async () => {
    if (stopped) return;
    requested = true;
    if (busy) return;
    busy = true;
    try {
      while (!stopped && requested) {
        requested = false;
        const value = await take();
        if (value == null) continue;
        requested = true;
        try {
          await consume(value);
        } catch (err) {
          log.warn(event, err);
        }
      }
    } catch (err) {
      log.warn(event, err);
    } finally {
      busy = false;
    }
  };

  void listen(event, () => void drain()).then((off) => {
    if (stopped) return off();
    unlisten = off;
    timer = window.setInterval(drain, 60_000);
    void drain();
  }, () => {
    if (stopped) return;
    timer = window.setInterval(drain, 1500);
    void drain();
  });
  return () => {
    stopped = true;
    unlisten?.();
    window.clearInterval(timer);
  };
}
