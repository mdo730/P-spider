import { create } from 'zustand';
import {
  DEFAULT_ROOT_ID,
  resolveRootPath,
  useLibraryRootsStore,
} from './library-roots';

interface ImageLocation {
  localPath?: string;
  remoteUrl?: string;
}

function normalize(path: string) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

// Text only. Do not read files, fetch media or pass URL queries, headers or absolute paths.
export function imageReference({
  localPath,
  remoteUrl,
}: ImageLocation): string | undefined {
  if (localPath) {
    const file = normalize(localPath);
    const roots = [
      DEFAULT_ROOT_ID,
      ...useLibraryRootsStore.getState().roots.map((r) => r.id),
    ]
      .map((id) => ({ id, base: normalize(resolveRootPath(id)) }))
      .filter(
        ({ base }) =>
          base && file.toLowerCase().startsWith(base.toLowerCase() + '/'),
      )
      .sort((a, b) => b.base.length - a.base.length);
    const root = roots[0];
    const parts = file.split('/').filter(Boolean);
    const relative = root
      ? file.slice(root.base.length + 1)
      : parts.slice(-1)[0];
    if (!relative || /(^|\/)\.{1,2}(\/|$)|[:\r\n]/.test(relative)) return;
    return root
      ? '图片（库 ' + root.id + '）：' + relative
      : '图片（文件名）：' + relative;
  }
  if (remoteUrl) {
    try {
      const url = new URL(remoteUrl);
      if (!['https:', 'http:'].includes(url.protocol)) return;
      const relative = url.pathname.replace(/^\/+/, '');
      if (relative) return '图片（' + url.hostname + '）：' + relative;
    } catch {
      return;
    }
  }
}

export const useAgentImageStore = create<{ reference?: { text: string } }>(
  () => ({}),
);
