import React from 'react';
import {
  CopyOutlined,
  DownloadOutlined,
  FolderOpenOutlined,
  LinkOutlined,
  PictureOutlined,
  ScissorOutlined,
  TagsOutlined,
} from '@ant-design/icons';

/**
 * 真机引导里的示例界面：
 * 右键菜单用真实数据不好演示（新用户没有图片，真实弹层也容易被覆盖），
 * 这里用一张示例图 + 示例右键菜单来高亮讲解。
 */
export type GuideDemoKind = 'timeline-context-menu';

const DemoBadge: React.FC = () => (
  <span className="rounded-full bg-app-surface-2 px-2 py-0.5 text-[10px] text-app-text-5">
    示例
  </span>
);

const ContextMenuRow: React.FC<{
  icon: React.ReactNode;
  label: React.ReactNode;
  highlight?: boolean;
}> = ({ icon, label, highlight }) => (
  <div
    className={`flex items-center gap-2 rounded px-2 py-1.5 text-xs ${
      highlight
        ? 'bg-app-surface-2 font-medium text-ant-color-primary'
        : 'text-app-text-2'
    }`}
  >
    <span className="text-app-text-4">{icon}</span>
    <span>{label}</span>
  </div>
);

const TimelineContextMenuDemo: React.FC = () => (
  <div className="flex items-start gap-4">
    <div className="relative h-[196px] w-[176px] overflow-hidden rounded-lg border border-app-border-2 bg-gradient-to-br from-sky-300 via-indigo-300 to-pink-300 shadow-2xl">
      <div className="flex h-full w-full items-center justify-center">
        <PictureOutlined className="text-4xl text-white/85" />
      </div>
      <span className="absolute left-2 top-2 rounded bg-black/45 px-1.5 py-0.5 text-[10px] text-white">
        示例图片 · 在此右键
      </span>
    </div>
    <div
      className="rounded-xl border border-app-border-2 bg-app-surface shadow-2xl"
      style={{ width: 236 }}
    >
      <div className="relative p-1.5">
        <DemoBadge />
        <div className="mt-1 space-y-0.5">
          <ContextMenuRow icon={<CopyOutlined />} label="复制图像" />
          <ContextMenuRow
            icon={<ScissorOutlined />}
            label="复制切割图像（4 条）"
            highlight
          />
          <ContextMenuRow
            icon={<TagsOutlined />}
            label="WD14 识别标签"
            highlight
          />
          <div className="my-1 h-px bg-app-border-1" />
          <ContextMenuRow
            icon={<FolderOpenOutlined />}
            label="打开本地储存位置"
          />
          <ContextMenuRow icon={<LinkOutlined />} label="打开原网页" />
          <ContextMenuRow icon={<CopyOutlined />} label="复制原网页" />
          <div className="my-1 h-px bg-app-border-1" />
          <ContextMenuRow
            icon={<DownloadOutlined />}
            label="保存到本地（未下载时）"
          />
        </div>
      </div>
    </div>
  </div>
);

export const GuideDemo: React.FC<{ kind: GuideDemoKind }> = ({ kind }) => {
  if (kind === 'timeline-context-menu') return <TimelineContextMenuDemo />;
  return null;
};
