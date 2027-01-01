import React from 'react';
import { DownloadTask } from '../../interfaces/DownloadTask';
import clsx from 'clsx';
import dayjs from 'dayjs';
import { useSettingsStore } from '../../stores/settings';

export interface StatusTextProps {
  task: DownloadTask;
}

export const StatusText: React.FC<StatusTextProps> = React.memo(({ task }) => {
  const autoRetryOff = useSettingsStore(
    (s) => s.download.autoRetryFailed === false,
  );
  let text = '未知状态';
  let className = '';
  switch (task.status) {
    case 'waiting':
      text = '🟡等待中';
      className = 'text-app-text-4';
      break;
    case 'active':
      text = '▶︎下载中';
      break;
    case 'error': {
      const remaining = task.ariaRetryCountRemains ?? 0;
      if (task.retryingAt) {
        text = `🔄正在重试…${task.error ? `（上次错误：${task.error}）` : ''}`;
        className = 'text-blue-500';
      } else if (task.autoRetryDisabled || remaining <= 0) {
        text = `❌️下载错误：${task.error || '未知原因'}（自动重试已停止）`;
        className = 'text-red-500';
      } else if (autoRetryOff) {
        text = `⏸自动重试已暂停（设置中关闭，剩余 ${remaining} 次）：${task.error || '未知原因'}`;
        className = 'text-yellow-500';
      } else if ((task.pawchiveWaitUntil ?? 0) > Date.now()) {
        text = '⏳Pawchive 限流，等待恢复（' + dayjs(task.pawchiveWaitUntil).format('MM-DD HH:mm') + '）';
        className = 'text-orange-500';
      } else if (task.nextRetryAt) {
        text = `⏳等待自动重试（剩余 ${remaining} 次，${dayjs(
          task.nextRetryAt,
        ).format('MM-DD HH:mm')} 左右）：${task.error || '未知原因'}`;
        className = 'text-orange-500';
      } else {
        text = `⏳等待自动重试（剩余 ${remaining} 次）：${task.error || '未知原因'}`;
        className = 'text-orange-500';
      }
      break;
    }
    case 'paused':
      text = '⏸︎已暂停';
      className = 'text-yellow-500';
      break;
    case 'complete':
      text = '✅︎已完成';
      className = 'text-green-500';
      break;
    default:
      break;
  }

  return (
    <span title={text} className={clsx('text-sm block truncate', className)}>
      {text}
    </span>
  );
});
