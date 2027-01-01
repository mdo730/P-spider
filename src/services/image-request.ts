import { request } from '../ipc/network';
import { isPawchiveUrl } from './pawchive-request';

export interface ImageProxy {
  mode: 'direct' | 'system' | 'custom';
  url: string;
}

export function imageHeadersKey(headers: Record<string, string> = {}): string {
  const pairs = Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]);
  pairs.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(pairs);
}

export function imageRequestKey(
  source: string,
  url: string,
  proxy: ImageProxy,
  headersKey: string,
): string {
  return JSON.stringify([source, url, proxy.mode, proxy.url, headersKey]);
}

export function imageLane(url: string) {
  try {
    return isPawchiveUrl(new URL(url)) ? 'pawchive' : 'regular';
  } catch {
    return 'regular';
  }
}

export async function fetchImageBlob(
  url: string,
  proxy: ImageProxy,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxRetry = 1,
): Promise<Blob> {
  const response = await request({
    method: 'GET',
    url,
    headers,
    imageProxy: { enabled: proxy.mode !== 'direct', url: proxy.url },
    responseType: 'image',
    signal,
    maxRetry,
  });
  signal.throwIfAborted();
  if (response.status < 200 || response.status >= 300 || typeof response.body !== 'string' || !response.body) {
    throw new Error('读取图片失败');
  }
  const bytes = Uint8Array.from(atob(response.body), (char) => char.charCodeAt(0));
  return new Blob([bytes], { type: response.headers['content-type']?.[0] });
}
