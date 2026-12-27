import {
  AppstoreOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  InboxOutlined,
  PlusOutlined,
  RightOutlined,
} from '@ant-design/icons';
import { Button, Dropdown, MenuProps } from 'antd';
import clsx from 'clsx';
import React, { useState } from 'react';
import { LauncherDragPayload, LauncherTag } from '../../stores/launcher';

export const LAUNCHER_ALL_ID = 'all';
export const LAUNCHER_UNCLASSIFIED_ID = 'unclassified';

interface Props {
  tags: LauncherTag[];
  selectedId: string;
  onSelect: (id: string) => void;
  counts: {
    all: number;
    unclassified: number;
    byId: Record<string, number>;
  };
  /** 正在拖动的启动项或标签 */
  dragPayload: LauncherDragPayload | null;
  /** 标签拖到某一行的位置提示 */
  tagDropTarget: {
    id: string;
    mode: 'before' | 'after' | 'child';
    invalid?: boolean;
  } | null;
  /** 启动项正悬停在这个标签上 */
  entryOverTagId: string | null;
  /** 标签正悬停在“移到根级”区域 */
  rootDropActive: boolean;
  /** 按下标签行：由页面统一处理 pointer 拖动 */
  onTagPointerDown: (event: React.PointerEvent, tag: LauncherTag) => void;
  onAddRoot: () => void;
  onAddChild: (parent: LauncherTag) => void;
  onRename: (tag: LauncherTag) => void;
  onRemove: (tag: LauncherTag) => void;
  /** 侧栏顶部插槽（启动器库切换器等） */
  header?: React.ReactNode;
}

/** 启动器标签树：层级结构与本地库标签栏一致的视觉风格 */
export const LauncherTagSidebar: React.FC<Props> = ({
  tags,
  selectedId,
  onSelect,
  counts,
  dragPayload,
  tagDropTarget,
  entryOverTagId,
  rootDropActive,
  onTagPointerDown,
  onAddRoot,
  onAddChild,
  onRename,
  onRemove,
  header,
}) => {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderTags = (
    parentId: string | null,
    depth: number,
  ): React.ReactNode =>
    tags
      .filter((t) => t.parentId === parentId)
      .sort((a, b) => a.order - b.order)
      .map((tag) => {
        const children = tags.filter((t) => t.parentId === tag.id);
        const isCollapsed = collapsed.has(tag.id);
        const drop = tagDropTarget?.id === tag.id ? tagDropTarget : null;
        return (
          <li key={tag.id}>
            <TagRow
              tag={tag}
              depth={depth}
              count={counts.byId[tag.id] || 0}
              active={selectedId === tag.id}
              hasChildren={children.length > 0}
              collapsed={isCollapsed}
              dragging={
                dragPayload?.kind === 'tag' && dragPayload.id === tag.id
              }
              dropMode={drop?.mode ?? null}
              dropInvalid={drop?.invalid === true}
              entryOver={entryOverTagId === tag.id}
              onPointerDown={(e) => onTagPointerDown(e, tag)}
              onToggle={() => toggle(tag.id)}
              onSelect={() => onSelect(tag.id)}
              onAddChild={() => onAddChild(tag)}
              onRename={() => onRename(tag)}
              onRemove={() => onRemove(tag)}
            />
            {!isCollapsed && children.length > 0 && (
              <ul>{renderTags(tag.id, depth + 1)}</ul>
            )}
          </li>
        );
      });

  return (
    <aside
      aria-label="标签树"
      data-guide="launcher-tag-sidebar"
      className="w-56 shrink-0 flex flex-col bg-app-surface border-[1px] border-app-border-2 rounded-md overflow-hidden"
    >
      {header}
      <div className="px-3 py-2 border-b-[1px] border-app-border-1 text-xs text-app-text-5">
        标签树
      </div>
      <ul className="flex-1 overflow-y-auto py-2">
        <li>
          <PseudoItem
            id={LAUNCHER_ALL_ID}
            active={selectedId === LAUNCHER_ALL_ID}
            icon={<AppstoreOutlined />}
            name="全部"
            count={counts.all}
            onClick={() => onSelect(LAUNCHER_ALL_ID)}
          />
        </li>
        <li>
          <PseudoItem
            id={LAUNCHER_UNCLASSIFIED_ID}
            active={selectedId === LAUNCHER_UNCLASSIFIED_ID}
            icon={<InboxOutlined />}
            name="未打标签"
            count={counts.unclassified}
            onClick={() => onSelect(LAUNCHER_UNCLASSIFIED_ID)}
          />
        </li>
        <li className="px-3 pt-3 pb-1 text-xs text-app-text-5">自定义标签</li>
        {tags.some((t) => t.parentId === null) ? (
          renderTags(null, 0)
        ) : (
          <li className="px-3 py-1 text-xs text-app-text-6">暂无标签</li>
        )}
        {dragPayload?.kind === 'tag' && (
          <li
            data-launcher-root-drop
            className={clsx(
              'mx-2 mt-2 rounded border border-dashed px-2 py-1.5 text-center text-xs',
              rootDropActive
                ? 'border-ant-color-primary bg-ant-color-primary-bg text-ant-color-primary'
                : 'border-app-border-2 text-app-text-5',
            )}
          >
            拖到这里移到根级
          </li>
        )}
      </ul>
      <div className="p-3 border-t-[1px] border-app-border-1">
        <Button block icon={<PlusOutlined />} onClick={onAddRoot}>
          新建标签
        </Button>
      </div>
    </aside>
  );
};

interface TagRowProps {
  tag: LauncherTag;
  depth: number;
  count: number;
  active: boolean;
  hasChildren: boolean;
  collapsed: boolean;
  dragging: boolean;
  dropMode: 'before' | 'after' | 'child' | null;
  dropInvalid: boolean;
  entryOver: boolean;
  onPointerDown: React.PointerEventHandler<HTMLDivElement>;
  onToggle: () => void;
  onSelect: () => void;
  onAddChild: () => void;
  onRename: () => void;
  onRemove: () => void;
}

const TagRow: React.FC<TagRowProps> = ({
  tag,
  depth,
  count,
  active,
  hasChildren,
  collapsed,
  dragging,
  dropMode,
  dropInvalid,
  entryOver,
  onPointerDown,
  onToggle,
  onSelect,
  onAddChild,
  onRename,
  onRemove,
}) => {
  const menu: MenuProps = {
    items: [
      { key: 'child', label: '新建子标签', icon: <PlusOutlined /> },
      { key: 'rename', label: '重命名', icon: <EditOutlined /> },
      {
        key: 'delete',
        label: '删除',
        icon: <DeleteOutlined />,
        danger: true,
      },
    ],
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (key === 'child') onAddChild();
      if (key === 'rename') onRename();
      if (key === 'delete') onRemove();
    },
  };

  return (
    <div
      role="button"
      tabIndex={0}
      data-launcher-tag-id={tag.id}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onSelect();
      }}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        onPointerDown(e);
      }}
      style={{ paddingLeft: 12 + depth * 14 }}
      className={clsx(
        'group relative w-full flex items-center pr-2 py-2 text-sm transition-colors cursor-grab select-none active:cursor-grabbing',
        dragging && 'opacity-40',
        dropInvalid
          ? 'bg-red-50 text-red-500 ring-1 ring-inset ring-red-300'
          : dropMode === 'child' || entryOver
            ? 'bg-ant-color-primary-bg text-ant-color-primary ring-1 ring-inset ring-ant-color-primary'
            : active
              ? 'bg-ant-color-primary-bg text-ant-color-primary'
              : 'hover:bg-app-hover text-app-text-2',
      )}
    >
      {(dropMode === 'before' || dropMode === 'after') && (
        <span
          className="pointer-events-none absolute left-1 right-1 h-0.5 rounded bg-ant-color-primary"
          style={dropMode === 'before' ? { top: 0 } : { bottom: 0 }}
        />
      )}
      <button
        type="button"
        aria-label={collapsed ? '展开' : '折叠'}
        className={clsx(
          'mr-1 flex h-4 w-4 shrink-0 items-center justify-center text-[10px]',
          hasChildren ? 'text-app-text-5 hover:text-app-text-2' : 'invisible',
        )}
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
      >
        {collapsed ? <RightOutlined /> : <DownOutlined />}
      </button>
      <span className="flex-1 truncate text-left" title={tag.name}>
        {tag.name}
      </span>
      <span className="ml-1 text-xs text-app-text-5">{count}</span>
      <Dropdown trigger={['click']} menu={menu}>
        <button
          type="button"
          aria-label="标签操作"
          className="ml-1 px-1 text-app-text-5 opacity-0 group-hover:opacity-100"
          onClick={(e) => e.stopPropagation()}
        >
          ⋯
        </button>
      </Dropdown>
    </div>
  );
};

interface PseudoItemProps {
  id: string;
  active: boolean;
  icon: React.ReactNode;
  name: string;
  count: number;
  onClick: () => void;
}

const PseudoItem: React.FC<PseudoItemProps> = ({
  id,
  active,
  icon,
  name,
  count,
  onClick,
}) => (
  <button
    data-launcher-tag-id={id}
    onClick={onClick}
    className={clsx(
      'w-full flex items-center px-3 py-2 text-sm transition-colors',
      active
        ? 'bg-ant-color-primary-bg text-ant-color-primary'
        : 'hover:bg-app-hover text-app-text-2',
    )}
  >
    <span className="mr-2 text-app-text-5">{icon}</span>
    <span className="flex-1 text-left truncate">{name}</span>
    <span className="text-xs text-app-text-5 ml-1">{count}</span>
  </button>
);
