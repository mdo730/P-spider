import { useSettingsStore } from '../stores/settings';
import { listRootFolders, scanDirectory } from '../utils/library';
import {
  cacheThumbFromUrl,
  generateImageThumbUrl,
  generateVideoThumbUrl,
  peekCachedThumbUrl,
  prefetchCachedThumbs,
} from '../utils/thumbnail';
import {
  getHistoryByPaths,
  getMediaThumbUrl,
  normalizePath,
} from '../stores/download-history';

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('LIB');
  return _log;
}

export interface ThumbCacheProgress {
  phase: 'scanning' | 'generating';
  totalFiles: number;
  processedFiles: number;
  generated: number;
  skipped: number;
  failed: number;
}

export interface ThumbCacheResult {
  total: number;
  generated: number;
  skipped: number;
  failed: number;
  aborted: boolean;
}

/** 并发受限的任务池：signal 中止后不再领取新任务 */
async function runPool<T>(
  items: T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      if (signal.aborted) return;
      const index = cursor;
      cursor += 1;
      await worker(items[index]);
    }
  };
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    () => run(),
  );
  await Promise.all(workers);
}

/**
 * 一键为保存目录下所有图片生成缩略图缓存（已存在的跳过），
 * 生成后本地库浏览不再有初次解码卡顿。后台运行、可中断。
 */
export async function runThumbCache(
  onProgress: (progress: ThumbCacheProgress) => void,
  signal: AbortSignal,
): Promise<ThumbCacheResult> {
  const settings = useSettingsStore.getState();
  const saveDirBase = settings.download.saveDirBase;
  if (!saveDirBase) throw new Error('未设置保存目录');

  const progress: ThumbCacheProgress = {
    phase: 'scanning',
    totalFiles: 0,
    processedFiles: 0,
    generated: 0,
    skipped: 0,
    failed: 0,
  };
  onProgress({ ...progress });

  // 阶段一：扫描所有图片文件
  const rootFolders = await listRootFolders(saveDirBase);
  const images: string[] = [];
  for (const folder of rootFolders) {
    if (signal.aborted) break;
    try {
      const content = await scanDirectory(folder.path);
      for (const file of content.files) {
        if (file.kind === 'image') images.push(file.path);
      }
    } catch (err) {
      log().warn('扫描失败', folder.path, err);
    }
    onProgress({ ...progress });
  }

  if (signal.aborted) {
    return {
      total: images.length,
      generated: 0,
      skipped: 0,
      failed: 0,
      aborted: true,
    };
  }

  // 阶段二：并发生成（先一次批量查缓存命中，避免逐张 exists IPC）
  progress.phase = 'generating';
  progress.totalFiles = images.length;
  progress.processedFiles = 0;
  onProgress({ ...progress });
  await prefetchCachedThumbs(images);

  let generated = 0;
  let skipped = 0;
  let failed = 0;
  let processed = 0;
  const report = (force = false) => {
    if (!force && processed % 5 !== 0) return;
    progress.processedFiles = processed;
    progress.generated = generated;
    progress.skipped = skipped;
    progress.failed = failed;
    onProgress({ ...progress });
  };

  await runPool(images, 6, signal, async (path) => {
    if (peekCachedThumbUrl(path)) {
      skipped += 1;
    } else if (await generateImageThumbUrl(path)) {
      generated += 1;
    } else {
      failed += 1;
    }
    processed += 1;
    report();
  });
  report(true);

  return {
    total: images.length,
    generated,
    skipped,
    failed,
    aborted: signal.aborted,
  };
}

/**
 * 一键为本地库的**视频/动图**填充封面缓存：优先 ffmpeg 取首帧，失败回退下载历史里的在线封面。
 * 不现场解码视频（那个又慢又费资源），并发受限。
 */
export async function runVideoCoverCache(
  onProgress: (progress: ThumbCacheProgress) => void,
  signal: AbortSignal,
): Promise<ThumbCacheResult> {
  const settings = useSettingsStore.getState();
  const saveDirBase = settings.download.saveDirBase;
  if (!saveDirBase) throw new Error('未设置保存目录');

  const progress: ThumbCacheProgress = {
    phase: 'scanning',
    totalFiles: 0,
    processedFiles: 0,
    generated: 0,
    skipped: 0,
    failed: 0,
  };
  onProgress({ ...progress });

  // 阶段一：扫描所有视频
  const videos: string[] = [];
  const rootFolders = await listRootFolders(saveDirBase);
  for (const folder of rootFolders) {
    if (signal.aborted) break;
    try {
      const content = await scanDirectory(folder.path);
      for (const file of content.files) {
        if (file.kind === 'video') videos.push(file.path);
      }
    } catch (err) {
      log().warn('扫描失败', folder.path, err);
    }
    onProgress({ ...progress });
  }

  if (signal.aborted) {
    return {
      total: videos.length,
      generated: 0,
      skipped: 0,
      failed: 0,
      aborted: true,
    };
  }

  // 阶段二：并发填充（已缓存的跳过）
  progress.phase = 'generating';
  progress.totalFiles = videos.length;
  progress.processedFiles = 0;
  onProgress({ ...progress });
  await prefetchCachedThumbs(videos);

  let generated = 0;
  let skipped = 0;
  let failed = 0;
  let processed = 0;
  const report = (force = false) => {
    if (!force && processed % 5 !== 0) return;
    progress.processedFiles = processed;
    progress.generated = generated;
    progress.skipped = skipped;
    progress.failed = failed;
    onProgress({ ...progress });
  };

  // 视频取帧实际并发由 thumbnail.ts 的 videoLimiter 再限到 2；
  // 这里 3 允许「一个在等网络/ffmpeg 时另一路继续」且不至于起太多进程。
  await runPool(videos, 3, signal, async (p) => {
    if (peekCachedThumbUrl(p)) {
      skipped += 1;
    } else if (await generateVideoThumbUrl(p)) {
      // 优先 ffmpeg 取真实首帧（约 0.15s/个）
      generated += 1;
    } else {
      // 没 ffmpeg / 取帧失败 → 回退在线封面
      const rec = (await getHistoryByPaths([p])).get(normalizePath(p));
      const url = rec ? getMediaThumbUrl(rec) : undefined;
      if (await cacheThumbFromUrl(p, url)) generated += 1;
      else failed += 1;
    }
    processed += 1;
    report();
  });
  report(true);

  return {
    total: videos.length,
    generated,
    skipped,
    failed,
    aborted: signal.aborted,
  };
}
