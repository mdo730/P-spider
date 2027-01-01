import { fs, path } from '@tauri-apps/api';
import { DownloadTask } from '../interfaces/DownloadTask';
import { newDownloadBatch } from '../utils/download-batches';
import { isPawchiveTempName } from './pawchive-existing-file';
import { AriaStatus } from '../utils/aria2';

/**
 * 失败下载任务持久化（%APPDATA%\p-spider\failed-downloads.json）。
 * - 保存 Pawchive 未完成任务及其他平台最近的失败任务
 * - 写入防抖 + 最长等待 + 串行化 + 临时文件原子替换
 */
const FILE_NAME = 'failed-downloads.json';
const MAX_OTHER_TASKS = 500;
const DEBOUNCE_MS = 500;
const MAX_WAIT_MS = 2000;

function warnLog(...args: unknown[]): void {
  try {
    const w = window as unknown as {
      log?: { category: (name: string) => { warn: (...a: unknown[]) => void } };
    };
    w.log?.category('DL')?.warn(...args);
  } catch {
    // ignore
  }
}

let debounceTimer: number | undefined;
let maxWaitTimer: number | undefined;
let pendingTasks: DownloadTask[] = [];
let lastKey = '';
let lastCount = 0;
let dirty = false;
let writeChain: Promise<void> = Promise.resolve();

function retainTasks(tasks: DownloadTask[]): DownloadTask[] {
  let remainingOther = MAX_OTHER_TASKS;
  return tasks.slice().reverse().filter((task) =>
    task.source === 'pawchive' || remainingOther-- > 0,
  ).reverse();
}

function failedTasksOf(tasks: DownloadTask[]): DownloadTask[] {
  return retainTasks(tasks.filter(
      (t) =>
        !t.isMega &&
        (t.status === AriaStatus.Error || t.gid.startsWith('pending-') ||
          (t.source === 'pawchive' && (t.status === AriaStatus.Active ||
            t.status === AriaStatus.Waiting || t.status === AriaStatus.Paused))),
  ));
}

function taskKey(t: DownloadTask): string {
  return [
    t.gid,
    t.batch?.id,
    t.batch?.startedAt,
    t.error || '',
    t.status,
    t.retryingAt ?? 0,
    t.dir,
    t.fileName,
    t.pawchiveTempName || '',
    t.pawchiveWaitUntil || 0,
    t.nextRetryAt || 0,
    t.pawchiveRateLimitUntil || 0,
    t.ariaRetryCountRemains ?? 0,
    t.autoRetryDisabled ? 1 : 0,
    t.downloadUrl || '',
  ].join('|');
}

function snapshot(tasks: DownloadTask[]): DownloadTask[] {
  const now = Date.now();
  return failedTasksOf(tasks).map((t) => {
    const isPending = t.gid.startsWith('pending-');
    const isRetrying = !!t.retryingAt;
    const paused = t.status === AriaStatus.Paused;
    const restarted = !paused && (isPending || isRetrying);
    const interrupted = t.source === 'pawchive' && (!isPending || paused) && t.status !== AriaStatus.Error;
    return {
      ...t,
      // 精简体积：单条任务的媒体已在 task.media 中，帖子只需保留展示/历史所需字段
      post: { ...t.post, medias: undefined, links: undefined },
      media: { ...t.media, videoInfo: undefined, ugoira: undefined },
      status: AriaStatus.Error,
      retryingAt: undefined,
      autoRetryDisabled: interrupted || t.autoRetryDisabled,
      error: paused
        ? '上次退出前已暂停，需手动重新下载。'
        : interrupted
        ? '应用退出时下载尚未完成。任务和已有文件已保留，可手动重新下载。'
        : isPending
        ? '应用退出时仍在排队，已加入自动重试队列'
        : isRetrying
          ? '应用退出时正在重试，已重新加入自动重试队列'
          : t.error,
      nextRetryAt: restarted
        ? Math.max(t.nextRetryAt ?? 0, now + 10_000)
        : t.nextRetryAt,
      downloadSpeed: 0,
      completeSize: 0,
      totalSize: Number.isFinite(t.totalSize) ? t.totalSize : 0,
    };
  });
}

async function resolveFile(): Promise<string> {
  return await path.join(await path.appDataDir(), FILE_NAME);
}

async function writeAtomic(tasks: DownloadTask[]): Promise<void> {
  const filePath = await resolveFile();
  const dir = await path.dirname(filePath);
  if (!(await fs.exists(dir))) {
    await fs.createDir(dir, { recursive: true });
  }
  const json = JSON.stringify({ version: 1, savedAt: Date.now(), tasks }, null, 2);
  const tmp = `${filePath}.tmp`;
  await fs.writeTextFile(tmp, json);
  await fs.renameFile(tmp, filePath);
}

async function flush(): Promise<void> {
  if (debounceTimer !== undefined) {
    window.clearTimeout(debounceTimer);
    debounceTimer = undefined;
  }
  if (maxWaitTimer !== undefined) {
    window.clearTimeout(maxWaitTimer);
    maxWaitTimer = undefined;
  }
  if (!dirty) return;
  dirty = false;
  const data = pendingTasks;
  writeChain = writeChain
    .catch(() => undefined)
    .then(() => writeAtomic(data))
    .catch((err) => {
      // 持久化失败不影响下载流程，仅记录
      warnLog('[failed-downloads] write failed', err);
    });
  await writeChain;
}

/** 供外部在关闭前立即刷盘（可选） */
export async function flushFailedDownloadTasks(): Promise<void> {
  if (dirty) await flush();
  await writeChain;
}

/**
 * 根据当前任务列表安排持久化：错误列表未变化时跳过；变化时防抖写入。
 */
export function schedulePersistFailedTasks(
  tasks: DownloadTask[],
  immediate = false,
): void {
  try {
    const errs = failedTasksOf(tasks);
    const key = errs.map(taskKey).join('\n');
    if (!immediate && key === lastKey) return;
    // 有失败任务离开错误列表（成功/删除/重新入队）时立即落盘，避免退出丢状态
    const removed = errs.length < lastCount;
    lastKey = key;
    lastCount = errs.length;
    pendingTasks = snapshot(tasks);
    dirty = true;
    if (immediate || removed) {
      void flush();
      return;
    }
    if (debounceTimer !== undefined) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = undefined;
      void flush();
    }, DEBOUNCE_MS);
    if (maxWaitTimer === undefined) {
      maxWaitTimer = window.setTimeout(() => {
        maxWaitTimer = undefined;
        void flush();
      }, MAX_WAIT_MS);
    }
  } catch (err) {
    warnLog('[failed-downloads] schedule failed', err);
  }
}

function normalizeLoadedTask(t: any): DownloadTask | null {
  if (!t || typeof t !== 'object') return null;
  if (
    !t.post ||
    !t.media ||
    !t.dir ||
    !t.fileName ||
    !t.downloadUrl ||
    !t.source
  ) {
    return null;
  }
  const rawGid = typeof t.gid === 'string' ? t.gid : '';
  const gid =
    rawGid && !rawGid.startsWith('pending-')
      ? rawGid
      : `failed-${Math.random().toString(36).slice(2, 10)}`;
  return {
    ...t,
    gid,
    batch: typeof t.batch?.id === 'string' && /^[\w-]{1,64}$/.test(t.batch.id) &&
        Number.isSafeInteger(t.batch.startedAt) && t.batch.startedAt >= 0 && t.batch.startedAt <= 8.64e15
      ? { id: t.batch.id, startedAt: t.batch.startedAt }
      : { ...newDownloadBatch(), startedAt: 0 },
    status: AriaStatus.Error,
    isMega: false,
    downloadSpeed: 0,
    completeSize: 0,
    totalSize: Number.isFinite(t.totalSize) ? t.totalSize : Infinity,
    ariaRetryCountRemains: Number.isFinite(t.ariaRetryCountRemains)
      ? t.ariaRetryCountRemains
      : 0,
    nextRetryAt: Number.isFinite(t.nextRetryAt) ? t.nextRetryAt : 0,
    pawchiveTempName: t.source === 'pawchive' && isPawchiveTempName(t.pawchiveTempName)
      ? t.pawchiveTempName
      : undefined,
    pawchiveRateLimitUntil: Number.isFinite(t.pawchiveRateLimitUntil)
      ? t.pawchiveRateLimitUntil
      : undefined,
    autoRetryDisabled: !!t.autoRetryDisabled,
    retryingAt: undefined,
    error: typeof t.error === 'string' ? t.error : '未知原因',
    updatedAt: Number.isFinite(t.updatedAt) ? t.updatedAt : Date.now(),
  };
}

export async function loadFailedDownloadTasks(): Promise<DownloadTask[]> {
  try {
    const filePath = await resolveFile();
    if (!(await fs.exists(filePath))) return [];
    const raw = JSON.parse(await fs.readTextFile(filePath));
    const arr = Array.isArray(raw) ? raw : raw?.tasks;
    if (!Array.isArray(arr)) return [];
    const out: DownloadTask[] = [];
    for (const item of arr) {
      const task = normalizeLoadedTask(item);
      if (task) out.push(task);
    }
    // Pawchive 积压完整恢复，其他平台沿用最近记录上限
    return retainTasks(out);
  } catch (err) {
    warnLog('[failed-downloads] load failed', err);
    return [];
  }
}
