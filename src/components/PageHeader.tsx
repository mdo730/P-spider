import React from 'react';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { getSiteGroup, navigationSiteName } from '../constants/navigation';
import { useRouteStore } from '../stores/route';

export const PageHeader: React.FC<{ title?: string }> = ({ title }) => {
  const currentRoute = useRouteStore((state) => state.route);
  const canReturn = useRouteStore((state) => state.history.length > 0);

  if (!currentRoute) return null;
  // 站点名称已在切换条中显示，保留语义标题供辅助技术读取。
  if (!title && getSiteGroup(currentRoute.id)) {
    return <h1 className="sr-only">{navigationSiteName[currentRoute.id] ?? currentRoute.name}</h1>;
  }
  const isPanel = currentRoute.id === 'subscription' || currentRoute.id === 'download-management';

  return (
    <div className="pt-8 pb-4">
      <div className="flex flex-wrap items-center gap-3 border-b border-ant-color-primary pb-4 pr-24">
        {isPanel && canReturn && (
          <Button icon={<ArrowLeftOutlined />} onClick={() => useRouteStore.getState().returnFromPanel()}>
            返回
          </Button>
        )}
        <h1 className="flex min-w-0 items-center font-bold leading-none">
          <span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-2 border-ant-color-primary text-xl text-ant-color-primary">
            {currentRoute.icon}
          </span>
          <span className="ml-3 -translate-y-[0.1rem] text-3xl">{title ?? currentRoute.name}</span>
        </h1>
      </div>
    </div>
  );
};
