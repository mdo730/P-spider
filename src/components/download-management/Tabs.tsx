import React, { useEffect, useMemo, useState } from 'react';
import { Button, Select } from 'antd';
import { batchLabel, groupDownloads } from '../../utils/download-batches';
import { useAgentSnapshotContext } from '../../hooks/useAgentSnapshotContext';
import { useDownloadStore } from '../../stores/download';
import clsx from 'clsx';
import { AriaStatus } from '../../utils/aria2';
import * as R from 'ramda';
import { DownloadTask } from '../../interfaces/DownloadTask';

export interface Tab {
  name: string;
  children: React.ReactNode;
  countStatus: AriaStatus[];
}

export interface TabsProps {
  tabs: Tab[];
}

export const QueueScope = React.createContext<{ tasks: DownloadTask[]; batch?: string }>({ tasks: [] });
const empty: DownloadTask[] = [];

export const Tabs: React.FC<TabsProps> = ({ tabs }) => {
  const { currentTab, setCurrentTab, downloadTasks } = useDownloadStore((s) => ({
    currentTab: s.currentTab,
    setCurrentTab: s.setCurrentTab,
    downloadTasks: s.downloadTasks,
  }));

  useEffect(() => {
    if (!currentTab) {
      setCurrentTab(tabs[0].name);
    }
  }, [currentTab, tabs]);

  const currentTabChildren = tabs.find((tab) => tab.name === currentTab)?.children;

  const [batch, setBatch] = useState<string>();
  useAgentSnapshotContext('download-management', 'queueFilter', { batch });
  const groups = useMemo(() => groupDownloads(downloadTasks), [downloadTasks]);
  const options = useMemo(
    () =>
      Array.from(groups, ([value, items]) => ({
        value,
        label: batchLabel(items[0]) + ' · ' + items.length + ' 项',
      })).reverse(),
    [groups],
  );
  // 最后一项移出后保持空范围，不能把下一次操作自动扩大到整个队列。
  const tasks = batch ? groups.get(batch) ?? empty : downloadTasks;

  return (
    <div className="h-full flex flex-col">
      <ul data-guide="download-tabs" role="tablist" className="flex space-x-6">
        {tabs.map((tab) => (
          <li key={tab.name}>
            <div className="relative">
              {tab.name === currentTab && (
                <div className="absolute w-full h-[3px] rounded-full bg-ant-color-primary left-0 -bottom-0.5" />
              )}
              <button
                aria-selected={tab.name === currentTab}
                role="tab"
                onClick={() => setCurrentTab(tab.name)}
                className={clsx(
                  'bg-transparent text-xl relative transition-colors hover:text-ant-color-primary',
                  tab.name === currentTab && 'font-bold !text-app-text-1',
                )}
              >
                {tab.name}
                <span>({R.count<DownloadTask>((t) => tab.countStatus.includes(t.status))(tasks)})</span>
              </button>
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex shrink-0 items-center gap-2 text-sm">
        <label htmlFor="queue-batches">下载批次</label>
        <Select
          id="queue-batches"
          className="min-w-0 flex-1"
          showSearch
          optionFilterProp="label"
          placeholder={`全部批次（${groups.size}）· 搜索作者、时间或编号`}
          notFoundContent="没有匹配的批次"
          value={batch}
          options={
            batch && !groups.has(batch) ? [{ value: batch, label: '本批已清空' }, ...options] : options
          }
          onChange={setBatch}
        />
        {batch && <Button onClick={() => setBatch(undefined)}>查看全部</Button>}
      </div>
      <div role="tabpanel" aria-label={currentTab} className="mt-2 min-h-0 grow relative overflow-hidden">
        <QueueScope.Provider value={{ tasks, batch }} key={batch ?? 'all'}>
          {currentTabChildren}
        </QueueScope.Provider>
      </div>
    </div>
  );
};
