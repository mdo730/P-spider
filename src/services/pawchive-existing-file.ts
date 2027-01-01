import { invoke, path } from '@tauri-apps/api';
import type { DownloadTask } from '../interfaces/DownloadTask';

interface HistoryEntry {
  platform?: string;
  postId: string;
  postUrl?: string;
  userId?: string;
  mediaUrl?: string;
  fileBytes?: number;
}

export function isPawchiveTempName(value: unknown): value is string {
  return typeof value === 'string' && /^[.]p-spider-download-[A-Za-z0-9_-]{21}[.]part$/.test(value);
}

export function pawchiveOutputKey(task: DownloadTask): string {
  return (task.dir + '/' + task.fileName).replace(/[\\/]+/g, '/').toLowerCase();
}

function mediaPath(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && /^(?:file|n[0-9]+)[.]pawchive[.]pw$/i.test(url.hostname))
      return url.pathname;
  } catch {
    return;
  }
}

function samePost(task: DownloadTask, postId: string, postUrl?: string, userId?: string) {
  if (task.post.id !== postId) return false;
  return Boolean(
    (task.post.postUrl && postUrl && task.post.postUrl === postUrl) ||
    (task.post.creator?.id && userId && task.post.creator.id === userId),
  );
}

export function samePawchiveAttachment(a: DownloadTask, b: DownloadTask): boolean {
  const aPath = mediaPath(a.media.url);
  return Boolean(aPath && aPath === mediaPath(b.media.url) &&
    samePost(a, b.post.id, b.post.postUrl, b.post.creator?.id));
}

interface OutputState {
  kind: 'missing' | 'resume' | 'file' | 'conflict';
  bytes: number;
}
const outputState = (filePath: string) => invoke<OutputState>('pawchive_output_state', { path: filePath });

export async function checkPawchiveOutput(
  task: DownloadTask,
  completed: readonly DownloadTask[],
): Promise<'missing' | 'resume' | 'downloaded' | 'conflict'> {
  const filePath = await path.join(task.dir, task.fileName);
  const initial = await outputState(filePath);
  if (initial.kind !== 'file') return initial.kind;
  const size = initial.bytes;
  const key = mediaPath(task.media.url);
  let matches = false;
  if (size > 0 && key && !task.media.previewOnly) {
    const taskPath = pawchiveOutputKey(task);
    matches = completed.some((row) =>
      row.status === 'complete' && row.source === 'pawchive' &&
      pawchiveOutputKey(row) === taskPath && row.completeSize === size &&
      !row.media.previewOnly && samePawchiveAttachment(task, row) &&
      mediaPath(row.downloadUrl) === key,
    );
    if (!matches) {
      const history = await invoke<HistoryEntry[]>('hist_by_paths', { paths: [filePath] }).catch(() => []);
      // The most recent write to this path may have replaced an older attachment.
      const latest = history[history.length - 1];
      matches = Boolean(latest?.platform === 'pawchive' && latest.fileBytes === size &&
        mediaPath(latest.mediaUrl) === key && samePost(task, latest.postId, latest.postUrl, latest.userId));
    }
  }
  // A file can be removed while SQLite or the active task list is being checked.
  const fresh = await outputState(filePath);
  if (fresh.kind !== 'file') return fresh.kind;
  return matches && fresh.bytes === size ? 'downloaded' : 'conflict';
}
