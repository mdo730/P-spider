import dayjs from 'dayjs';
import { nanoid } from 'nanoid';
import type { DownloadBatch, DownloadTask } from '../interfaces/DownloadTask';

export function newDownloadBatch(id = nanoid()): DownloadBatch {
  return { id, startedAt: Date.now() };
}

export function batchKey(task: DownloadTask) {
  return task.batch?.id ?? 'legacy-' + task.gid;
}

const sites = {
  twitter: 'X',
  pawchive: 'Pawchive',
  pixiv: 'pixiv',
  figmemo: 'fig-memo',
  moeyo: 'moeyo',
  hpoi: 'HPOI',
};

export function batchStamp(task: DownloadTask) {
  const stamp = task.batch?.startedAt ? dayjs(task.batch.startedAt).format('MM-DD HH:mm:ss') : '旧任务';
  return stamp + ' #' + batchKey(task).slice(-6);
}

export function batchLabel(task: DownloadTask) {
  const { source, post } = task;
  const name = post.creator?.name || post.creator?.username || post.creator?.id || '未知作者';
  return sites[source] + ' · ' + batchStamp(task) + ' · ' + name;
}

// 只按提交时的标识分组。作者、时间戳和 aria2 的 gid 都不能证明两个文件属于同一批。
export function groupDownloads(tasks: DownloadTask[]) {
  const groups = new Map<string, DownloadTask[]>();
  for (const task of tasks) {
    const key = batchKey(task);
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  return groups;
}

export type QueueAction = 'pause' | 'resume' | 'retry' | 'remove';

export function acceptsAction(task: DownloadTask, action: QueueAction) {
  switch (action) {
    case 'pause':
      return !task.isMega && (task.status === 'active' || task.status === 'waiting');
    case 'resume':
      return !task.isMega && task.status === 'paused';
    case 'retry':
      return task.status === 'error' && !task.retryingAt;
    case 'remove':
      return !task.retryingAt;
  }
}

// 确认框打开后也只处理点击时看到的任务。状态变化或 gid 被替换后跳过。
export function stillSelected(before: DownloadTask, current: DownloadTask | undefined, action: QueueAction) {
  return (
    !!current &&
    current.gid === before.gid &&
    batchKey(current) === batchKey(before) &&
    acceptsAction(current, action) &&
    (action !== 'remove' || current.status === before.status)
  );
}
