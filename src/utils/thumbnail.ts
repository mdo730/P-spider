import { fs, invoke, path } from '@tauri-apps/api';
import { request } from '../ipc/network';
import { toAssetUrl } from './asset';
import { LibraryFolderStats, fetchFolderStats } from './library';

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('LIB');
  return _log;
}

/** 缩略图边长（px）。正方形居中裁剪，匹配卡片 object-cover 展示；改此值会随缓存 key 失效重生成 */
const MAX_THUMB_SIZE = 200;
/** 图片同时解码/生成数量（Rust spawn_blocking 内并行；避免大图批量解码卡顿） */
const MAX_IMAGE_CONCURRENCY = 4;
/** 视频取帧每次起一个 ffmpeg 进程，并发更低以免吃满 CPU/IO */
const MAX_VIDEO_CONCURRENCY = 2;
/** 批量检查缓存命中时单次 IPC 的最大条目数 */
const PREFETCH_CHUNK = 800;
const MAX_MEMORY_THUMB_ENTRIES = 4096;

/** path → 已生成的缩略图 asset URL（会话级） */
const memoryCache = new Map<string, string>();
/** path → 进行中的生成 Promise（去重并发生成） */
const pending = new Map<string, Promise<string | null>>();
/** 已确认磁盘无缓存的路径（避免重复 IPC 查询；生成成功 / 清理缓存时移除） */
const knownMissing = new Set<string>();

function rememberThumb(filePath: string, url: string): void {
  knownMissing.delete(filePath);
  memoryCache.delete(filePath);
  memoryCache.set(filePath, url);
  const oldest = memoryCache.keys().next().value;
  if (memoryCache.size > MAX_MEMORY_THUMB_ENTRIES && oldest !== undefined)
    memoryCache.delete(oldest);
}

function rememberMissing(filePath: string): void {
  if (memoryCache.has(filePath)) return;
  knownMissing.delete(filePath);
  knownMissing.add(filePath);
  const oldest = knownMissing.values().next().value;
  if (knownMissing.size > MAX_MEMORY_THUMB_ENTRIES && oldest !== undefined)
    knownMissing.delete(oldest);
}

/** 简单的并发限流池：释放时把槽位直接交给下一个等待者 */
function createLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => queue.push(resolve));
  };
  const release = (): void => {
    const next = queue.shift();
    if (next) next();
    else active -= 1;
  };
  return { acquire, release };
}

const imageLimiter = createLimiter(MAX_IMAGE_CONCURRENCY);
const videoLimiter = createLimiter(MAX_VIDEO_CONCURRENCY);

// ---- 缓存目录 / 路径：整个会话只解析一次，之后纯 JS 字符串拼接 ----

let cacheDirPromise: Promise<string> | null = null;
let cacheDirValue: string | null = null;

async function getCacheDir(): Promise<string> {
  if (cacheDirValue) return cacheDirValue;
  if (!cacheDirPromise) {
    cacheDirPromise = (async () => {
      const dir = await path.join(await path.appDataDir(), 'thumb-cache');
      cacheDirValue = dir;
      return dir;
    })();
    cacheDirPromise.catch(() => {
      cacheDirPromise = null;
    });
  }
  return cacheDirPromise;
}

function sepOf(dir: string): string {
  return dir.includes('\\') ? '\\' : '/';
}

function joinPath(dir: string, rel: string): string {
  const sep = sepOf(dir);
  const base = dir.endsWith('\\') || dir.endsWith('/') ? dir.slice(0, -1) : dir;
  return `${base}${sep}${rel}`;
}

function hashKey(p: string): string {
  // 把缩略图尺寸并入 key，改尺寸后旧缓存自动失效、重新生成
  return `${MAX_THUMB_SIZE}:${p}`;
}

/** 新版 64 位 FNV-1a（16 位十六进制），降低碰撞概率 */
function hashPath(p: string): string {
  const key = hashKey(p);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= BigInt(key.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** 旧版 32 位 DJB2，仅用于兼容读取历史平铺缓存 `thumb-cache/<hash>.jpg` */
function legacyHashPath(p: string): string {
  const key = hashKey(p);
  let h = 5381;
  for (let i = 0; i < key.length; i += 1) {
    h = ((h << 5) + h + key.charCodeAt(i)) | 0;
  }
  return `${(h >>> 0).toString(16)}${key.length.toString(16)}`;
}

/** 新缓存相对路径：按 hash 前 2 位分桶 `ab/abcdef...jpg` */
function bucketRel(p: string): string {
  const h = hashPath(p);
  return `${h.slice(0, 2)}/${h}.jpg`;
}

/** 旧缓存相对路径（平铺） */
function legacyRel(p: string): string {
  return `${legacyHashPath(p)}.jpg`;
}

async function thumbFilePath(filePath: string): Promise<string> {
  const dir = await getCacheDir();
  const rel = bucketRel(filePath).replace('/', sepOf(dir));
  return joinPath(dir, rel);
}

async function legacyThumbFilePath(filePath: string): Promise<string> {
  const dir = await getCacheDir();
  return joinPath(dir, legacyRel(filePath));
}

/** 建目录（每个目录整个会话只确保一次） */
const ensuredDirs = new Map<string, Promise<void>>();

function ensureDir(dir: string): Promise<void> {
  const existing = ensuredDirs.get(dir);
  if (existing) return existing;
  const p = fs.createDir(dir, { recursive: true }).catch((err) => {
    ensuredDirs.delete(dir);
    throw err;
  });
  ensuredDirs.set(dir, p);
  return p;
}

/** 是否在 Tauri 桌面环境（v1 注入 __TAURI__，v2 注入 __TAURI_INTERNALS__） */
function isTauriEnv(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI__' in window || '__TAURI_INTERNALS__' in window)
  );
}

/** 批量查询磁盘缓存（一次 IPC 覆盖整页缩略图，替代逐张 fs.exists） */
async function checkCachedBatch(paths: string[]): Promise<void> {
  const targets = paths.filter(
    (p) => p && !memoryCache.has(p) && !knownMissing.has(p),
  );
  if (targets.length === 0 || !isTauriEnv()) return;
  const dir = await getCacheDir();
  for (let i = 0; i < targets.length; i += PREFETCH_CHUNK) {
    const chunk = targets.slice(i, i + PREFETCH_CHUNK);
    try {
      const entries = chunk.map((p) => [bucketRel(p), legacyRel(p)]);
      const hits = await invoke<(string | null)[]>('check_cached_thumbs', {
        dir,
        entries,
      });
      chunk.forEach((p, idx) => {
        const hit = hits?.[idx];
        if (hit) rememberThumb(p, toAssetUrl(hit));
        else rememberMissing(p);
      });
    } catch (err) {
      log().warn('check_cached_thumbs failed', err);
      break;
    }
  }
}

/** 批量预查缩略图缓存命中（翻页 / 进文件夹时调用一次，命中结果直接进内存缓存） */
export async function prefetchCachedThumbs(paths: string[]): Promise<void> {
  await checkCachedBatch(paths);
}

/** 同步读取已命中的缩略图 URL（未命中/未检查返回 null） */
export function peekCachedThumbUrl(filePath: string): string | null {
  const cached = memoryCache.get(filePath);
  if (!cached) return null;
  rememberThumb(filePath, cached);
  return cached;
}

/** 读取已缓存的缩略图 URL（不存在返回 null，不触发生成） */
export async function getCachedThumbUrl(
  filePath: string,
): Promise<string | null> {
  const cached = peekCachedThumbUrl(filePath);
  if (cached) return cached;
  if (knownMissing.has(filePath)) return null;
  try {
    await checkCachedBatch([filePath]);
    const hit = memoryCache.get(filePath);
    if (hit) return hit;
    // 批量命令异常时退回旧式逐张检查（仅在异常路径发生）
    if (!knownMissing.has(filePath) && isTauriEnv()) {
      for (const p of [
        await thumbFilePath(filePath),
        await legacyThumbFilePath(filePath),
      ]) {
        if (await fs.exists(p)) {
          const url = toAssetUrl(p);
          rememberThumb(filePath, url);
          return url;
        }
      }
      rememberMissing(filePath);
    }
  } catch (err) {
    log().warn('getCachedThumbUrl failed', filePath, err);
  }
  return null;
}

/** 浏览器回退（无 Tauri 时）：canvas 生成 200×200 居中裁剪缩略图 */
async function generateViaCanvas(filePath: string, out: string): Promise<void> {
  const bytes = await fs.readBinaryFile(filePath);
  const bitmap = await createImageBitmap(new Blob([bytes]));
  const size = Math.min(MAX_THUMB_SIZE, Math.min(bitmap.width, bitmap.height));
  const scale = Math.max(size / bitmap.width, size / bitmap.height);
  const sw = size / scale;
  const sh = size / scale;
  const sx = (bitmap.width - sw) / 2;
  const sy = (bitmap.height - sh) / 2;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 canvas 上下文');
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, size, size);
  bitmap.close?.();
  const outBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('toBlob 失败'))),
      'image/jpeg',
      0.82,
    );
  });
  await fs.writeBinaryFile(out, new Uint8Array(await outBlob.arrayBuffer()));
}

/** 生成并缓存图片缩略图，返回 asset URL；失败返回 null */
export async function generateImageThumbUrl(
  filePath: string,
): Promise<string | null> {
  const cached = await getCachedThumbUrl(filePath);
  if (cached) return cached;

  const existing = pending.get(filePath);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    await imageLimiter.acquire();
    try {
      const out = await thumbFilePath(filePath);
      if (isTauriEnv()) {
        // 优先在 Rust 端生成（不占用 WebView 主线程/内存；超大图会直接被拒）
        // 分桶子目录由 Rust 端 create_dir_all 自动建好
        await invoke('generate_thumbnail', {
          src: filePath,
          dst: out,
          size: MAX_THUMB_SIZE,
        });
      } else {
        await ensureDir(await getCacheDir());
        await generateViaCanvas(filePath, out);
      }
      const url = toAssetUrl(out);
      rememberThumb(filePath, url);
      return url;
    } catch (err) {
      // 失败（格式不支持/过大/损坏）→ 返回 null，调用方回退显示原图
      log().warn('generateImageThumbUrl failed', filePath, err);
      return null;
    } finally {
      imageLimiter.release();
    }
  })();

  pending.set(filePath, task);
  try {
    return await task;
  } finally {
    pending.delete(filePath);
  }
}

/**
 * 生成并缓存**视频首帧**缩略图：走 Rust 侧 **ffmpeg**（约 0.15s/个），
 * 复用缩略图缓存；失败返回 null（调用方占位/在线封面兜底）。
 * 说明：不在 WebView 里解码视频——那套又慢又占资源，已弃用。
 */
export async function generateVideoThumbUrl(
  filePath: string,
): Promise<string | null> {
  const cached = await getCachedThumbUrl(filePath);
  if (cached) return cached;

  const existing = pending.get(filePath);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    await videoLimiter.acquire();
    try {
      const out = await thumbFilePath(filePath);
      await invoke('video_thumbnail', {
        src: filePath,
        dst: out,
        size: MAX_THUMB_SIZE,
      });
      const url = toAssetUrl(out);
      rememberThumb(filePath, url);
      return url;
    } catch (err) {
      log().warn('generateVideoThumbUrl failed', filePath, err);
      return null;
    } finally {
      videoLimiter.release();
    }
  })();

  pending.set(filePath, task);
  try {
    return await task;
  } finally {
    pending.delete(filePath);
  }
}

/** 检查字节流是否像一张真实图片（防止把限流 HTML/文本当 jpg 写进缓存） */
function looksLikeImageBytes(bytes: number[]): boolean {
  if (!bytes || bytes.length < 32) return false;
  const b = bytes;
  // JPEG
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    for (let i = b.length - 2; i >= Math.max(0, b.length - 64); i -= 1) {
      if (b[i] === 0xff && b[i + 1] === 0xd9) return true;
    }
    return false;
  }
  // PNG
  if (
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return true;
  }
  // GIF87a / GIF89a
  if (
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x38 &&
    (b[4] === 0x37 || b[4] === 0x39) &&
    b[5] === 0x61
  ) {
    return b[b.length - 1] === 0x3b;
  }
  // WebP
  if (
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return true;
  }
  // BMP
  if (b[0] === 0x42 && b[1] === 0x4d) return true;
  // AVIF / HEIC（ftyp box）
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    return ['avif', 'avis', 'heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(
      brand,
    );
  }
  return false;
}

/**
 * 用**在线封面**直接填充某本地文件的缩略图缓存（视频/动图用）。
 * 免去本地解码视频取帧（很慢），浏览时直接命中缓存秒开。已有缓存则跳过。
 * 只写入真实图片字节：远程返回限流页/错误文本时拒绝缓存，避免以后一直显示「无图」。
 */
export async function cacheThumbFromUrl(
  filePath: string,
  url?: string,
): Promise<boolean> {
  if (!filePath || !url || !/^https?:/i.test(url)) return false;
  if (await getCachedThumbUrl(filePath)) return true;
  try {
    const res = await request({
      method: 'GET',
      url,
      responseType: 'binary',
      maxRetry: 2,
      headers: { Referer: 'https://x.com/' },
    });
    const bytes = res.body as number[];
    if (!bytes?.length || !looksLikeImageBytes(bytes)) {
      log().warn('cacheThumbFromUrl skipped: response is not an image', url);
      return false;
    }
    const dir = await getCacheDir();
    const rel = bucketRel(filePath).replace('/', sepOf(dir));
    const out = joinPath(dir, rel);
    await ensureDir(out.slice(0, out.lastIndexOf(sepOf(dir))));
    await fs.writeBinaryFile(out, new Uint8Array(bytes));
    rememberThumb(filePath, toAssetUrl(out));
    return true;
  } catch (err) {
    log().warn('cacheThumbFromUrl failed', url, err);
    return false;
  }
}

/** 删除单个文件的缩略图缓存（如文件被删除后调用；新旧两种路径都尝试） */
export async function deleteCachedThumb(filePath: string): Promise<void> {
  memoryCache.delete(filePath);
  knownMissing.delete(filePath);
  try {
    const paths = [
      await thumbFilePath(filePath),
      await legacyThumbFilePath(filePath),
    ];
    for (const p of paths) {
      try {
        if (await fs.exists(p)) await fs.removeFile(p);
      } catch {
        // 忽略单个路径删除失败
      }
    }
  } catch (err) {
    log().warn('deleteCachedThumb failed', filePath, err);
  }
}

/** 清空全部缩略图缓存（内存 + 磁盘） */
export async function clearThumbCache(): Promise<void> {
  memoryCache.clear();
  knownMissing.clear();
  ensuredDirs.clear();
  const dir = await getCacheDir();
  if (await fs.exists(dir)) {
    await fs.removeDir(dir, { recursive: true });
  }
}

/** 统计缩略图缓存占用（文件数 + 字节数；Rust dir_size 已递归兼容分桶子目录） */
export async function getThumbCacheStats(): Promise<LibraryFolderStats> {
  try {
    const dir = await getCacheDir();
    if (!(await fs.exists(dir))) return { fileCount: 0, totalBytes: 0 };
    return await fetchFolderStats(dir);
  } catch (err) {
    log().warn('getThumbCacheStats failed', err);
    return { fileCount: 0, totalBytes: 0 };
  }
}
