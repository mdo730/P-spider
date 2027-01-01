import React from 'react';
import { useDownloadStore } from '../../stores/download';
import { Avatar, Button, Tooltip } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import { mediaProxyUrl } from '../../utils/media-proxy';

export const CreationTasks: React.FC<{ batch?: string }> = ({ batch }) => {
  const { creationTasks: all, removeCreationTask } = useDownloadStore((s) => ({
    creationTasks: s.creationTasks,
    removeCreationTask: s.removeCreationTask,
  }));

  const creationTasks = batch ? all.filter((t) => t.id === batch) : all;
  if (creationTasks.length === 0) return null;

  return (
    <section className="shrink-0 bg-app-surface p-2 rounded-md border-[1px] mb-2">
      <h2 className="text-xs">{creationTasks.length} 批创建中 · 暂停只影响已入队文件，取消创建可停止追加</h2>
      <ul className="mt-1 text-sm space-y-2 max-h-[10vh] overflow-y-auto">
        {creationTasks.map((t) => (
          <li className="flex items-center gap-2" key={t.id}>
            <span className="shrink-0 text-xs text-app-text-4">#{t.id.slice(-6)}</span>
            <a
              href={t.creator?.profileUrl ? t.creator.profileUrl : 'javascript:void(0);'}
              target="_blank"
              rel="noreferrer"
              className="flex min-w-0 flex-1 items-center space-x-1 overflow-hidden"
            >
              <Avatar
                size={20}
                src={t.creator.avatar ? mediaProxyUrl(t.creator.avatar) : undefined}
                className="shrink-0"
              />
              <span className="whitespace-nowrap overflow-hidden text-ellipsis">
                {`${t.creator?.name || '未知用户'} ${t.creator?.username ? `@${t.creator.username}` : ''}`}
              </span>
            </a>
            <div className="flex max-w-[72%] items-center space-x-2 text-xs">
              <span className="space-x-2">
                <span>已发送：{t.completeCount}</span>
                {t.skipCount > 0 && (
                  <span>
                    已跳过
                    <Tooltip
                      title={`日期范围过滤 ${t.dateSkippedCount ?? 0} 项，未提交 ${t.skipCount - (t.dateSkippedCount ?? 0)} 项。未提交可能是已在队列中、文件已存在或目标路径冲突。`}
                    >
                      <QuestionCircleOutlined className="ml-1 text-ant-color-primary" />
                    </Tooltip>
                    ：{t.skipCount}
                  </span>
                )}
              </span>
              {t.note && <span title={t.note} className="max-w-28 truncate text-ant-color-warning">{t.note}</span>}
              <Button
                onClick={async () => {
                  removeCreationTask(t.id);
                }}
                size="small"
                danger
              >
                取消创建
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
};
