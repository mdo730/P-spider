import {
  CaretRightFilled,
  CloudDownloadOutlined,
  DeleteFilled,
  DownloadOutlined,
  FileFilled,
  FolderFilled,
  PauseOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { dialog, fs, path, shell } from '@tauri-apps/api';
import { App, Avatar } from 'antd';
import * as R from 'ramda';
import React from 'react';
import { DownloadTask } from '../../interfaces/DownloadTask';
import { useDownloadStore } from '../../stores/download';
import { showInFolder } from '../../utils/shell';
import { diagnosePawchiveDownload } from '../../services/pawchive-diagnostic';
import { mediaProxyUrl } from '../../utils/media-proxy';
import { RemoteThumb } from '../archiver/RemoteThumb';
import { StatusText } from './StatusText';
import { TaskAction, TaskActions } from './TaskActions';
import { batchLabel, batchStamp } from '../../utils/download-batches';

function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${bytesPerSec} B/s`;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0 || bytes === Infinity) return '';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export interface DownloadListItemProps {
  task: DownloadTask;
  itemClientHeight: number;
}

export const DownloadListItem: React.FC<DownloadListItemProps> = React.memo(
  ({ task: t, itemClientHeight }) => {
    const { message } = App.useApp();
    const known = Number.isFinite(t.totalSize) && t.totalSize > 0;
    const completed = Math.max(0, t.completeSize || 0);
    const percent = t.status === 'complete' ? 100 : known
      ? Math.min(100, Math.floor(1000 * completed / t.totalSize) / 10)
      : undefined;
    const progressText = percent !== undefined ? percent + '%'
      : t.status === 'waiting' ? '排队中'
      : t.status !== 'active' ? '—'
      : completed === 0 ? '等待响应' : '总量未知';
    const { removeDownloadTask, pauseDownloadTask, unpauseDownloadTask, redownloadTask, stopAutoRetryTask } =
      useDownloadStore((s) => ({
        removeDownloadTask: s.removeDownloadTask,
        pauseDownloadTask: s.pauseDownloadTask,
        unpauseDownloadTask: s.unpauseDownloadTask,
        redownloadTask: s.redownloadTask,
        stopAutoRetryTask: s.stopAutoRetryTask,
      }));
    const actionRedownload: TaskAction = {
      name: '重新下载',
      onClick: async () => {
        try {
          await redownloadTask(t.gid);
          const still = useDownloadStore.getState().downloadTasks.find((x) => x.gid === t.gid);
          if (still && still.status === 'error' && (still.nextRetryAt ?? 0) > Date.now()) {
            message.info('已加入重试队列，将在冷却结束后自动重试');
          } else {
            message.success('已开始重新下载该任务');
          }
        } catch (err) {
          log.error(err);
          dialog.message('无法重新下载文件', {
            type: 'error',
          });
        }
      },
      icon: <DownloadOutlined />,
      primary: false,
    };

    const actionPause: TaskAction = {
      name: '暂停',
      onClick: async () => {
        try {
          await pauseDownloadTask(t.gid);
        } catch {
          message.warning('任务正在提交或状态已变化，请稍后再暂停');
        }
      },
      icon: <PauseOutlined />,
      primary: true,
    };

    const actionUnpause: TaskAction = {
      name: '继续',
      onClick: async () => {
        try {
          await unpauseDownloadTask(t.gid);
        } catch {
          message.warning('暂时无法继续，请检查任务状态和站点冷却时间');
        }
      },
      icon: <CaretRightFilled />,
      primary: true,
    };

    const actionStopRetry: TaskAction = {
      name: '停止重试',
      onClick: async () => {
        stopAutoRetryTask(t.gid);
        message.success('已停止自动重试，可稍后手动重新下载');
      },
      icon: <StopOutlined />,
      primary: false,
    };

    const actionDelete: TaskAction = {
      name: '删除',
      onClick: async () => {
        if (
          await dialog.confirm('确认删除该任务？\n已下载的文件不会被删除。', {
            okLabel: '删除',
            cancelLabel: '取消',
            type: 'warning',
            title: '删除任务',
          })
        ) {
          await removeDownloadTask(t.gid);
        }
      },
      icon: <DeleteFilled />,
      danger: true,
    };

    const actionOpen: TaskAction = {
      name: '打开',
      onClick: async () => {
        const filePath = await path.join(t.dir, t.fileName);
        if (!(await fs.exists(filePath))) {
          dialog.message('文件不存在', {
            type: 'error',
            title: '错误',
          });
          return;
        }
        await shell.open(filePath);
      },
      icon: <FileFilled />,
      primary: true,
    };

    const actionOpenDir: TaskAction = {
      name: '打开目录',
      onClick: async () => {
        const filePath = await path.join(t.dir, t.fileName);
        if (!(await fs.exists(filePath))) {
          dialog.message('文件不存在', {
            type: 'error',
            title: '错误',
          });
          return;
        }
        await showInFolder(filePath, true);
      },
      icon: <FolderFilled />,
    };

    const actionDiagnose: TaskAction = {
      name: '诊断原图',
      onClick: async () => {
        const result = await diagnosePawchiveDownload(t.gid, true);
        const status = 'status' in result ? result.status : undefined;
        const descriptions: Record<number, string> = {
          200: '原图服务接受请求。',
          206: '原图服务接受分段请求。',
          403: '原图服务拒绝访问。',
          404: '原图地址未找到。',
          429: '原图服务要求限流，队列已进入冷却。',
        };
        const info = status
          ? 'HTTP ' + status + ' · ' + (descriptions[status] ?? '已收到原图服务响应。')
          : result.message;
        const deadline = 'cooldownUntil' in result ? result.cooldownUntil : undefined;
        const lines = [info];
        if ('downloadPolicyDenied' in result && result.downloadPolicyDenied) {
          lines.push('Pawchive 返回了下载工具访问限制。请暂停重试，稍后单条复测。');
        }
        if (deadline) lines.push('恢复时间：' + new Date(deadline).toLocaleString());
        await dialog.message(lines.filter(Boolean).join('\n'), { title: 'Pawchive 原图诊断' });
      },
    };

    const errorActions: TaskAction[] = [
      actionRedownload,
      ...(t.source === 'pawchive' ? [actionDiagnose] : []),
      ...(!t.autoRetryDisabled && ((t.ariaRetryCountRemains ?? 0) > 0 || !!t.retryingAt)
        ? [actionStopRetry]
        : []),
      actionDelete,
    ];

    return (
      <div
        role="listitem"
        data-agent-snapshot-id={t.gid}
        className="bg-app-surface border-[1px] border-app-border-3 rounded-md flex overflow-hidden"
      >
        <a
          href={t.post.postUrl || 'javascript:void(0);'}
          target="_blank"
          rel="noreferrer"
          className="shrink-0 overflow-hidden"
          style={{
            width: itemClientHeight,
            height: itemClientHeight,
          }}
          title="打开原帖页"
        >
          {t.source === 'pawchive' && t.media.thumbUrl ? (
            <RemoteThumb src={t.media.thumbUrl} alt="" className="w-full h-full object-cover" />
          ) : t.media.thumbUrl ? (
            <img
              src={mediaProxyUrl(t.media.thumbUrl)}
              loading="lazy"
              className="w-full h-full object-cover transition-transform transform hover:scale-105"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-app-surface-2">
              <CloudDownloadOutlined className="text-4xl text-app-text-5" />
            </div>
          )}
        </a>
        <div className="ml-3 min-w-0 overflow-hidden pr-3 w-full">
          <p title={t.fileName} className="text-ellipsis overflow-hidden whitespace-nowrap font-bold mt-2">
            {t.fileName}
          </p>
          <div className="flex items-center gap-2">
            <a
              href={t.post.creator?.profileUrl || 'javascript:void(0);'}
              title={`跳转到 ${t.post.creator?.name || t.post.creator?.username || '未知用户'} 的主页`}
              target="_blank"
              rel="noreferrer"
              className="text-xs flex items-center space-x-1 w-fit text-ant-color-text-secondary bg-app-surface-2 p-1 rounded-full pr-2 overflow-hidden"
            >
              {t.source === 'pawchive' && t.post.creator?.avatar ? (
                <div className="size-8 overflow-hidden rounded-full">
                  <RemoteThumb src={t.post.creator.avatar} alt="" className="size-8 object-cover" />
                </div>
              ) : (
                <Avatar
                  src={t.post.creator?.avatar ? mediaProxyUrl(t.post.creator.avatar) : undefined}
                  size={20}
                />
              )}
              <span className="truncate">{t.post.creator?.name || '未知用户'}</span>
              {t.post.creator?.username && <span className="truncate">@{t.post.creator.username}</span>}
            </a>
            <span className="ml-auto shrink-0 text-xs text-app-text-4" title={batchLabel(t)}>
              {t.isMega ? 'MEGA · ' : ''}
              {batchStamp(t)}
            </span>
          </div>
          <div className="mt-2">
            <TaskActions
              actions={
                t.isMega
                  ? R.cond([
                      [R.equals('active'), R.always([actionDelete])],
                      [R.equals('error'), R.always([actionRedownload, actionDelete])],
                      [R.equals('complete'), R.always([actionOpen, actionOpenDir, actionDelete])],
                      [R.T, R.always([])],
                    ])(t.status)
                  : R.cond([
                      [
                        (status: string) => status === 'active' || status === 'waiting',
                        R.always([actionPause, actionDelete]),
                      ],
                      [R.equals('paused'), R.always([actionUnpause, actionDelete])],
                      [R.equals('error'), R.always(errorActions)],
                      [
                        R.equals('complete'),
                        R.always([actionOpen, actionOpenDir, actionRedownload, actionDelete]),
                      ],
                      [R.T, R.always([])],
                    ])(t.status)
              }
            />
          </div>
          <div className="mt-1 flex h-4 items-center gap-2">
            <div
              role="progressbar"
              aria-label={t.fileName + ' 下载进度'}
              aria-valuenow={percent}
              aria-valuetext={progressText}
              className="h-2 flex-1 overflow-hidden rounded-full bg-app-surface-3"
            >
              {percent !== undefined ? (
                <div
                  className={t.status === 'complete' ? 'h-full bg-ant-color-success' : 'h-full bg-ant-color-primary'}
                  style={{ width: percent + '%' }}
                />
              ) : t.status === 'active' && (
                <div className="download-indeterminate h-full w-1/3 rounded-full bg-ant-color-primary" />
              )}
            </div>
            <span className="w-14 text-right text-xs tabular-nums text-app-text-3">
              {progressText}
            </span>
          </div>
          <div className="text-xs text-app-text-4 mt-0.5 flex items-center gap-2">
            {t.downloadSpeed ? (
              <span className="text-ant-color-primary font-medium">{formatSpeed(t.downloadSpeed)}</span>
            ) : null}
            <span>
              {formatSize(completed) || '0 B'}
              {known ? ` / ${formatSize(t.totalSize)}` : ''}
            </span>
          </div>
          <div>
            <StatusText task={t} />
          </div>
        </div>
      </div>
    );
  },
);
