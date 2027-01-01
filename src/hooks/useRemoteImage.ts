import { useCallback } from 'react';
import {
  fetchImageBlob,
  imageHeadersKey,
  imageLane,
  imageRequestKey,
} from '../services/image-request';
import { useAppStateStore } from '../stores/app-state';
import { useSettingsStore } from '../stores/settings';
import { useImageBlob } from './useImageBlob';

interface RemoteImageOptions {
  bypassProxy?: boolean;
  headers?: Record<string, string>;
  /** Keep the lease only while this view needs it. */
  enabled?: boolean;
  fallbackToUrl?: boolean;
}

export function useRemoteImage(
  url?: string,
  { bypassProxy, headers, enabled = true, fallbackToUrl = true }: RemoteImageOptions = {},
) {
  const mode = useSettingsStore((s) => !s.proxy.enable || bypassProxy
    ? 'direct'
    : s.proxy.useSystem ? 'system' : 'custom');
  const custom = useSettingsStore((s) => mode === 'custom' ? s.proxy.url : '');
  const system = useAppStateStore((s) => mode === 'system' ? s.systemProxyUrl : '');
  const proxyUrl = custom || system;
  const headersKey = imageHeadersKey(headers);
  const key = url && enabled ? imageRequestKey('remote', url, { mode, url: proxyUrl }, headersKey) : undefined;
  const load = useCallback((signal: AbortSignal) =>
    fetchImageBlob(url!, { mode, url: proxyUrl }, Object.fromEntries(JSON.parse(headersKey)), signal),
  [url, mode, proxyUrl, headersKey]);
  const entry = useImageBlob(key, load, url ? imageLane(url) : 'regular');
  return {
    src: entry?.url ?? (entry && fallbackToUrl ? url : undefined),
    failed: !!entry && !entry.url,
  };
}

export function useRemoteImageSrc(url?: string, options?: RemoteImageOptions): string | undefined {
  return useRemoteImage(url, options).src;
}
