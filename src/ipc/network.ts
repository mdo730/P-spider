import { getErrorMessage } from '../utils/error';
import { invoke } from '@tauri-apps/api';
import { Response } from '../interfaces/Response';
import { RequestOptions } from '../interfaces/RequestOptions';
import * as R from 'ramda';
import { useAppStateStore } from '../stores/app-state';
import { useSettingsStore } from '../stores/settings';
import { delay } from '../utils';
import { pawchiveScheduler } from '../services/pawchive-download-scheduler';
import { pawchiveRetryAfterDeadline } from '../services/pawchive-download-retry';
import { isPawchiveUrl, PAWCHIVE_REFERER, pawchiveUserAgent } from '../services/pawchive-request';

const MAX_RETRY_COUNT = 16;
const MAX_RETRY_DELAY = 16000;
const INITIAL_RETRY_DELAY = 100;
/** 系统代理为空时的兜底重查节流（毫秒），避免每次请求都额外发一次 IPC */
let lastSystemProxyProbe = 0;

let log: ICategoriedLogger;

export async function request(options: RequestOptions) {
  if (!log) {
    log = window.log.category('NET');
  }
  const url = new URL(options.url);

  if (options.query) {
    Object.entries(options.query).forEach(([k, v]) => {
      url.searchParams.append(k, v);
    });
  }

  const settings = useSettingsStore.getState();
  const appState = useAppStateStore.getState();
  // useSystem 时用轮询到的系统代理地址显式传给后端，避免 reqwest 系统代理缓存问题
  // bypassProxy：绕过代理直连（pawchive 等免登录站点直连更快）
  const useProxy = options.imageProxy?.enabled ?? (!options.bypassProxy && settings.proxy.enable);
  let resolvedProxy = options.imageProxy?.url ?? (useProxy
    ? settings.proxy.useSystem
      ? appState.systemProxyUrl
      : settings.proxy.url
    : '');
  // 「使用系统代理」但还没轮询到地址时（例如刚启动）：先主动查一次，避免请求漏掉代理
  if (!options.imageProxy && useProxy && settings.proxy.useSystem && !resolvedProxy) {
    const now = Date.now();
    if (now - lastSystemProxyProbe > 800) {
      lastSystemProxyProbe = now;
      try {
        const sys = await getSystemProxy();
        if (sys) {
          useAppStateStore.getState().setSystemProxyUrl(sys);
          resolvedProxy = sys;
        }
      } catch {
        // ignore：没有系统代理时走系统默认行为
      }
    }
  }
  options.signal?.throwIfAborted();
  if (isPawchiveUrl(url)) {
    const release = await pawchiveScheduler.acquire(() => !options.signal?.aborted, options.responseType === 'binary' || options.responseType === 'image');
    if (!release) {
      if (options.signal?.aborted) throw new Error('Pawchive 请求已取消');
      throw new Error('Pawchive HTTP 429 冷却中');
    }
    try {
      if (useProxy && !resolvedProxy) throw new Error('Pawchive 代理未就绪');
      const headers = Object.fromEntries(Object.entries(options.headers ?? {})
        .filter(([key]) => !['user-agent', 'referer'].includes(key.toLowerCase())));
      const response = await requestInternal(
        options.method ?? 'GET', url.href, options.body ?? '',
        useProxy, resolvedProxy,
        { ...headers, 'User-Agent': await pawchiveUserAgent(), Referer: PAWCHIVE_REFERER },
        options.responseType,
        options.signal,
      );
      if (response.status === 429) {
        const now = Date.now();
        pawchiveScheduler.deferUntil(pawchiveRetryAfterDeadline(
          response.headers['retry-after']?.[0], response.headers.date?.[0], now,
        ) ?? now + 600_000);
      }
      return response;
    } finally {
      release();
    }
  }
  const maxRetry = options.maxRetry ?? MAX_RETRY_COUNT;
  let remainingRetryCount = maxRetry;
  let retryDelay = INITIAL_RETRY_DELAY;
  let lastErr: unknown;

  while (remainingRetryCount > 0) {
    try {
      return await requestInternal(
        R.defaultTo('GET', options.method),
        url.href,
        R.defaultTo('', options.body),
        useProxy,
        resolvedProxy,
        R.defaultTo({}, options.headers),
        options.responseType,
        options.signal,
      );
    } catch (err: unknown) {
      options.signal?.throwIfAborted();
      lastErr = err;
      // 响应体不是 JSON（如站点返回 HTML/空体/被墙页）→ 重试无意义，立即失败，避免长时间退避卡住
      const msg = String(getErrorMessage(err) ?? err);
      if (
        /decoding response body|expected value|invalid type|EOF while parsing|key must be a string/i.test(
          msg,
        )
      ) {
        log.error('Response is not JSON, abort retry:', msg);
        throw err;
      }
      log.warn(
        `Request failed, retry after ${retryDelay}ms, remaining retry count: ${remainingRetryCount}`,
        err,
      );
      await delay(retryDelay);
      remainingRetryCount--;
      retryDelay *= 2;
      if (retryDelay > MAX_RETRY_DELAY) {
        retryDelay = MAX_RETRY_DELAY;
      }
    }
  }

  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  log.error('Max retry count reached, last error:', lastErr);
  throw new Error(msg);
}

let reqIdGlobal = 0;
const imageRequestScope = Date.now().toString(36);

async function requestInternal(
  method: string,
  url: string,
  body: string,
  enableProxy: boolean,
  proxyUrl: string,
  headers: Record<string, string>,
  responseType: string,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  const startTs = Date.now();
  const reqId = reqIdGlobal++;
  const privatePawchiveRequest = isPawchiveUrl(new URL(url));
  const imageRequest = responseType === 'image';
  const loggedUrl = imageRequest || privatePawchiveRequest ? new URL(url).hostname : url;
  if (imageRequest) log.info(`REQ_${reqId}`, method, loggedUrl, { responseType });
  else log.info(`REQ_${reqId}`, method, loggedUrl, {
    body,
    enableProxy,
    proxyUrl: privatePawchiveRequest ? undefined : proxyUrl,
    headers: {
      ...headers,
      Cookie: headers.Cookie ? '******' : undefined,
    },
    responseType,
  });

  const imageRequestId = imageRequest && signal
    ? `${imageRequestScope}-${reqId}`
    : undefined;
  const cancel = () => {
    void invoke('network_cancel_image', { requestId: imageRequestId }).catch(() => undefined);
  };
  if (imageRequestId) signal?.addEventListener('abort', cancel, { once: true });
  let res: Response;
  try {
    res = await invoke<Response>('network_fetch', {
      method,
      url,
      body,
      enableProxy,
      proxyUrl,
      headers,
      responseType,
      requestId: imageRequestId,
    });
    signal?.throwIfAborted();
  } finally {
    if (imageRequestId) signal?.removeEventListener('abort', cancel);
  }

  const endTs = Date.now() - startTs;
  // 只打印状态与耗时，避免每次同步序列化整个响应体（大 JSON 会卡主线程）
  log.info(`RES_${reqId}(+${endTs}ms)`, res.status, loggedUrl);

  return res;
}

export async function getSystemProxy(): Promise<string> {
  const map: Record<string, string> = await invoke(
    'network_get_system_proxy_url',
  );
  const value = map.https?.trim() || map.http?.trim();
  if (!value) return '';
  return value.includes('://') ? value : `http://${value}`;
}
