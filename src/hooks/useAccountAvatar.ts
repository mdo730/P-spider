import { useEffect, useState } from 'react';
import type { TwitterAccountInfo } from '../interfaces/TwitterAccountInfo';
import { request } from '../ipc/network';
import { useAppStateStore } from '../stores/app-state';
import { useClashStore } from '../stores/clash';
import { useSettingsStore } from '../stores/settings';
import { getAccountAvatar } from '../twitter/api';

const CACHE_KEY = 'p-spider.x-avatar';
interface Avatar {
  account: string;
  src: string;
}

function readAvatar(): Avatar | undefined {
  try {
    const entry = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (typeof entry?.account === 'string' && entry?.src?.startsWith('data:image/')) return entry;
  } catch { /* WebView 可能禁用本地存储 */ }
}

async function loadAvatar(url: string, signal: AbortSignal) {
  if (!/^https:\/\/(?:pbs|abs)\.twimg\.com\//i.test(url)) return;
  const response = await request({
    method: 'GET', url, responseType: 'image', signal, maxRetry: 1,
    headers: { Referer: 'https://x.com/', 'User-Agent': navigator.userAgent },
  });
  if (response.status !== 200 || typeof response.body !== 'string' || !response.body) return;
  const type = response.headers['content-type']?.[0]?.split(';')[0] || 'image/jpeg';
  if (!/^image\/(jpeg|png|gif|webp|avif)$/i.test(type)) return;
  const image = new Image();
  image.src = 'data:' + type + ';base64,' + response.body;
  await image.decode();
  return image.src;
}

export function useAccountAvatar(info: TwitterAccountInfo | null) {
  const [avatar, setAvatar] = useState(readAvatar);
  const account = info?.screenName.toLowerCase();
  const loggedIn = useAppStateStore((s) => !!s.cookieString);
  const proxy = useSettingsStore((s) => !s.proxy.enable ? '' : s.proxy.useSystem ? 'system' : s.proxy.url);
  const system = useAppStateStore((s) => proxy === 'system' ? s.systemProxyUrl : '');
  const node = useClashStore((s) => s.running ? s.now || 'AUTO' : '');

  useEffect(() => {
    if (!loggedIn) {
      setAvatar(undefined);
      try { localStorage.removeItem(CACHE_KEY); } catch { /* 无缓存 */ }
    }
  }, [loggedIn]);

  useEffect(() => {
    if (!loggedIn || !info || !account) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let url = info.avatar;
    let queried = false;
    let busy = false;
    let done = false;
    let attempts = 0;
    const refresh = async () => {
      if (signal.aborted || busy || done) return;
      busy = true;
      let src = await loadAvatar(url, signal).catch(() => undefined);
      if (!src && !queried && !signal.aborted) {
        queried = true;
        const fresh = await getAccountAvatar(info.screenName).catch(() => '');
        if (fresh && fresh !== url && !signal.aborted) {
          url = fresh;
          src = await loadAvatar(url, signal).catch(() => undefined);
        }
      }
      busy = false;
      if (signal.aborted) return;
      if (src) {
        done = true;
        const entry = { account, src };
        setAvatar(entry);
        // 只缓存最近一次成功解码的小头像，不写入登录凭据或远端请求地址。
        try {
          if (src.length <= 350000) localStorage.setItem(CACHE_KEY, JSON.stringify(entry));
          else localStorage.removeItem(CACHE_KEY);
        } catch { /* 存储配额不足不影响显示 */ }
      } else if (url && attempts < 3) {
        timer = window.setTimeout(refresh, 1500 * 2 ** attempts++);
      }
    };
    const online = () => {
      window.clearTimeout(timer);
      queried = false;
      void refresh();
    };
    void refresh();
    window.addEventListener('online', online);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('online', online);
    };
  }, [account, info, loggedIn, proxy, system, node]);

  return loggedIn && account && avatar?.account === account ? avatar.src : undefined;
}
