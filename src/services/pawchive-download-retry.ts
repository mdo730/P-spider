import type { DownloadTask } from '../interfaces/DownloadTask';

export const MAX_PAWCHIVE_COOLDOWN_MS = 2 * 60 * 60 * 1000;

export function pawchiveHttpStatus(message: string): number | undefined {
  const match = message.match(
    /\b(?:status\s*[:= ]\s*|HTTP(?:\/\d+(?:\.\d+)?)?\s+)([45]\d\d)\b|\b(403)(?=\s+Forbidden\b)|\b(429)(?=\s+Too Many Requests\b)/i,
  );
  return match ? Number(match[1] ?? match[2] ?? match[3]) : undefined;
}

export function isExistingFileConflict(code: number | undefined, message: string): boolean {
  return code === 13 && /exists/i.test(message) && /control file/i.test(message);
}

export const EXISTING_FILE_MESSAGE = '文件已存在，缺少断点记录，原文件已保留。';

export function recoverPawchiveRetry(task: DownloadTask): DownloadTask {
  if (task.source === 'pawchive' && isExistingFileConflict(task.ariaErrorCode, task.error ?? '')) {
    return { ...task, error: EXISTING_FILE_MESSAGE, nextRetryAt: undefined, autoRetryDisabled: true };
  }
  if (task.source !== 'pawchive' || task.autoRetryDisabled || task.pawchiveRateLimitUntil || task.pawchiveWaitUntil)
    return task;
  const message = task.error ?? '';
  const status = pawchiveHttpStatus(message);
  if (status === 429) {
    return {
      ...task,
      pawchiveRateLimitUntil: Math.min(
        task.nextRetryAt ?? 0,
        task.updatedAt + MAX_PAWCHIVE_COOLDOWN_MS,
      ),
    };
  }
  if (!message.startsWith('pawchive 限流') && status !== 403) return task;
  return {
    ...task,
    nextRetryAt: undefined,
    autoRetryDisabled: true,
    error: status === 403
      ? 'Pawchive 原图返回 HTTP 403（拒绝访问）。可核对网络后单条重试。'
      : '旧版冷却记录无法核验。任务已保留，可单条重试。',
  };
}

/** Retry-After 支持相对秒数和 HTTP 日期，绝对时间优先按服务器 Date 校准。 */
export function pawchiveRetryAfterDeadline(
  value: string | null | undefined,
  serverDate: string | null | undefined,
  now: number,
): number | undefined {
  const header = value?.trim();
  if (!header) return;
  const remoteNow = serverDate ? Date.parse(serverDate) : NaN;
  const delay = /^[0-9]+$/.test(header)
    ? Number(header) * 1000
    : /^[a-z]{3}, .+ GMT$/i.test(header)
      ? Date.parse(header) - (Number.isFinite(remoteNow) ? remoteNow : now)
      : NaN;
  const deadline = now + delay;
  if (delay >= 0 && Number.isFinite(deadline) && deadline <= 8.64e15) return deadline;
}
