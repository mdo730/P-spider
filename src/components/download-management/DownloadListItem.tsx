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
import { App, Avatar, Progress } from 'antd';
import * as R from 'ramda';
import React from 'react';
import { DownloadTask } from '../../interfaces/DownloadTask';
import { useDownloadStore } from '../../stores/download';
import { showInFolder } from '../../utils/shell';
import { mediaProxyUrl } from '../../utils/media-proxy';
import { StatusText } from './StatusText';
import { TaskAction, TaskActions } from './TaskActions';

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
  itemGap: number;
}

export const DownloadListItem: React.FC<DownloadListItemProps> = React.memo(
  ({ task: t, itemClientHeight }) => {
    const { message } = App.useApp();
    const {
      removeDownloadTask,
      pauseDownloadTask,
      unpauseDownloadTask,
      redownloadTask,
      stopAutoRetryTask,
    } = useDownloadStore((s) => ({
      removeDownloadTask: s.removeDownloadTask,
      pauseDownloadTask: s.pauseDownloadTask,
      unpauseDownloadTask: s.unpauseDownloadTask,
      batchRemoveDownloadTasks: s.batchRemoveDownloadTasks,
      redownloadTask: s.redownloadTask,
      batchRedownloadTask: s.batchRedownloadTask,
      stopAutoRetryTask: s.stopAutoRetryTask,
    }));
    const actionRedownload: TaskAction = {
      name: '重新下载',
      onClick: async () => {
        try {
          await redownloadTask(t.gid);
          const still = useDownloadStore
            .getState()
            .downloadTasks.find((x) => x.gid === t.gid);
          if (
            still &&
            still.status === 'error' &&
            (still.nextRetryAt ?? 0) > Date.now()
          ) {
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
        await pauseDownloadTask(t.gid);
      },
      icon: <PauseOutlined />,
      primary: true,
    };

    const actionUnpause: TaskAction = {
      name: '继续',
      onClick: async () => {
        await unpauseDownloadTask(t.gid);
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

    const errorActions: TaskAction[] = [
      actionRedownload,
      ...(!t.autoRetryDisabled &&
      ((t.ariaRetryCountRemains ?? 0) > 0 || !!t.retryingAt)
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
          {t.media.thumbUrl ? (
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
        <div className="ml-4 overflow-hidden pr-4 w-full h-full">
          <p
            title={t.fileName}
            className="text-ellipsis overflow-hidden whitespace-nowrap font-bold mt-2"
          >
            {t.fileName}
          </p>
          <a
            href={t.post.creator?.profileUrl || 'javascript:void(0);'}
            title={`跳转到 ${t.post.creator?.name || t.post.creator?.username || '未知用户'} 的主页`}
            target="_blank"
            rel="noreferrer"
            className="text-xs flex items-center space-x-1 w-fit text-ant-color-text-secondary bg-app-surface-2 p-1 rounded-full pr-2 overflow-hidden"
          >
            <Avatar
              src={
                t.post.creator?.avatar
                  ? mediaProxyUrl(t.post.creator.avatar)
                  : undefined
              }
              size={20}
            />
            <span>{t.post.creator?.name || '未知用户'}</span>
            {t.post.creator?.username && (
              <span>@{t.post.creator.username}</span>
            )}
          </a>
          <div className="mt-2">
            <TaskActions
              actions={
                t.isMega
                  ? R.cond([
                      [R.equals('active'), R.always([actionDelete])],
                      [
                        R.equals('error'),
                        R.always([actionRedownload, actionDelete]),
                      ],
                      [
                        R.equals('complete'),
                        R.always([actionOpen, actionOpenDir, actionDelete]),
                      ],
                      [R.T, R.always([])],
                    ])(t.status)
                  : R.cond([
                      [
                        R.equals('active'),
                        R.always([actionPause, actionDelete]),
                      ],
                      [
                        R.equals('paused'),
                        R.always([actionUnpause, actionDelete]),
                      ],
                      [R.equals('error'), R.always(errorActions)],
                      [
                        R.equals('complete'),
                        R.always([
                          actionOpen,
                          actionOpenDir,
                          actionRedownload,
                          actionDelete,
                        ]),
                      ],
                      [R.T, R.always([])],
                    ])(t.status)
              }
            />
          </div>
          <div className="mt-0">
            <Progress
              percent={
                t.totalSize && t.totalSize !== Infinity
                  ? Math.round((t.completeSize / t.totalSize) * 100)
                  : t.status === 'complete'
                    ? 100
                    : 0
              }
              className="mb-0 mr-0"
            />
          </div>
          <div className="text-xs text-app-text-4 mt-0.5 flex items-center gap-2">
            {t.downloadSpeed ? (
              <span className="text-ant-color-primary font-medium">
                {formatSpeed(t.downloadSpeed)}
              </span>
            ) : null}
            <span>
              {formatSize(t.completeSize)}
              {t.totalSize && t.totalSize !== Infinity
                ? ` / ${formatSize(t.totalSize)}`
                : ''}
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
