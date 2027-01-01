import { getErrorMessage } from '../utils/error';
import { fs, invoke, path } from '@tauri-apps/api';
import { useSettingsStore } from '../stores/settings';
import { recordPerformance } from '../utils/performance-samples';
import { scanDirectory } from '../utils/library/scan';
import { buildLibraryVisualSummary, libraryRootPrefix } from './library-visual-summary';
import {
  builtinTag,
  classifyVisionTags,
  modelReady,
  VisionTagItem,
  visionStart,
  visionStop,
  visionTag,
} from './wd14';
import {
  DEFAULT_MODEL,
  effectiveItems,
  isDone,
  makeRecord,
  tagKey,
  VisualRecord,
  VisionProgress,
} from './vision-core';

/**
 * 本地库视觉标签：给**本地图片文件**跑 WD14 → 受控词表归类 → 存索引。
 * 与 fig-memo 版（figmemo-visual）同一套记录结构，键是**文件绝对路径**；
 * 图片就在本地，无需下载，每张图一条记录（k=1）。
 * 索引文件：appDataDir/library-visual-tags.jsonl
 */

let log: ICategoriedLogger;
function logger() {
  if (!log) log = window.log.category('VIS');
  return log;
}

async function visualTagsPath(): Promise<string> {
  return await path.join(await path.appDataDir(), 'library-visual-tags.jsonl');
}

// SQLite 无法使用时仅在回退期间共享 JSONL 读取。
let visualCache: Map<string, VisualRecord> | null = null;
let visualEpoch = 0;
let observedMtime: number | null | undefined;

async function readVisualMtime(file: string): Promise<number | null | undefined> {
  try {
    const [mtime] = await invoke<(number | null)[]>('get_path_mtimes', { paths: [file] });
    return mtime;
  } catch {
    return undefined;
  }
}
let visualRevision = 0;
let mutationTail = Promise.resolve();
const listeners = new Set<() => void>();
const rootSummaries = new Map<string, ReturnType<typeof buildLibraryVisualSummary>>();

export function subscribeLibraryVisualChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getLibraryVisualRevision(): number {
  return visualRevision;
}

function publishVisualChange(): void {
  visualRevision++;
  recordPerformance('library-tags-revision', visualRevision);
  for (const listener of listeners) listener();
}

function mutateLibraryVisual<T>(mutation: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(mutation);
  mutationTail = result.then(() => undefined, () => undefined);
  return result;
}

let visualLoading: Promise<Map<string, VisualRecord> | null> | null = null;

async function loadLibraryVisualTags(): Promise<Map<
  string,
  VisualRecord
> | null> {
  const map = new Map<string, VisualRecord>();
  try {
    const file = await visualTagsPath();
    const epoch = visualEpoch;
    const mtime = await readVisualMtime(file);
    if (epoch === visualEpoch && mtime !== undefined) observedMtime = mtime;
    if (!(await fs.exists(file))) return map;
    const started = performance.now();
    const text = await fs.readTextFile(file);
    recordPerformance('library-index-read-ms', performance.now() - started);
    const lines = text.split('\n');
    // 索引可能很大（几十 MB）：分片解析并让出事件循环，避免首次进入本地库时主线程长时间卡死
    const CHUNK = 2000;
    let parseMs = 0;
    for (let i = 0; i < lines.length; i += CHUNK) {
      if (i > 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const started = performance.now();
      const end = Math.min(i + CHUNK, lines.length);
      for (let j = i; j < end; j += 1) {
        const s = lines[j].trim();
        if (!s) continue;
        try {
          const rec = JSON.parse(s) as VisualRecord;
          if (rec?.postId) map.set(rec.postId, rec);
        } catch {
          // 跳过坏行
        }
      }
      parseMs += performance.now() - started;
    }
    recordPerformance('library-index-parse-ms', parseMs);
    if (desktopVisualIndex()) {
      const paths = [...map.keys()];
      for (let i = 0; i < paths.length; i += 1024) {
        const aliases = await invoke<Record<string, string>>('agent_library_history_paths', {
          paths: paths.slice(i, i + 1024),
        });
        for (const [from, to] of Object.entries(aliases)) {
          const source = map.get(from);
          if (!source || await fs.exists(from)) continue;
          if (!map.has(to)) map.set(to, { ...source, postId: to });
          map.delete(from);
        }
      }
    }
    return map;
  } catch (err) {
    logger().warn('读取本地库视觉标签索引失败', err);
    return null;
  }
}

async function getLibraryVisualIndex(): Promise<Map<string, VisualRecord> | null> {
  if (visualCache) {
    scheduleFallbackRelease();
    return visualCache;
  }
  if (visualLoading) return visualLoading;

  const epoch = visualEpoch;
  const pending = loadLibraryVisualTags().then((loaded) => {
    if (epoch !== visualEpoch) return getLibraryVisualIndex();
    visualCache = loaded;
    scheduleFallbackRelease();
    return loaded;
  }).finally(() => {
    if (visualLoading === pending) visualLoading = null;
  });
  visualLoading = pending;
  return pending;
}

function desktopVisualIndex(): boolean {
  return '__TAURI__' in window || '__TAURI_INTERNALS__' in window;
}

interface Indexed<T> {
  version: string;
  data: T;
}

function queryNative<T>(query: Record<string, unknown>): Promise<T> {
  return invoke<T>('library_visual', { query });
}

let sourceVersion: string | undefined;
let fallbackExpiry: ReturnType<typeof setTimeout> | undefined;
let retryIndexAt = 0;

function scheduleFallbackRelease() {
  if (!desktopVisualIndex()) return;
  clearTimeout(fallbackExpiry);
  fallbackExpiry = setTimeout(() => { visualCache = null; }, 15000);
}

async function queryIndex<T>(query: Record<string, unknown>): Promise<Indexed<T> | null> {
  if (!desktopVisualIndex() || performance.now() < retryIndexAt) return null;
  try {
    const result = await queryNative<Indexed<T>>(query);
    visualCache = null;
    retryIndexAt = 0;
    return result;
  } catch {
    // A failed or interrupted rebuild leaves JSONL available for this read.
    retryIndexAt = performance.now() + 15000;
    recordPerformance('library-index-fallback', 1);
    return null;
  }
}

function acceptVersion(version: string): void {
  if (sourceVersion !== undefined && version !== sourceVersion) rootSummaries.clear();
  sourceVersion = version;
}

function decodeTag(key: string) {
  const separator = key.indexOf('|');
  return { cat: key.slice(0, separator), zh: key.slice(separator + 1) };
}

type KeyRow = [string, string[]];

function readBatch(paths: readonly string[], compact: true): Promise<KeyRow[] | null>;
function readBatch(paths: readonly string[], compact: false): Promise<VisualRecord[] | null>;
async function readBatch(paths: readonly string[], compact: boolean) {
  const epoch = visualEpoch;
  const result = await queryIndex<VisualRecord[] | [string, string[]][]>({
    kind: 'paths', paths, compact,
  });
  if (epoch !== visualEpoch) return null;
  if (result) {
    acceptVersion(result.version);
    return result.data;
  }
  const index = await getLibraryVisualIndex();
  if (epoch !== visualEpoch) return null;
  if (!index) throw new Error('无法读取视觉标签索引');
  const records: VisualRecord[] = [];
  for (const path of paths) {
    const record = index.get(path);
    if (record) records.push(record);
  }
  if (!compact) return records;
  return records.map((rec): [string, string[]] => [
    rec.postId, effectiveItems(rec).map(tagKey),
  ]);
}

export async function readLibraryVisualPaths(paths: readonly string[]): Promise<Map<string, VisualRecord>> {
  const records = new Map<string, VisualRecord>();
  const started = performance.now();
  for (let i = 0; i < paths.length; i += 256) {
    const batch = await readBatch(paths.slice(i, i + 256), false);
    if (!batch) return readLibraryVisualPaths(paths);
    for (const rec of batch) records.set(rec.postId, rec);
  }
  recordPerformance('library-detail-query-ms', performance.now() - started);
  return records;
}

export async function readLibraryVisualKeys(paths: readonly string[], signal?: AbortSignal): Promise<{
  fileTags: Map<string, Set<string>>;
  meta: Map<string, { cat: string; zh: string }>;
}> {
  const fileTags = new Map<string, Set<string>>();
  const meta = new Map<string, { cat: string; zh: string }>();
  for (let i = 0; i < paths.length; i += 1024) {
    if (signal?.aborted) break;
    const batch = await readBatch(paths.slice(i, i + 1024), true);
    if (!batch) return readLibraryVisualKeys(paths, signal);
    for (const [path, keys] of batch) {
      fileTags.set(path, new Set(keys));
      for (const key of keys) if (!meta.has(key)) meta.set(key, decodeTag(key));
    }
  }
  return { fileTags, meta };
}

type Summary = ReturnType<typeof buildLibraryVisualSummary>;

export async function readLibraryRootVisualSummary(root: string): Promise<Summary> {
  const prefix = libraryRootPrefix(root);
  if (!root) return buildLibraryVisualSummary(new Map(), prefix);
  const epoch = visualEpoch;
  if (desktopVisualIndex() && rootSummaries.has(prefix)) {
    await verifyLibraryVisualIndex();
    if (retryIndexAt && performance.now() >= retryIndexAt) rootSummaries.delete(prefix);
  }
  if (epoch !== visualEpoch) return readLibraryRootVisualSummary(root);
  const hit = rootSummaries.get(prefix);
  if (hit) {
    rootSummaries.delete(prefix);
    rootSummaries.set(prefix, hit);
    recordPerformance('library-root-cache-hit', 1);
    return hit;
  }
  const started = performance.now();
  const result = await queryIndex<Record<string, string[]>>({ kind: 'summary', root });
  let summary: Summary;
  if (result) {
    if (epoch !== visualEpoch) return readLibraryRootVisualSummary(root);
    acceptVersion(result.version);
    const folderTagSets = new Map<string, Set<string>>();
    const visualMeta = new Map<string, { cat: string; zh: string }>();
    for (const [folder, keys] of Object.entries(result.data)) {
      folderTagSets.set(folder, new Set(keys));
      for (const key of keys) if (!visualMeta.has(key)) visualMeta.set(key, decodeTag(key));
    }
    summary = { folderTagSets, visualMeta };
  } else {
    const index = await getLibraryVisualIndex();
    if (!index) return buildLibraryVisualSummary(new Map(), prefix);
    if (epoch !== visualEpoch) return readLibraryRootVisualSummary(root);
    const ready = rootSummaries.get(prefix);
    if (ready) return ready;
    summary = buildLibraryVisualSummary(index, prefix);
  }
  recordPerformance('library-root-rollup-ms', performance.now() - started);
  if (rootSummaries.size >= 4)
    rootSummaries.delete(rootSummaries.keys().next().value!);
  rootSummaries.set(prefix, summary);
  return summary;
}

export async function readLibraryVisualPage(
  root: string, folders: ReadonlySet<string>, tags: readonly string[],
  rule: 'and' | 'or', page: number, size: number,
): Promise<{ records: Map<string, VisualRecord>; total: number }> {
  const offset = (page - 1) * size;
  if (!root || !folders.size || !tags.length) return { records: new Map(), total: 0 };
  const epoch = visualEpoch;
  const result = await queryIndex<{ records: VisualRecord[]; total: number }>({
    kind: 'matches', root, folders: [...folders], tags, all: rule === 'and', offset, limit: size,
  });
  if (epoch !== visualEpoch) return readLibraryVisualPage(root, folders, tags, rule, page, size);
  if (result) {
    acceptVersion(result.version);
    const { records, total } = result.data;
    return { records: new Map(records.map((rec) => [rec.postId, rec])), total };
  }
  const matches = await findLibraryVisualMatches(root, folders, tags, rule);
  // The JSONL fallback can contain labels for temporarily removed media too.
  // Check them before slicing so missing files never leave holes on a page.
  const paths = [...matches.keys()];
  if (desktopVisualIndex()) {
    for (let i = 0; i < paths.length; i += 512) {
      const batch = paths.slice(i, i + 512);
      const live = await queryNative<boolean[]>({ kind: 'existing', paths: batch });
      if (epoch !== visualEpoch) return readLibraryVisualPage(root, folders, tags, rule, page, size);
      batch.forEach((file, j) => {
        if (!live[j]) matches.delete(file);
      });
    }
  }
  const sorted = [...matches.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const records = new Map<string, VisualRecord>();
  for (const path of sorted.slice(offset, offset + size)) records.set(path, matches.get(path)!);
  return { records, total: matches.size };
}

/** 跨目录筛图按单张图判断，调用方只保留命中的记录。 */
export async function findLibraryVisualMatches(
  root: string,
  folders: ReadonlySet<string>,
  tags: readonly string[],
  rule: 'and' | 'or',
): Promise<Map<string, VisualRecord>> {
  const matches = new Map<string, VisualRecord>();
  if (!root || folders.size === 0 || tags.length === 0) return matches;
  const index = await getLibraryVisualIndex();
  if (!index) return matches;

  const prefix = libraryRootPrefix(root);
  for (const [file, record] of index) {
    const normalized = normPath(file);
    if (!normalized.startsWith(prefix)) continue;
    const relative = normalized.slice(prefix.length);
    const separator = relative.indexOf('\\');
    if (!folders.has(separator < 0 ? relative : relative.slice(0, separator))) continue;
    const effectiveTags = new Set(effectiveItems(record).map(tagKey));
    const matched = rule === 'and'
      ? tags.every((key) => effectiveTags.has(key))
      : tags.some((key) => effectiveTags.has(key));
    if (matched) matches.set(file, record);
  }
  return matches;
}

/** 使缓存和在途读取同时失效。 */
export function invalidateLibraryVisualCache(): void {
  visualEpoch++;
  visualCache = null;
  visualLoading = null;
  observedMtime = undefined;
  sourceVersion = undefined;
  retryIndexAt = 0;
  rootSummaries.clear();
  publishVisualChange();
}

/** 挂载库页或刷新目录时检查外部覆盖或删除的索引文件。 */
export async function verifyLibraryVisualIndex(): Promise<void> {
  try {
    const epoch = visualEpoch;
    if (desktopVisualIndex()) {
      const current = await queryNative<string>({ kind: 'version' });
      if (epoch !== visualEpoch) return;
      if (sourceVersion !== undefined && sourceVersion !== current) invalidateLibraryVisualCache();
      sourceVersion = current;
      return;
    }
    const file = await visualTagsPath();
    const mtime = await readVisualMtime(file);
    if (epoch !== visualEpoch || mtime === undefined) return;
    if (observedMtime !== undefined && observedMtime !== mtime)
      invalidateLibraryVisualCache();
    observedMtime = mtime;
  } catch {
    // 浏览器预览或文件元数据不可用时，继续使用应用内版本。
  }
}

export function importWithLibraryVisualInvalidation<T>(apply: () => Promise<T>): Promise<T> {
  return mutateLibraryVisual(async () => {
    try {
      return await apply();
    } finally {
      // 导入可能写入部分数据后返回错误。
      invalidateLibraryVisualCache();
    }
  });
}

function appendVisualRecord(
  filePath: string,
  create: (previous: VisualRecord | undefined) => VisualRecord,
): Promise<VisualRecord> {
  return mutateLibraryVisual(async () => {
    const native = desktopVisualIndex();
    const expected = native ? await queryNative<string>({ kind: 'version' }) : undefined;
    if (expected && sourceVersion && expected !== sourceVersion) invalidateLibraryVisualCache();
    const previous = (await readLibraryVisualPaths([filePath])).get(filePath);
    const record = create(previous);
    if (native) {
      const next = await queryNative<string | null>({ kind: 'append', record, expected });
      sourceVersion = next ?? undefined;
    } else {
      const file = await visualTagsPath();
      await fs.writeTextFile(file, JSON.stringify(record) + '\n', { append: true });
    }
    visualEpoch++;
    visualLoading = null;
    visualCache?.set(filePath, record);
    rootSummaries.clear();
    return record;
  });
}

function normPath(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** 文件改名后同步视觉标签索引的键（[旧路径, 新路径]，用于归档站回溯改名） */
export async function renameLibraryVisualKeys(
  pairs: [string, string][],
): Promise<void> {
  if (pairs.length === 0) return;
  return mutateLibraryVisual(() => rewriteVisualKeys(pairs));
}

async function rewriteVisualKeys(pairs: [string, string][]): Promise<void> {
  if (desktopVisualIndex()) {
    await queryNative<number>({ kind: 'rename', pairs });
    invalidateLibraryVisualCache();
    return;
  }
  const file = await visualTagsPath();
  if (!(await fs.exists(file))) return;
  const text = await fs.readTextFile(file);
  const map = new Map(pairs.map(([o, n]) => [normPath(o), n]));
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let rec: VisualRecord | null = null;
    try {
      rec = JSON.parse(s) as VisualRecord;
    } catch {
      // 坏行原样保留
    }
    if (rec?.postId) {
      const nn = map.get(normPath(rec.postId));
      if (nn) rec.postId = nn;
      out.push(JSON.stringify(rec));
    } else {
      out.push(s);
    }
  }
  await fs.writeTextFile(file, out.join('\n') + (out.length ? '\n' : ''));
  invalidateLibraryVisualCache();
}

/**
 * 清除（递归）指定文件夹下的所有视觉标签记录 → 之后重新识别会打上最新词表。
 * 索引是 append-only 的 jsonl，这里整体重写去掉匹配行。返回删除的条数。
 */
export async function clearLibraryVisualTags(
  prefixes: string[],
): Promise<number> {
  return mutateLibraryVisual(() => rewriteWithoutVisualPrefixes(prefixes));
}

async function rewriteWithoutVisualPrefixes(prefixes: string[]): Promise<number> {
  if (desktopVisualIndex()) {
    const removed = await queryNative<number>({ kind: 'clear', prefixes });
    if (removed) invalidateLibraryVisualCache();
    return removed;
  }
  const file = await visualTagsPath();
  if (!(await fs.exists(file))) return 0;
  const pre = prefixes.map(normPath).filter(Boolean);
  if (pre.length === 0) return 0;
  const text = await fs.readTextFile(file);
  const kept: string[] = [];
  let removed = 0;
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let key = '';
    try {
      key = (JSON.parse(s) as VisualRecord).postId || '';
    } catch {
      // 坏行保留
    }
    const nk = normPath(key);
    if (key && pre.some((p) => nk === p || nk.startsWith(p + '\\'))) {
      removed++;
      continue;
    }
    kept.push(s);
  }
  if (removed > 0) {
    await fs.writeTextFile(file, kept.join('\n') + (kept.length ? '\n' : ''));
    invalidateLibraryVisualCache();
  }
  return removed;
}

/** 收集一组文件夹下的所有图片路径（递归） */
export async function collectImagesUnderFolders(
  folders: string[],
): Promise<string[]> {
  const out: string[] = [];
  for (const dir of folders) {
    try {
      const data = await scanDirectory(dir);
      for (const f of data.files) {
        if (f.kind === 'image') out.push(f.path);
      }
    } catch (err) {
      logger().warn('扫描文件夹图片失败', dir, err);
    }
  }
  return out;
}

// ---------- 跑批 ----------

let stopRequested = false;
export function requestLibraryVisionStop(): void {
  stopRequested = true;
}

/**
 * 对一批本地图片路径跑视觉识别，逐张写索引。
 * 返回处理的张数。
 */
export async function runLibraryVision(
  paths: string[],
  onProgress: (p: VisionProgress) => void,
): Promise<number> {
  stopRequested = false;
  const k = 1; // 每个文件就是一张图
  const vision = useSettingsStore.getState().vision || {};
  const modelId = vision.model || DEFAULT_MODEL;
  const todo: string[] = [];
  for (let i = 0; i < paths.length; i += 256) {
    if (stopRequested) return 0;
    const batch = paths.slice(i, i + 256);
    const seen = await readLibraryVisualPaths(batch);
    for (const file of batch) if (!isDone(seen.get(file), k, modelId)) todo.push(file);
  }
  const total = todo.length;
  if (total === 0) return 0;

  const useBuiltin = (vision.engine || 'builtin') === 'builtin';
  if (useBuiltin) {
    if (!(await modelReady(modelId))) {
      throw new Error(
        'WD14 模型未下载，请到「设置 → 工具与数据 → 视觉识别」下载',
      );
    }
  } else {
    await visionStart();
  }

  let done = 0;
  try {
    for (let i = 0; i < todo.length; i++) {
      if (stopRequested) break;
      const filePath = todo[i];
      const name = filePath.split(/[\\/]/).pop() || filePath;
      onProgress({ done, total, index: i + 1, currentTitle: name });
      let items: VisionTagItem[] = [];
      let unknown: string[] = [];
      let images = 0;
      const errors: string[] = [];
      try {
        const results = useBuiltin
          ? await builtinTag(modelId, [filePath])
          : await visionTag([filePath]);
        const raw = new Set<string>();
        images = results.length;
        for (const r of results) {
          if (r.error) errors.push(`${name}: ${r.error}`);
          for (const t of r.tags || []) raw.add(t);
        }
        ({ items, unknown } = classifyVisionTags([...raw]));
      } catch (err: unknown) {
        logger().error('本地库视觉识别失败', { filePath, err });
        errors.push(String(getErrorMessage(err) || err));
      }
      // A write conflict or storage failure must not replace a good record with
      // an empty inference result. Propagate write errors to the batch owner.
      await appendVisualRecord(filePath, (prev) =>
        makeRecord(filePath, items, unknown, images, k, errors, prev?.added, prev?.removed, modelId),
      );
      done++;
    }
  } finally {
    if (!useBuiltin) await visionStop();
  }
  return done;
}

/** 更新某个文件的手动覆盖（added/removed），保留 auto；重扫不会再碰这些 */
export async function setLibraryVisualOverride(
  filePath: string,
  added: VisionTagItem[],
  removed: string[],
): Promise<VisualRecord> {
  const rec = await appendVisualRecord(filePath, (prev) => makeRecord(
    filePath,
    prev?.items || [],
    prev?.unknown || [],
    prev?.images || 0,
    prev?.k || 1,
    prev?.errors,
    added,
    removed,
    prev?.engine,
  ));
  publishVisualChange();
  return rec;
}
