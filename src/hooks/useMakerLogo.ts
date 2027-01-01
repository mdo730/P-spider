import { fs, path } from '@tauri-apps/api';
import { useCallback } from 'react';
import { fetchImageBlob } from '../services/image-request';
import { makerLogoSource } from '../services/maker-logo';
import { useImageBlob } from './useImageBlob';

const LOGO_SIZE = 64;

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('LOGO');
  return _log;
}

async function logosDir(): Promise<string> {
  return await path.join(await path.appDataDir(), 'maker-logos');
}

/** 无 hpoi id 时用名称哈希做缓存文件名（ASCII 安全、稳定） */
function hashName(name: string): string {
  let h = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

/** 居中裁剪为正方形再缩到 size×size，输出 webp（省体积） */
async function toSquareWebp(source: Blob, size: number, signal: AbortSignal): Promise<Blob> {
  const bitmap = await createImageBitmap(source);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  try {
    signal.throwIfAborted();
    const side = Math.min(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas ctx');
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2,
      side, side, 0, 0, size, size);
  } finally {
    bitmap.close();
  }
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/webp', 0.9),
  );
  if (!blob) throw new Error('toBlob failed');
  return blob;
}

/**
 * 厂商图标：hpoi 封面 → 居中裁剪 64×64 webp。
 * 首次经后端拉取（直连 + Referer 防防盗链），写入 %APPDATA%\p-spider\maker-logos\<id>.webp，
 * 之后直接读本地缓存。返回 blob URL；无来源/失败返回 undefined（由调用方占位）。
 */
export function useMakerLogo(name?: string, enabled = true): string | undefined {
  const source = name ? makerLogoSource(name) : undefined;
  const url = source?.url;
  const id = source?.id;
  const key = enabled && url ? JSON.stringify(['maker', id ?? name, url]) : undefined;
  const load = useCallback(async (signal: AbortSignal) => {
    const fileName = id ? String(id) : `n${hashName(name!)}`;
    const directory = await logosDir();
    const file = await path.join(directory, `${fileName}.webp`);
    signal.throwIfAborted();
    try {
      if (await fs.exists(file)) {
        const bytes = await fs.readBinaryFile(file);
        signal.throwIfAborted();
        if (bytes.length) return new Blob([bytes], { type: 'image/webp' });
      }
    } catch {
      signal.throwIfAborted();
    }
    try {
      const source = await fetchImageBlob(url!, { mode: 'direct', url: '' },
        { Referer: 'https://www.hpoi.net/' }, signal, 2);
      const blob = await toSquareWebp(source, LOGO_SIZE, signal);
      signal.throwIfAborted();
      await fs.createDir(directory, { recursive: true });
      signal.throwIfAborted();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal.throwIfAborted();
      await fs.writeBinaryFile(file, bytes);
      return blob;
    } catch (err) {
      if (!signal.aborted) log().warn('maker logo fetch failed', err);
      throw err;
    }
  }, [id, name, url]);

  return useImageBlob(key, load)?.url;
}
