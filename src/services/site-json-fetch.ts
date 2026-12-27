import { request } from '../ipc/network';
import { useAppStateStore } from '../stores/app-state';
import { useSettingsStore } from '../stores/settings';

/** 当前是否真的会走代理（系统代理模式下还没取到地址时视为直连） */
function proxyActive(): boolean {
  const s = useSettingsStore.getState();
  if (!s.proxy.enable) return false;
  if (!s.proxy.useSystem) return !!s.proxy.url;
  return !!useAppStateStore.getState().systemProxyUrl;
}

/**
 * 归档站（WordPress REST：moeyo / fig-memo）JSON 请求。
 * 走代理失败（TLS 握手异常、连接失败等）时自动回退直连重试，并在本次会话记住直连可用，
 * 避免代理节点异常时整个站点都刷不出来；站点明确返回 HTTP 状态码时不切换线路。
 */
export function createSiteJsonGetter(opts: {
  label: string;
  headers: Record<string, string>;
  onWarn?: (message: string, extra?: Record<string, unknown>) => void;
}) {
  let preferDirect = false;

  return async function getSiteJson(
    url: string,
    query: Record<string, string>,
  ): Promise<any> {
    const call = async (bypassProxy: boolean, maxRetry: number) => {
      const res = await request({
        method: 'GET',
        responseType: 'json',
        url,
        query,
        headers: opts.headers,
        maxRetry,
        bypassProxy,
      });
      if (res.status >= 400) {
        throw new Error(`请求失败 status=${res.status}`);
      }
      return res.body;
    };

    // 未启用代理（或系统代理地址为空）：直接请求
    if (!proxyActive()) {
      return await call(false, 3);
    }

    const modes = preferDirect
      ? [
          { bypass: true, retries: 3 },
          { bypass: false, retries: 2 },
        ]
      : [
          { bypass: false, retries: 1 },
          { bypass: true, retries: 3 },
        ];

    let lastErr: unknown;
    for (let i = 0; i < modes.length; i += 1) {
      const m = modes[i];
      try {
        const body = await call(m.bypass, m.retries);
        preferDirect = m.bypass;
        return body;
      } catch (err) {
        lastErr = err;
        // 站点已明确返回 HTTP 状态码（非代理网络故障）：不换线路重试
        if (
          err instanceof Error &&
          err.message.startsWith('请求失败 status=')
        ) {
          throw err;
        }
        if (i + 1 < modes.length) {
          opts.onWarn?.(`${opts.label} 请求失败，切换线路重试`, {
            url,
            viaProxy: !m.bypass,
            err: String(err),
          });
        }
      }
    }
    throw lastErr;
  };
}
