import React, { useCallback } from 'react';
import { DownloadList } from './DownloadList';
import { useDownloadStore } from '../../stores/download';
import { DownloadTask } from '../../interfaces/DownloadTask';

const rank: Record<string, number> = { active: 0, paused: 1, waiting: 2 };

export const TabDownloading: React.FC = () => {
  const setAutoSyncIds = useDownloadStore((s) => s.setAutoSyncTaskIds);

  const onInScreenTasksChanged = useCallback(
    (tasks: DownloadTask[]) => {
      // MEGA 任务非 aria2，不参与 tellStatus 轮询
      setAutoSyncIds(tasks.filter((t) => !t.isMega && !t.gid.startsWith('pending-')).map((t) => t.gid));
    },
    [setAutoSyncIds],
  );

  return (
    <DownloadList
      batchActions={['pause', 'resume', 'remove']}
      onInScreenTasksChanged={onInScreenTasksChanged}
      filter={(t) => ['waiting', 'active', 'paused'].includes(t.status)}
      sort={(a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3)}
    />
  );
};
