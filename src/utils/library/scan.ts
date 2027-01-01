import { fs, invoke } from '@tauri-apps/api';
import type { FileEntry } from '@tauri-apps/api/fs';
import { PlatformSource } from '../../platforms';
import { fetchMtimes } from './ipc';

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('LIB');
  return _log;
}

/** 媒体类型（本地库仅区分图片/视频，gif 归为图片） */
export type LibraryMediaKind = 'image' | 'video';

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'avif',
  'heic',
  'jfif',
]);

const VIDEO_EXTENSIONS = new Set([
  'mp4',
  'mov',
  'webm',
  'mkv',
  'avi',
  'm4v',
  'wmv',
  'flv',
  'ts',
  'mpeg',
  'mpg',
]);

/** 压缩包扩展名（本地库展示 + 右键调用本机压缩软件解压） */
const ARCHIVE_EXTENSIONS = new Set([
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'tbz',
  'tbz2',
  'xz',
  'txz',
  'zst',
  'lz',
  'lzma',
  'cab',
  'arj',
  'lzh',
  'ace',
  'iso',
]);

/** 明确是「文件」而非文件夹的扩展名：saveDirBase 下偶有散落文件，避免被当文件夹扫描 */
const NON_FOLDER_EXTENSIONS = new Set([
  'json',
  'jsonl',
  'txt',
  'log',
  'md',
  'ini',
  'cfg',
  'conf',
  'db',
  'sqlite',
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'bak',
  'tmp',
  'temp',
  'part',
  'aria2',
  'exe',
  'msi',
  'dll',
  'lnk',
  'url',
  'html',
  'htm',
  'xml',
  'csv',
]);

/** 同步取路径末段（Tauri 的 path.basename 是异步的，扫描时不便使用） */
export function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function getExtension(name: string): string {
  const base = baseName(name);
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function getMediaKind(name: string): LibraryMediaKind | null {
  const ext = getExtension(name);
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  return null;
}

export function isMediaFile(name: string): boolean {
  return getMediaKind(name) !== null;
}

/** 本地库展示的文件类型：图片 / 视频 / 压缩包 */
export type LibraryFileKind = LibraryMediaKind | 'archive';

/** 判断本地库可展示的文件类型（媒体或压缩包） */
export function getLibraryKind(name: string): LibraryFileKind | null {
  const media = getMediaKind(name);
  if (media) return media;
  if (ARCHIVE_EXTENSIONS.has(getExtension(name))) return 'archive';
  return null;
}

export function isLibraryFile(name: string): boolean {
  return getLibraryKind(name) !== null;
}

export interface LibraryFile {
  name: string;
  path: string;
  kind: LibraryFileKind;
  ext: string;
  /** 文件修改时间（毫秒），用于按日期排序 */
  mtime?: number;
}

export interface LibraryFolderSummary {
  mediaCount: number;
  coverPath?: string;
  coverKind?: LibraryMediaKind;
  /** 平台（结构启发式推断：含子文件夹≈Pawchive，直接含媒体≈X） */
  platform?: PlatformSource;
}

export interface LibraryRootFolder extends LibraryFolderSummary {
  name: string;
  path: string;
  /** 目录修改时间（毫秒），近似「最近下载时间」 */
  mtime?: number;
  /** 空库/引导时展示的示例文件夹（不是真实目录，不会读写磁盘） */
  sample?: boolean;
  sampleCategoryIds?: string[];
  sampleTagNames?: string[];
  sampleRecognized?: boolean;
}

export interface LibrarySubFolder extends LibraryFolderSummary {
  name: string;
  path: string;
  mtime?: number;
}

export interface DirectoryContent {
  /** 递归收集的全部媒体文件（平铺模式用） */
  files: LibraryFile[];
  /** 仅「根目录直接放置」的媒体（混合文件夹：X 文件在根、Pawchive 在子文件夹时，避免根媒体被隐藏） */
  rootFiles: LibraryFile[];
  /** 直接子文件夹（按文件夹模式用，带封面与媒体数） */
  folders: LibrarySubFolder[];
}

/** 收集树中所有叶子节点（文件）；带 children 数组的视为目录 */
function flattenLeaves(entries: FileEntry[]): FileEntry[] {
  const out: FileEntry[] = [];
  for (const entry of entries) {
    if (Array.isArray(entry.children)) {
      out.push(...flattenLeaves(entry.children));
    } else {
      out.push(entry);
    }
  }
  return out;
}

function entryName(entry: FileEntry): string {
  return entry.name || baseName(entry.path);
}

function pickCover(mediaEntries: FileEntry[]): FileEntry | undefined {
  return (
    mediaEntries.find((e) => getMediaKind(entryName(e)) === 'image') ||
    mediaEntries[0]
  );
}

function toLibraryFile(entry: FileEntry): LibraryFile {
  const name = entryName(entry);
  return {
    name,
    path: entry.path,
    kind: getLibraryKind(name) || 'image',
    ext: getExtension(name),
  };
}

/** 并发受限的 map（避免一次性 readDir 打开过多目录） */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = new Array(workerCount).fill(0).map(async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

const folderSummaryCache = new Map<string, LibraryFolderSummary | null>();

export function clearFolderSummaryCache(): void {
  folderSummaryCache.clear();
}

/** 是否在 Tauri 桌面环境（v1 注入 __TAURI__，v2 注入 __TAURI_INTERNALS__） */
function isTauriEnv(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('__TAURI__' in window || '__TAURI_INTERNALS__' in window)
  );
}

/**
 * 从「本地库」排除的外部根目录：fig-memo / moeyo 都有独立选项卡 + 独立标签树/收藏，
 * 只是物理上保存在 saveDirBase 下，不应混入本地库（文件夹网格 / 一键缩略图 / 联网溯源）。
 * 排除点收敛在 `listRootFolders`，上述入口都会调用它。
 */
const EXCLUDED_ROOT_FOLDERS = new Set(['fig-memo', 'moeyo', 'p-spider-wd14']);

/** 列出 saveDirBase 下的一级文件夹（非递归；非媒体文件与 fig-memo 在此被过滤） */
export async function listRootFolders(
  rootDir: string,
): Promise<{ name: string; path: string }[]> {
  const entries = await fs.readDir(rootDir, { recursive: false });
  return entries
    .map((entry) => ({ name: entryName(entry), path: entry.path }))
    .filter(
      (folder) =>
        !isMediaFile(folder.name) &&
        !NON_FOLDER_EXTENSIONS.has(getExtension(folder.name)) &&
        !EXCLUDED_ROOT_FOLDERS.has(folder.name.toLowerCase()),
    );
}

/** 汇总某个文件夹（递归统计媒体数 + 取封面），失败（非目录/无权限）返回 null */
export async function summarizeFolder(
  dir: string,
  refresh = false,
): Promise<LibraryFolderSummary | null> {
  if (!refresh && folderSummaryCache.has(dir)) {
    return folderSummaryCache.get(dir) as LibraryFolderSummary | null;
  }
  try {
    const entries = await fs.readDir(dir, { recursive: true });
    const media = flattenLeaves(entries).filter((e) =>
      isMediaFile(entryName(e)),
    );
    const cover = pickCover(media);
    // 结构启发式：一级文件夹内含子文件夹（帖子标题）≈ Pawchive；直接含媒体 ≈ X
    const hasSubFolders = entries.some((entry) =>
      Array.isArray(entry.children),
    );
    const summary: LibraryFolderSummary = {
      mediaCount: media.length,
      coverPath: cover?.path,
      coverKind: cover ? getMediaKind(entryName(cover)) || 'image' : undefined,
      platform: hasSubFolders ? 'pawchive' : 'twitter',
    };
    folderSummaryCache.set(dir, summary);
    return summary;
  } catch (err) {
    log().warn('summarizeFolder failed', dir, err);
    folderSummaryCache.set(dir, null);
    return null;
  }
}

/** 扫描一级文件夹并汇总（封面/媒体数），失败的条目被丢弃 */
export async function summarizeFolders(
  folders: { name: string; path: string }[],
  refresh = false,
  onEach?: (folder: LibraryRootFolder) => void,
): Promise<LibraryRootFolder[]> {
  const summaries = await mapLimit(folders, 4, async (folder) =>
    summarizeFolder(folder.path, refresh),
  );
  const result: LibraryRootFolder[] = [];
  folders.forEach((folder, index) => {
    const summary = summaries[index];
    if (!summary) return;
    const merged = { ...folder, ...summary };
    result.push(merged);
    onEach?.(merged);
  });
  return result;
}

/** 旧版扫描：前端 fs.readDir 递归（浏览器预览 / Rust 命令不可用时兜底） */
async function scanDirectoryLegacy(dir: string): Promise<DirectoryContent> {
  const entries = await fs.readDir(dir, { recursive: true });
  const directDirs = entries.filter((entry) => Array.isArray(entry.children));

  const files = flattenLeaves(entries)
    .filter((entry) => isLibraryFile(entryName(entry)))
    .map(toLibraryFile)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  // 根目录直接放置的媒体（非子文件夹内）
  const rootFiles = entries
    .filter(
      (entry) =>
        !Array.isArray(entry.children) && isLibraryFile(entryName(entry)),
    )
    .map(toLibraryFile)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  const folders = directDirs
    .map((entry): LibrarySubFolder => {
      const media = flattenLeaves(entry.children as FileEntry[]).filter((e) =>
        isMediaFile(entryName(e)),
      );
      const cover = pickCover(media);
      return {
        name: entryName(entry),
        path: entry.path,
        mediaCount: media.length,
        coverPath: cover?.path,
        coverKind: cover
          ? getMediaKind(entryName(cover)) || 'image'
          : undefined,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  return { files, rootFiles, folders };
}

/**
 * 扫描目录：递归库文件（含 mtime）+ 根目录散落文件 + 直接子文件夹汇总。
 * 桌面端优先走 Rust `scan_library_dir`（不把整棵目录树的 FileEntry 序列化进 JS，且一次带回 mtime）。
 */
export async function scanDirectory(dir: string): Promise<DirectoryContent> {
  if (isTauriEnv()) {
    try {
      const rust = await invoke<DirectoryContent>('scan_library_dir', { dir });
      if (rust && Array.isArray(rust.files)) {
        return {
          files: rust.files || [],
          rootFiles: rust.rootFiles || [],
          folders: rust.folders || [],
        };
      }
    } catch (err) {
      log().warn('scan_library_dir failed, fallback to fs.readDir', err);
    }
  }
  const legacy = await scanDirectoryLegacy(dir);
  if (!isTauriEnv()) return legacy;
  const paths = [
    ...legacy.folders.map((f) => f.path),
    ...legacy.files.map((f) => f.path),
    ...legacy.rootFiles.map((f) => f.path),
  ];
  const mtimes = await fetchMtimes(paths);
  const folderCount = legacy.folders.length;
  return {
    folders: legacy.folders.map((folder, index) => ({
      ...folder,
      mtime: mtimes[index] ?? undefined,
    })),
    files: legacy.files.map((file, index) => ({
      ...file,
      mtime: mtimes[folderCount + index] ?? undefined,
    })),
    rootFiles: legacy.rootFiles.map((file, index) => ({
      ...file,
      mtime: mtimes[folderCount + legacy.files.length + index] ?? undefined,
    })),
  };
}

export interface RootSummaryProgress {
  done: number;
  total: number;
  /** 最近完成/正在扫描的文件夹名 */
  current?: string;
}

export interface RootSummaryHandlers {
  /** 列出根目录一级文件夹后立即回调（可先渲染/清理旧缓存） */
  onListed?: (listed: LibraryRootFolder[]) => void;
  /** 一批目录汇总完成后合并更新卡片。 */
  onFolders?: (folders: LibraryRootFolder[]) => void;
  onProgress?: (progress: RootSummaryProgress) => void;
}

const ROOT_SUMMARY_CACHE_PREFIX = 'p-spider.libraryRootSummary.v1:';

/** 读取上次会话持久化的根目录摘要（同步，进入本地库可立即显示，无需等待扫描） */
export function readRootSummaryCache(
  rootPath: string,
): LibraryRootFolder[] | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(`${ROOT_SUMMARY_CACHE_PREFIX}${rootPath}`);
    if (!raw) return null;
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return null;
    return list.filter((item): item is LibraryRootFolder => {
      if (!item || typeof item !== 'object') return false;
      const rec = item as Partial<LibraryRootFolder>;
      return (
        typeof rec.path === 'string' &&
        typeof rec.name === 'string' &&
        typeof rec.mediaCount === 'number'
      );
    });
  } catch {
    return null;
  }
}

/** 持久化根目录摘要到 localStorage（下次启动秒开，随后台刷新更新） */
export function writeRootSummaryCache(
  rootPath: string,
  folders: LibraryRootFolder[],
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      `${ROOT_SUMMARY_CACHE_PREFIX}${rootPath}`,
      JSON.stringify(folders),
    );
  } catch (err) {
    log().warn('writeRootSummaryCache failed', err);
  }
}

/**
 * 渐进式汇总根目录下一级文件夹（媒体数/封面/mtime/平台启发式）。
 * 桌面端先列出文件夹，再并行校验小批目录。每批合并更新摘要与进度。
 * 浏览器预览/命令不可用：退回旧版 fs.readDir 全量汇总。
 */
export interface RootSummaryOptions {
  /** 上次会话持久化的摘要：目录 mtime 未变时跳过递归扫描（增量刷新） */
  cached?: LibraryRootFolder[] | null;
  /** 手动「刷新」：忽略缓存强制全量重扫 */
  forceFull?: boolean;
  /** 下载落盘等已知变更，按归一化后的一级目录名标识。 */
  dirtyFolders?: ReadonlySet<string>;
}

type LibraryFolderCheckResult =
  | { status: 'unchanged' | 'unavailable' }
  | { status: 'scanned'; folder: LibraryRootFolder };

const ROOT_CHECK_BATCH_SIZE = 16;
const ROOT_CHECK_CONCURRENCY = 2;

export async function summarizeLibraryRootProgressive(
  rootPath: string,
  handlers: RootSummaryHandlers = {},
  signal?: AbortSignal,
  options: RootSummaryOptions = {},
): Promise<LibraryRootFolder[]> {
  const listed = await listRootFolders(rootPath);
  if (signal?.aborted) return [];
  const base: LibraryRootFolder[] = listed.map((f) => ({
    ...f,
    mediaCount: 0,
  }));
  const total = base.length;
  handlers.onListed?.(base);
  handlers.onProgress?.({ done: 0, total });
  if (total === 0) return [];

  if (!isTauriEnv()) {
    const summaries = await summarizeFolders(base, true);
    if (!signal?.aborted) handlers.onFolders?.(summaries);
    return summaries;
  }

  const cachedByPath = new Map<string, LibraryRootFolder>();
  if (!options.forceFull && options.cached) {
    for (const folder of options.cached) cachedByPath.set(folder.path, folder);
  }
  const byPath = new Map<string, LibraryRootFolder>();
  const batches: LibraryRootFolder[][] = [];
  for (let i = 0; i < total; i += ROOT_CHECK_BATCH_SIZE)
    batches.push(base.slice(i, i + ROOT_CHECK_BATCH_SIZE));
  let done = 0;
  await mapLimit(batches, ROOT_CHECK_CONCURRENCY, async (batch) => {
    if (signal?.aborted) return;
    const folders = batch.map((folder) => {
      const cached = cachedByPath.get(folder.path);
      // 一级目录的 mtime 只能证明平铺目录未变化。帖子目录里的增删
      // 不一定会更新时间戳到一级目录，因此有子目录时汇总树。
      const flatUnchangedCandidate = cached?.platform === 'twitter' &&
        !options.dirtyFolders?.has(folder.name.toLowerCase());
      return {
        dir: folder.path,
        expectedMtime: flatUnchangedCandidate ? cached.mtime ?? null : null,
      };
    });
    let results: LibraryFolderCheckResult[];
    try {
      results = await invoke<LibraryFolderCheckResult[]>('check_library_folders', { folders });
    } catch {
      if (signal?.aborted) return;
      results = await mapLimit(batch, 2, async (entry): Promise<LibraryFolderCheckResult> => {
        if (signal?.aborted) return { status: 'unavailable' };
        const fallback = await summarizeFolder(entry.path, true);
        return fallback
          ? { status: 'scanned', folder: { ...entry, ...fallback } }
          : { status: 'unavailable' };
      });
    }
    if (signal?.aborted) return;
    const changed: LibraryRootFolder[] = [];
    for (let i = 0; i < batch.length; i++) {
      const entry = batch[i];
      const result = results[i];
      const old = cachedByPath.get(entry.path);
      if (result?.status === 'unchanged' && old) {
        byPath.set(entry.path, old);
      } else if (result?.status === 'scanned') {
        const summary = { ...result.folder, name: entry.name, path: entry.path };
        if (old && old.name === summary.name && old.mtime === summary.mtime &&
            old.coverPath === summary.coverPath && old.coverKind === summary.coverKind &&
            old.mediaCount === summary.mediaCount && old.platform === summary.platform) {
          byPath.set(entry.path, old);
        } else {
          byPath.set(entry.path, summary);
          changed.push(summary);
        }
      }
    }
    if (changed.length) handlers.onFolders?.(changed);
    done += batch.length;
    handlers.onProgress?.({ done, total, current: batch[batch.length - 1].name });
  });

  if (signal?.aborted) return [];
  return base
    .map((f) => byPath.get(f.path))
    .filter((f): f is LibraryRootFolder => !!f);
}
