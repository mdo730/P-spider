import { getVersion } from '@tauri-apps/api/app';

export const PAWCHIVE_REFERER = 'https://pawchive.pw/';

const pawchiveHosts = /^(?:file[.]|img[.]|n[0-9]+[.])?pawchive[.]pw$/i;

export function isPawchiveUrl(url: URL): boolean {
  return url.protocol === 'https:' && !url.port && !url.username &&
    !url.password && pawchiveHosts.test(url.hostname);
}

let version: Promise<string> | undefined;
export async function pawchiveUserAgent(): Promise<string> {
  version ??= getVersion().catch(() => '');
  const current = await version;
  return 'P-Spider' + (current ? '/' + current : '') + ' (+https://github.com/mdo730/P-spider)';
}
