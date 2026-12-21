import {
  CloseOutlined,
  LeftOutlined,
  MoreOutlined,
  PlusOutlined,
  RightOutlined,
  TagOutlined,
} from '@ant-design/icons';
import {
  Button,
  Checkbox,
  Dropdown,
  Input,
  MenuProps,
  Popover,
  Tag,
} from 'antd';
import React, { useMemo, useState } from 'react';
import {
  EMPTY_CATEGORIES,
  LibraryCategory,
  categorySiblings,
  useLibraryStore,
} from '../../stores/library';

interface Props {
  rootId: string;
  folderName: string;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
}

interface CategoryChecklistProps {
  categories: LibraryCategory[];
  selected: string[];
  onToggle: (id: string) => void;
  parentId?: string | null;
  depth?: number;
}

const CategoryChecklist: React.FC<CategoryChecklistProps> = ({
  categories,
  selected,
  onToggle,
  parentId = null,
  depth = 0,
}) => (
  <>
    {categorySiblings(categories, parentId).map((category) => {
      const hasChildren = categories.some((c) => c.parentId === category.id);
      return (
        <div key={category.id}>
          <label
            className="flex items-center gap-2 rounded px-1 py-1 hover:bg-app-hover"
            style={{ paddingLeft: 4 + depth * 14 }}
          >
            <Checkbox
              checked={selected.includes(category.id)}
              onChange={() => onToggle(category.id)}
            />
            <span className="truncate text-sm" title={category.name}>
              {category.name}
            </span>
          </label>
          {hasChildren && (
            <CategoryChecklist
              categories={categories}
              selected={selected}
              onToggle={onToggle}
              parentId={category.id}
              depth={depth + 1}
            />
          )}
        </div>
      );
    })}
  </>
);

const MAX_VISIBLE_TAGS = 4;

/** 文件夹详情页顶部（紧凑一行）：上一个/下一个 + 名称 + 标签（就地编辑） */
export const FolderInfoBar: React.FC<Props> = ({
  rootId,
  folderName,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
}) => {
  const categories = useLibraryStore(
    (s) => s.categoriesByRoot[rootId] ?? EMPTY_CATEGORIES,
  );
  const coverOverride = useLibraryStore(
    (s) => s.coversByRoot[rootId]?.[folderName],
  );
  const addCategory = useLibraryStore((s) => s.addCategory);
  const addFolderToCategory = useLibraryStore((s) => s.addFolderToCategory);
  const removeFolderFromCategory = useLibraryStore(
    (s) => s.removeFolderFromCategory,
  );
  const clearFolderCategories = useLibraryStore((s) => s.clearFolderCategories);
  const setFolderCover = useLibraryStore((s) => s.setFolderCover);

  const [tagOpen, setTagOpen] = useState(false);
  const [newTag, setNewTag] = useState('');

  const categoryIds = useMemo(
    () =>
      categories.filter((c) => c.folders.includes(folderName)).map((c) => c.id),
    [categories, folderName],
  );
  const visibleTagIds = categoryIds.slice(0, MAX_VISIBLE_TAGS);
  const hiddenCount = categoryIds.length - visibleTagIds.length;

  const toggle = (id: string) => {
    if (categoryIds.includes(id)) {
      removeFolderFromCategory(rootId, folderName, id);
    } else {
      addFolderToCategory(rootId, folderName, id);
    }
  };

  const createAndAdd = () => {
    const name = newTag.trim();
    if (!name) return;
    const id = addCategory(rootId, name);
    addFolderToCategory(rootId, folderName, id);
    setNewTag('');
  };

  const tagContent = (
    <div className="w-64">
      <div className="mb-2 text-xs text-app-text-5">勾选标签（可多选）</div>
      <div className="max-h-64 overflow-y-auto pr-1">
        {categories.length === 0 ? (
          <div className="py-2 text-xs text-app-text-6">还没有标签</div>
        ) : (
          <CategoryChecklist
            categories={categories}
            selected={categoryIds}
            onToggle={toggle}
          />
        )}
      </div>
      <div className="mt-2 flex items-center gap-1 border-t border-app-border-1 pt-2">
        <Input
          size="small"
          value={newTag}
          placeholder="新建标签并添加…"
          onChange={(e) => setNewTag(e.target.value)}
          onPressEnter={createAndAdd}
        />
        <Button
          size="small"
          type="primary"
          icon={<PlusOutlined />}
          onClick={createAndAdd}
        />
      </div>
      {categoryIds.length > 0 && (
        <Button
          size="small"
          type="link"
          danger
          className="mt-1 !px-0"
          onClick={() => clearFolderCategories(rootId, folderName)}
        >
          清空该文件夹标签
        </Button>
      )}
    </div>
  );

  const moreMenu: MenuProps = {
    items: [
      {
        key: 'resetCover',
        label: '恢复默认封面',
        onClick: () => setFolderCover(rootId, folderName, null),
      },
    ],
  };

  return (
    <div className="mb-2 flex h-9 items-center gap-1 rounded-md border-[1px] border-app-border-1 bg-app-surface px-1.5">
      <Button
        size="small"
        type="text"
        icon={<LeftOutlined />}
        disabled={!hasPrev}
        title="上一个文件夹"
        onClick={onPrev}
      />
      <span
        className="max-w-[15rem] shrink-0 truncate text-sm font-medium text-app-text-2"
        title={folderName}
      >
        {folderName}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        {categoryIds.length === 0 ? (
          <span className="shrink-0 text-xs text-app-text-6">暂无标签</span>
        ) : (
          visibleTagIds.map((id) => {
            const category = categories.find((c) => c.id === id);
            if (!category) return null;
            return (
              <Tag
                key={id}
                className="!m-0 shrink-0"
                closeIcon={<CloseOutlined />}
                onClose={(e) => {
                  e.preventDefault();
                  removeFolderFromCategory(rootId, folderName, id);
                }}
              >
                {category.name}
              </Tag>
            );
          })
        )}
        {hiddenCount > 0 && (
          <Tag
            className="!m-0 shrink-0 cursor-pointer"
            onClick={() => setTagOpen(true)}
          >
            +{hiddenCount}
          </Tag>
        )}
        <Popover
          open={tagOpen}
          onOpenChange={setTagOpen}
          trigger="click"
          placement="bottomLeft"
          content={tagContent}
        >
          <Button
            size="small"
            type="text"
            className="shrink-0"
            icon={<TagOutlined />}
          >
            标签
          </Button>
        </Popover>
      </div>
      {coverOverride && (
        <Dropdown trigger={['click']} menu={moreMenu}>
          <Button
            size="small"
            type="text"
            icon={<MoreOutlined />}
            title="更多"
          />
        </Dropdown>
      )}
      <Button
        size="small"
        type="text"
        icon={<RightOutlined />}
        disabled={!hasNext}
        title="下一个文件夹"
        onClick={onNext}
      />
    </div>
  );
};
