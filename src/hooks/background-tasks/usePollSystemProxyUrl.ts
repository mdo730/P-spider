import { invoke } from '@tauri-apps/api';
import { listen } from '@tauri-apps/api/event';
import { useEffect } from 'react';
import { getSystemProxy } from '../../ipc/network';
import { useAppStateStore } from '../../stores/app-state';

export function usePollSystemProxyUrl() {
  useEffect(() => {
    if (!('__TAURI__' in window || '__TAURI_INTERNALS__' in window)) return;
    let stopped = false;
    let watching = false;
    let busy = false;
    let requested = false;
    let timer: number | undefined;
    let unlisten: (() => void) | undefined;

    const refresh = async () => {
      if (stopped) return;
      requested = true;
      if (busy) return;
      busy = true;
      window.clearTimeout(timer);
      try {
        while (!stopped && requested) {
          requested = false;
          const url = await getSystemProxy();
          const state = useAppStateStore.getState();
          if (!stopped && url !== state.systemProxyUrl) state.setSystemProxyUrl(url);
        }
      } catch (err) {
        log.error('Get system proxy failed', err);
      } finally {
        busy = false;
        // 注册表监听不可用时保留原有轮询。正常时每分钟校验一次。
        if (!stopped) timer = window.setTimeout(refresh, watching ? 60_000 : 1000);
      }
    };

    void (async () => {
      try {
        const off = await listen<boolean>('system-proxy-changed', ({ payload }) => {
          watching = payload;
          void refresh();
        });
        if (stopped) return off();
        unlisten = off;
        watching = await invoke<boolean>('system_proxy_watch_active');
      } catch {
        watching = false;
      }
      void refresh();
    })();
    return () => {
      stopped = true;
      unlisten?.();
      window.clearTimeout(timer);
    };
  }, []);
}
