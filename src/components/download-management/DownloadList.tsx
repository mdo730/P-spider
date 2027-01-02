import { dialog } from '@tauri-apps/api';
import { App, Button } from 'antd';
import { useSize } from 'ahooks';
import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { FixedSizeList, type ListChildComponentProps } from 'react-window';
import { DownloadTask } from '../../interfaces/DownloadTask';
import { runQueueAction } from '../../stores/download';
import { acceptsAction, batchLabel, type QueueAction } from '../../utils/download-batches';
import { CreationTasks } from './CreationTasks';
import { DownloadListItem } from './DownloadListItem';
import { QueueScope } from './Tabs';

export interface DownloadListProps {
  filter: (task: DownloadTask) => boolean;
  sort?: (taskA: DownloadTask, taskB: DownloadTask) => number;
  onInScreenTasksChanged?: (tasks: DownloadTask[]) => void;
  batchActions: QueueAction[];
}
const ITEM_CLIENT_HEIGHT = 144;
const actions = { pause: '暂停', resume: '继续', retry: '重试', remove: '移除' };

// 保持行组件的类型稳定，否则每次轮询都会重新挂载整行并重置进度动画。
function DownloadRow({ index, style, data }: ListChildComponentProps<DownloadTask[]>) {
  return (
    <div style={style}>
      <DownloadListItem itemClientHeight={ITEM_CLIENT_HEIGHT} task={data[index]} />
    </div>
  );
}

export const DownloadList: React.FC<DownloadListProps> = ({
  filter,
  sort,
  onInScreenTasksChanged,
  batchActions,
}) => {
  const { tasks: scoped, batch } = useContext(QueueScope);
  const tasks = useMemo(() => {
    const visible = scoped.filter(filter);
    return sort ? visible.sort(sort) : visible;
  }, [scoped, filter, sort]);
  const listRef = useRef<HTMLDivElement>(null);
  const size = useSize(listRef);
  const [range, setRange] = useState([0, 0]);
  const [busy, setBusy] = useState<QueueAction>();
  const { message } = App.useApp();

  // 虚拟列表更换批次、任务或 gid 时，可视索引可能完全没变。
  useEffect(() => {
    onInScreenTasksChanged?.(tasks.slice(range[0], range[1] + 1));
  }, [range, tasks, onInScreenTasksChanged]);
  useEffect(() => () => onInScreenTasksChanged?.([]), [onInScreenTasksChanged]);

  const operate = async (action: QueueAction, selected: DownloadTask[]) => {
    if (busy || !selected.length) return;
    setBusy(action);
    try {
      if (action === 'remove' || action === 'retry') {
        const scope = batch ? batchLabel(selected[0]) : '全部批次';
        const note = action === 'remove' ? '已下载的文件会保留。' : '只重试错误项，站点冷却仍然有效。';
        if (
          !(await dialog.confirm(
            scope + '\n确认' + actions[action] + '当前列表中的 ' + selected.length + ' 项？' + note,
            {
              title: actions[action] + '下载任务',
              okLabel: actions[action],
              cancelLabel: '取消',
            },
          ))
        )
          return;
      }
      const { skipped, failed } = await runQueueAction(action, selected);
      if (failed || skipped) {
        message.warning(
          actions[action] + '操作有 ' + failed + ' 项失败，' + skipped + ' 项因状态变化或提交中跳过',
        );
      } else if (action === 'retry') {
        message.info('已请求重试 ' + selected.length + ' 项，结果请查看队列');
      }
    } catch {
      message.error('操作未全部完成，请检查队列状态');
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden pb-2">
      {onInScreenTasksChanged && <CreationTasks batch={batch} />}
      <div className="flex shrink-0 flex-wrap items-center gap-2 text-sm">
        <span className="mr-auto">
          {batch ? '本批' : '全部批次'} · 当前列表 {tasks.length} 项
        </span>
        {batchActions.map((action) => {
          const selected = tasks.filter((task) => acceptsAction(task, action));
          return (
            <Button
              key={action}
              size="small"
              onClick={() => void operate(action, selected)}
              disabled={!!busy || !selected.length}
              loading={busy === action}
              danger={action === 'remove'}
            >
              {actions[action]} {selected.length} 项
            </Button>
          );
        })}
      </div>
      {onInScreenTasksChanged && tasks.some((task) => task.isMega) && (
        <p className="mt-1 text-xs text-app-text-4">MEGA 不支持暂停或继续，移除记录不会中止传输。</p>
      )}
      <div role="list" className="min-h-0 grow overflow-hidden relative mt-3" ref={listRef}>
        {!tasks.length ? (
          <p role="status" className="py-6 text-center text-sm text-app-text-4">
            {batch ? '本批在此列表中没有任务，可切换状态或查看全部批次。' : '此列表暂无任务'}
          </p>
        ) : (
          <FixedSizeList
            height={size?.height || 1}
            itemCount={tasks.length}
            itemSize={174}
            width="100%"
            itemData={tasks}
            itemKey={(index, data) => data[index].gid}
            onItemsRendered={({ visibleStartIndex, visibleStopIndex }) => {
              setRange([visibleStartIndex, visibleStopIndex]);
            }}
          >
            {DownloadRow}
          </FixedSizeList>
        )}
      </div>
    </div>
  );
};
