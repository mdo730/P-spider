import React, { useMemo, useState } from 'react';
import {
  App,
  Button,
  Checkbox,
  Dropdown,
  Image,
  Input,
  Popover,
  Select,
  Tag,
} from 'antd';
import {
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  EyeOutlined,
  FolderOpenOutlined,
  LeftOutlined,
  ReloadOutlined,
  RightOutlined,
  ScissorOutlined,
  SettingOutlined,
  TagOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { LibraryRootFolder } from '../../utils/library';
import { LibraryCategory, categoryPath } from '../../stores/library';
import { useSettingsStore } from '../../stores/settings';
import {
  VisionFilterPanel,
  VisionGroup,
} from './VisionFilterPanel';

/** 示例图片：内联 SVG data URL，不依赖磁盘与网络 */
export function sampleLibraryImage(
  label: string,
  from: string,
  to: string,
  width = 320,
  height = 320,
): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="${from}"/><stop offset="100%" stop-color="${to}"/>` +
    `</linearGradient></defs>` +
    `<rect width="${width}" height="${height}" fill="url(#g)"/>` +
    `<circle cx="${width / 2}" cy="${height / 2 - 26}" r="30" fill="rgba(255,255,255,0.28)"/>` +
    `<path d="M${width / 2 - 36} ${height / 2 + 24}h72" stroke="rgba(255,255,255,0.5)" stroke-width="6" stroke-linecap="round"/>` +
    `<text x="${width / 2}" y="${height / 2 + 66}" text-anchor="middle" font-family="sans-serif" font-size="22" fill="rgba(255,255,255,0.92)">${label}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** 示例多级标签：手办 > 比例手办 / 景品 */
export const SAMPLE_LIBRARY_CATEGORIES: LibraryCategory[] = [
  {
    id: 'sample-cat-figure',
    name: '手办',
    parentId: null,
    order: -10,
    folders: [],
  },
  {
    id: 'sample-cat-scale',
    name: '比例手办',
    parentId: 'sample-cat-figure',
    order: 0,
    folders: ['示例画师A'],
  },
  {
    id: 'sample-cat-prize',
    name: '景品',
    parentId: 'sample-cat-figure',
    order: 1,
    folders: ['示例画师B'],
  },
];

export const SAMPLE_LIBRARY_FOLDERS: LibraryRootFolder[] = [
  {
    name: '示例画师A',
    path: 'sample://library/folder-a',
    mediaCount: 6,
    coverPath: sampleLibraryImage('示例封面 A', '#7dd3fc', '#4f46e5'),
    coverKind: 'image',
    platform: 'twitter',
    sample: true,
    sampleCategoryIds: ['sample-cat-scale'],
    sampleTagNames: ['手办 / 比例手办'],
    sampleRecognized: true,
    mtime: Date.now() - 20 * 60 * 1000,
  },
  {
    name: '示例画师B',
    path: 'sample://library/folder-b',
    mediaCount: 4,
    coverPath: sampleLibraryImage('示例封面 B', '#fda4af', '#db2777'),
    coverKind: 'image',
    platform: 'pixiv',
    sample: true,
    sampleCategoryIds: ['sample-cat-prize'],
    sampleTagNames: ['手办 / 景品'],
    sampleRecognized: true,
    mtime: Date.now() - 2 * 60 * 60 * 1000,
  },
  {
    name: '示例画师C',
    path: 'sample://library/folder-c',
    mediaCount: 3,
    coverPath: sampleLibraryImage('示例封面 C', '#86efac', '#0f766e'),
    coverKind: 'image',
    platform: 'pawchive',
    sample: true,
    sampleCategoryIds: [],
    sampleTagNames: [],
    sampleRecognized: false,
    mtime: Date.now() - 5 * 60 * 60 * 1000,
  },
];

interface SampleVisualTag {
  cat: string;
  zh: string;
}

interface SampleFile {
  name: string;
  src: string;
  tags: SampleVisualTag[];
}

const makeFile = (
  folder: string,
  index: number,
  tags: SampleVisualTag[],
  from: string,
  to: string,
): SampleFile => ({
  name: `sample_${folder}_${String(index + 1).padStart(3, '0')}.jpg`,
  src: sampleLibraryImage(`示例图片 ${index + 1}`, from, to, 480, 480),
  tags,
});

const SAMPLE_FILES: Record<string, SampleFile[]> = {
  'sample://library/folder-a': [
    makeFile('a', 0, [
      { cat: '体型', zh: '苗条' },
      { cat: '服装', zh: '连衣裙' },
      { cat: '姿势', zh: '站姿' },
    ], '#7dd3fc', '#4f46e5'),
    makeFile('a', 1, [
      { cat: '发型', zh: '长发' },
      { cat: '服装', zh: '制服' },
      { cat: '构图', zh: '全身' },
    ], '#fda4af', '#db2777'),
    makeFile('a', 2, [
      { cat: '体型', zh: '苗条' },
      { cat: '发型', zh: '长发' },
      { cat: '元素', zh: '花朵' },
    ], '#a7f3d0', '#0f766e'),
    makeFile('a', 3, [
      { cat: '服装', zh: '泳装' },
      { cat: '姿势', zh: '坐姿' },
      { cat: 'R18', zh: 'R18' },
    ], '#fde68a', '#d97706'),
    makeFile('a', 4, [
      { cat: '道具', zh: '伞' },
      { cat: '配饰', zh: '帽子' },
      { cat: '图类', zh: '插画' },
    ], '#c4b5fd', '#7c3aed'),
    makeFile('a', 5, [
      { cat: '姿势', zh: '站姿' },
      { cat: '构图', zh: '半身' },
    ], '#94a3b8', '#1e293b'),
  ],
  'sample://library/folder-b': [
    makeFile('b', 0, [
      { cat: '体型', zh: '苗条' },
      { cat: '服装', zh: '和服' },
    ], '#fbcfe8', '#a855f7'),
    makeFile('b', 1, [
      { cat: '发型', zh: '短发' },
      { cat: '构图', zh: '全身' },
    ], '#bfdbfe', '#2563eb'),
    makeFile('b', 2, [
      { cat: '服装', zh: '连衣裙' },
      { cat: '姿势', zh: '站姿' },
    ], '#fecaca', '#ef4444'),
    makeFile('b', 3, [
      { cat: '元素', zh: '花朵' },
      { cat: '图类', zh: '插画' },
    ], '#bbf7d0', '#16a34a'),
  ],
  'sample://library/folder-c': [
    makeFile('c', 0, [{ cat: '姿势', zh: '站姿' }], '#fef3c7', '#f59e0b'),
    makeFile('c', 1, [{ cat: '构图', zh: '半身' }], '#e0e7ff', '#4338ca'),
    makeFile('c', 2, [{ cat: '图类', zh: '插画' }], '#fae8ff', '#c026d3'),
  ],
};

const CAT_ORDER = [
  '体型',
  '服装',
  '发型',
  '姿势',
  '构图',
  '元素',
  '道具',
  '配饰',
  '内容',
  '图类',
  'R18',
];

interface Props {
  folder: LibraryRootFolder;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
}

/** 示例文件夹详情：模拟真实的文件夹详情页（可视化 + 视觉筛选 + 多选 + 右键菜单） */
export const SampleFolderDetail: React.FC<Props> = ({
  folder,
  hasPrev,
  hasNext,
  onPrev,
  onNext,
}) => {
  const { message } = App.useApp();
  const files = SAMPLE_FILES[folder.path] || [];
  const splitParts = useSettingsStore((s) => s.split.parts);
  const [tagIds, setTagIds] = useState<string[]>(
    folder.sampleCategoryIds || [],
  );
  const [extraTags, setExtraTags] = useState<string[]>([]);
  const [tagOpen, setTagOpen] = useState(false);
  const [newTag, setNewTag] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [visionOpen, setVisionOpen] = useState(false);
  const [visionSelected, setVisionSelected] = useState<string[]>([]);
  const [visionRule, setVisionRule] = useState<'or' | 'and'>('or');

  const demoMsg = () =>
    message.info('这是示例文件夹，仅用于演示；下载真实内容后可在这里操作');

  const toggleTagId = (id: string) => {
    setTagIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };
  const addExtraTag = () => {
    const v = newTag.trim();
    if (!v) return;
    setExtraTags((prev) => (prev.includes(v) ? prev : [...prev, v]));
    setNewTag('');
    setTagOpen(false);
  };

  const groups: VisionGroup[] = useMemo(() => {
    const map = new Map<string, Map<string, number>>();
    for (const f of files) {
      for (const t of f.tags) {
        if (!map.has(t.cat)) map.set(t.cat, new Map());
        const m = map.get(t.cat)!;
        m.set(t.zh, (m.get(t.zh) || 0) + 1);
      }
    }
    return [...map.entries()]
      .sort(
        (a, b) => CAT_ORDER.indexOf(a[0]) - CAT_ORDER.indexOf(b[0]),
      )
      .map(([cat, m]) => [
        cat,
        [...m.entries()].map(([zh, count]) => ({ cat, zh, count })),
      ]);
  }, [files]);

  const filtered = useMemo(() => {
    if (visionSelected.length === 0) return files;
    return files.filter((f) => {
      const keys = f.tags.map((t) => `${t.cat}|${t.zh}`);
      return visionRule === 'or'
        ? visionSelected.some((k) => keys.includes(k))
        : visionSelected.every((k) => keys.includes(k));
    });
  }, [files, visionSelected, visionRule]);

  const toggleVision = (key: string) =>
    setVisionSelected((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );

  const visibleSelectedCount = filtered.filter((f) =>
    selected.has(f.name),
  ).length;

  const tagPopover = (
    <div className="w-64">
      <div className="mb-2 text-xs text-app-text-5">勾选标签（可多选）</div>
      <div className="space-y-1">
        {SAMPLE_LIBRARY_CATEGORIES.filter((c) => c.parentId === null).map(
          (parent) => (
            <div key={parent.id}>
              <label className="flex items-center gap-2 rounded px-1 py-1 hover:bg-app-hover">
                <Checkbox
                  checked={tagIds.includes(parent.id)}
                  onChange={() => toggleTagId(parent.id)}
                />
                <span className="text-sm">{parent.name}</span>
              </label>
              {SAMPLE_LIBRARY_CATEGORIES.filter(
                (c) => c.parentId === parent.id,
              ).map((child) => (
                <label
                  key={child.id}
                  className="flex items-center gap-2 rounded px-1 py-1 pl-5 hover:bg-app-hover"
                >
                  <Checkbox
                    checked={tagIds.includes(child.id)}
                    onChange={() => toggleTagId(child.id)}
                  />
                  <span className="text-sm">{child.name}</span>
                </label>
              ))}
            </div>
          ),
        )}
      </div>
      <div className="mt-2 flex items-center gap-1 border-t border-app-border-1 pt-2">
        <Input
          size="small"
          value={newTag}
          placeholder="新建标签并添加…"
          onChange={(e) => setNewTag(e.target.value)}
          onPressEnter={addExtraTag}
        />
        <Button size="small" type="primary" onClick={addExtraTag}>
          添加
        </Button>
      </div>
      {(tagIds.length > 0 || extraTags.length > 0) && (
        <Button
          size="small"
          type="link"
          danger
          className="mt-1 !px-0"
          onClick={() => {
            setTagIds([]);
            setExtraTags([]);
          }}
        >
          清空该文件夹标签
        </Button>
      )}
    </div>
  );

  const fileMenu = {
    items: [
      { key: 'copy', label: '复制图像', icon: <CopyOutlined /> },
      {
        key: 'split',
        label: `复制切割图像（${splitParts} 条）`,
        icon: <ScissorOutlined />,
      },
      { key: 'wd14', label: 'WD14 识别标签', icon: <TagOutlined /> },
      { key: 'editVisual', label: '编辑视觉标签', icon: <EditOutlined /> },
      { type: 'divider' as const },
      { key: 'reveal', label: '在资源管理器中打开', icon: <FolderOpenOutlined /> },
      { key: 'openRaw', label: '打开原图', icon: <DownloadOutlined /> },
      { key: 'cover', label: '设为文件夹缩略图' },
      { type: 'divider' as const },
      { key: 'delete', label: '删除文件', icon: <DeleteOutlined />, danger: true },
    ],
    onClick: () => demoMsg(),
  };

  return (
    <div
      data-guide="library-sample-detail"
      className="flex flex-col h-full"
    >
      <div
        data-guide="library-sample-info"
        className="mb-2 flex h-9 items-center gap-1 rounded-md border-[1px] border-app-border-1 bg-app-surface px-1.5"
      >
        <Button
          size="small"
          type="text"
          icon={<LeftOutlined />}
          disabled={!hasPrev}
          title="上一个文件夹"
          onClick={onPrev}
        />
        <span className="max-w-[15rem] shrink-0 truncate text-sm font-medium text-app-text-2">
          {folder.name}
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          {tagIds.length === 0 && extraTags.length === 0 ? (
            <span className="shrink-0 text-xs text-app-text-6">暂无标签</span>
          ) : (
            <>
              {tagIds.slice(0, 4).map((id) => (
                <Tag
                  key={id}
                  className="!m-0 shrink-0"
                  closable
                  onClose={(e) => {
                    e.preventDefault();
                    toggleTagId(id);
                  }}
                >
                  {categoryPath(SAMPLE_LIBRARY_CATEGORIES, id)}
                </Tag>
              ))}
              {extraTags.slice(0, 2).map((name) => (
                <Tag
                  key={name}
                  className="!m-0 shrink-0"
                  closable
                  onClose={(e) => {
                    e.preventDefault();
                    setExtraTags((prev) => prev.filter((x) => x !== name));
                  }}
                >
                  {name}
                </Tag>
              ))}
            </>
          )}
          <Popover
            open={tagOpen}
            onOpenChange={setTagOpen}
            trigger="click"
            placement="bottomLeft"
            content={tagPopover}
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
        <Button
          size="small"
          type="text"
          icon={<RightOutlined />}
          disabled={!hasNext}
          title="下一个文件夹"
          onClick={onNext}
        />
      </div>

      <div
        data-guide="library-sample-toolbar"
        className="flex items-center flex-wrap gap-3 pb-2"
      >
        <span className="text-sm text-app-text-4 shrink-0 whitespace-nowrap">
          {files.length} 个媒体
          {visionSelected.length > 0 ? ` · 命中 ${filtered.length}` : ''}
        </span>
        <span className="ml-auto" />
        <Button
          type={selectMode ? 'primary' : 'default'}
          onClick={() => {
            setSelectMode((v) => !v);
            setSelected(new Set());
          }}
        >
          多选
        </Button>
        <Button icon={<ThunderboltOutlined />} onClick={demoMsg}>
          识别
        </Button>
        <Button
          data-guide="library-sample-vision-btn"
          type={visionOpen || visionSelected.length > 0 ? 'primary' : 'default'}
          icon={<SettingOutlined />}
          onClick={() => setVisionOpen((v) => !v)}
        >
          视觉筛选
          {visionSelected.length > 0 ? ` ${visionSelected.length}` : ''}
        </Button>
        <Button icon={<DeleteOutlined />} onClick={demoMsg}>
          清除标签
        </Button>
        <span className="text-sm text-app-text-5 shrink-0 whitespace-nowrap">
          排序
        </span>
        <Select
          size="small"
          style={{ width: 120 }}
          defaultValue="name-desc"
          options={[
            { label: '名称 Z→A', value: 'name-desc' },
            { label: '名称 A→Z', value: 'name-asc' },
          ]}
        />
        <Button icon={<ReloadOutlined />} onClick={demoMsg}>
          刷新
        </Button>
      </div>

      <VisionFilterPanel
        anchor="library-vision-panel"
        open={visionOpen}
        onClose={() => setVisionOpen(false)}
        groups={groups}
        selected={visionSelected}
        onToggle={toggleVision}
        rule={visionRule}
        onRuleChange={setVisionRule}
        onClear={() => setVisionSelected([])}
        subtitle={`本文件夹 ${files.length} 张`}
        emptyText="还没有识别结果，先点「识别」"
      />

      {selectMode && (
        <div className="flex items-center gap-2 pb-3">
          <span className="text-sm text-app-text-4">
            已选 {visibleSelectedCount} 个
          </span>
          <Button
            size="small"
            onClick={() =>
              setSelected(
                visibleSelectedCount === filtered.length
                  ? new Set()
                  : new Set(filtered.map((f) => f.name)),
              )
            }
          >
            {visibleSelectedCount === filtered.length && filtered.length > 0
              ? '取消全选'
              : '全选'}
          </Button>
          <Button
            size="small"
            icon={<ThunderboltOutlined />}
            disabled={visibleSelectedCount === 0}
            onClick={demoMsg}
          >
            识别所选
          </Button>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={visibleSelectedCount === 0}
            onClick={demoMsg}
          >
            删除文件
          </Button>
          {visibleSelectedCount > 0 && (
            <Button
              size="small"
              type="link"
              onClick={() => setSelected(new Set())}
            >
              清空选择
            </Button>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto pb-6">
        {filtered.length === 0 ? (
          <div className="mt-16 text-center text-sm text-app-text-5">
            没有命中视觉标签的图片
          </div>
        ) : (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(9rem,10rem))] gap-3">
            {filtered.map((f, idx) => (
              <Dropdown key={f.name} trigger={['contextMenu']} menu={fileMenu}>
                <li
                  data-guide={idx === 0 ? 'library-sample-file' : undefined}
                  className={`relative rounded-md border bg-app-surface p-2 ${
                    selectMode && selected.has(f.name)
                      ? 'border-ant-color-primary ring-1 ring-ant-color-primary'
                      : 'border-app-border-1'
                  }`}
                >
                  {selectMode && (
                    <Checkbox
                      className="absolute left-3 top-3 z-10"
                      checked={selected.has(f.name)}
                      onChange={() =>
                        setSelected((prev) => {
                          const next = new Set(prev);
                          if (next.has(f.name)) next.delete(f.name);
                          else next.add(f.name);
                          return next;
                        })
                      }
                    />
                  )}
                  {f.tags.length > 0 && (
                    <span
                      title="已视觉识别"
                      className="absolute right-3 top-3 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-violet-500 text-white shadow"
                    >
                      <EyeOutlined className="text-[10px] leading-none" />
                    </span>
                  )}
                  <div className="h-28 w-full overflow-hidden rounded-md">
                    <Image
                      src={f.src}
                      alt={f.name}
                      width="100%"
                      height="100%"
                      style={{ objectFit: 'cover' }}
                      preview={{ mask: '查看示例图' }}
                    />
                  </div>
                  <p
                    className="mt-1 truncate text-xs text-app-text-2"
                    title={f.name}
                  >
                    {f.name}
                  </p>
                  <p className="truncate text-[10px] text-app-text-5">
                    {f.tags.map((t) => t.zh).join(' / ')}
                  </p>
                </li>
              </Dropdown>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};
