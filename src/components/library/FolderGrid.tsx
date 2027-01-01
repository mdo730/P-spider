import { fs } from '@tauri-apps/api';
import { getErrorMessage } from '../../utils/error';
import {
  CheckOutlined,
  DeleteOutlined,
  EyeOutlined,
  FolderOpenOutlined,
  InfoCircleOutlined,
  LoadingOutlined,
  PlusOutlined,
  ReloadOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import {
  App,
  Button,
  Checkbox,
  Dropdown,
  Empty,
  Input,
  MenuProps,
  Modal,
  Pagination,
  Progress,
  Spin,
} from 'antd';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { deleteLibraryFiles } from '../../services/library-actions';
import {
  clearLibraryVisualTags,
  collectImagesUnderFolders,
  getLibraryVisualRevision,
  readLibraryRootVisualSummary,
  readLibraryVisualPage,
  subscribeLibraryVisualChanges,
} from '../../services/library-visual';
import { VisualRecord } from '../../services/vision-core';
import { useLibraryVisionStore } from '../../stores/library-vision';
import {
  EMPTY_CATEGORIES,
  LibraryCategory,
  categorySiblings,
  useLibraryStore,
} from '../../stores/library';
import {
  getPlatformSegments,
  normalizePath,
} from '../../stores/download-history';
import { PlatformSource } from '../../platforms';
import {
  FOLDER_SORT_OPTIONS,
  FolderSortKey,
  LibraryFile,
  LibraryRootFolder,
  RootSummaryProgress,
  getMediaKind,
  readTraceMap,
  sortFolders,
} from '../../utils/library';
import { recordPerformance, sampleListPaint } from '../../utils/performance-samples';
import { showInFolder } from '../../utils/shell';
import { prefetchCachedThumbs } from '../../utils/thumbnail';
import { useSelection } from '../../hooks/useSelection';
import { VisionFilterPanel } from './VisionFilterPanel';
import { FileGrid } from './FileGrid';
import { FolderCover } from './FolderCover';
import { FolderProperties } from './FolderProperties';
import { PlatformBadge } from './PlatformBadge';
import { SortSelect } from './SortSelect';
import { clearGridAnchor, WindowedGrid } from '../WindowedGrid';
import { VisualTagEditor } from './VisualTagEditor';

interface Props {
  /** 当前库根 id（分类/封面按根隔离） */
  rootId: string;
  /** 当前库根绝对路径（视觉标签前缀、平台段用） */
  rootPath: string;
  /** 外部根：不参与联网溯源 / 平台标记 */
  isExternal: boolean;
  folders: LibraryRootFolder[];
  mediaRevision: number;
  loading: boolean;
  /** 后台逐文件夹扫描进度（有值时展示进度条） */
  scanProgress?: RootSummaryProgress | null;
  keyword: string;
  categoryId: string;
  onKeywordChange: (value: string) => void;
  onOpen: (folder: LibraryRootFolder) => void;
  onRefresh: () => void;
}

/** 把多级标签构建成 antd 菜单项 */
function buildCategoryItems(
  categories: LibraryCategory[],
  keyPrefix: string,
  parentId: string | null,
  selectedIds?: string[],
  depth = 0,
): NonNullable<MenuProps['items']> {
  const items: NonNullable<MenuProps['items']> = [];
  for (const category of categorySiblings(categories, parentId)) {
    items.push({
      key: `${keyPrefix}${category.id}`,
      label: <span style={{ paddingLeft: depth * 14 }}>{category.name}</span>,
      ...(selectedIds
        ? {
            icon: selectedIds.includes(category.id) ? (
              <CheckOutlined className="text-ant-color-primary" />
            ) : (
              <span className="inline-block w-3" />
            ),
          }
        : {}),
    });
    items.push(
      ...buildCategoryItems(
        categories,
        keyPrefix,
        category.id,
        selectedIds,
        depth + 1,
      ),
    );
  }
  return items;
}

/** 文件夹网格每页数量 */
const FOLDER_PAGE_SIZE = 60;
/** 根目录视觉筛选结果的媒体网格每页数量 */
const MEDIA_PAGE_SIZE = 120;
const folderItemKey = (folder: LibraryRootFolder) => folder.path;

const folderViewCache = new Map<string, {
  sort: FolderSortKey;
  page: number;
  mediaPage: number;
  tags: string[];
  rule: 'or' | 'and';
}>();

/** 本地库一级文件夹网格：封面 + 名称 + 标签（多标签）+ 属性 + 多选批量 */
import { useAgentSnapshotContext } from '../../hooks/useAgentSnapshotContext';

export const FolderGrid: React.FC<Props> = ({
  rootId,
  rootPath,
  isExternal,
  folders,
  mediaRevision,
  loading,
  scanProgress,
  keyword,
  categoryId,
  onKeywordChange,
  onOpen,
  onRefresh,
}) => {
  const { message, modal } = App.useApp();
  const categories = useLibraryStore(
    (s) => s.categoriesByRoot[rootId] ?? EMPTY_CATEGORIES,
  );
  const addCategory = useLibraryStore((s) => s.addCategory);
  const addFolderToCategory = useLibraryStore((s) => s.addFolderToCategory);
  const removeFolderFromCategory = useLibraryStore(
    (s) => s.removeFolderFromCategory,
  );
  const clearFolderCategories = useLibraryStore((s) => s.clearFolderCategories);

  const scrollRef = useRef<HTMLDivElement>(null);
  const savedView = folderViewCache.get(rootPath);
  const [sort, setSort] = useState<FolderSortKey>(savedView?.sort ?? 'mtime-desc');
  const [selectMode, setSelectMode] = useState(false);
  const [createNames, setCreateNames] = useState<string[]>([]);
  const [newName, setNewName] = useState('');
  const [propsTarget, setPropsTarget] = useState<LibraryRootFolder | null>(
    null,
  );
  const [folderPlatform, setFolderPlatform] = useState<
    Map<string, PlatformSource>
  >(new Map());

  // 用下载历史/溯源里的平台字段覆盖结构启发式（更准）；外部根不参与
  useEffect(() => {
    if (isExternal || !rootPath) {
      setFolderPlatform(new Map());
      return;
    }
    let cancelled = false;
    Promise.all([getPlatformSegments(rootPath), readTraceMap()])
      .then(([segPlatform, trace]) => {
        if (cancelled) return;
        const prefix = `${normalizePath(rootPath).replace(/\\+$/, '')}\\`;
        const map = new Map<string, PlatformSource>();
        for (const [seg, platform] of segPlatform) map.set(seg, platform);
        const consider = (filePath?: string, platform?: PlatformSource) => {
          if (!filePath || !platform) return;
          const normalized = normalizePath(filePath);
          if (!normalized.startsWith(prefix)) return;
          const seg = normalized.slice(prefix.length).split('\\')[0];
          if (seg && !map.has(seg)) map.set(seg, platform);
        };
        for (const filePath of trace.keys()) {
          consider(filePath, 'twitter');
        }
        setFolderPlatform(map);
      })
      .catch((err) => log.warn('读取平台信息失败', err));
    return () => {
      cancelled = true;
    };
  }, [rootPath, isExternal]);

  const sortedFolders = useMemo(
    () => sortFolders(folders, sort),
    [folders, sort],
  );

  const toggleSelectMode = () => {
    setSelectMode((v) => !v);
    clearSelection();
  };

  const visionRunning = useLibraryVisionStore((s) => s.running);
  const visionProgress = useLibraryVisionStore((s) => s.progress);

  // 批量识别：统计所选/当前文件夹里的所有图片 → 后台 WD14 打标
  const recognizeFolders = async (folderPaths: string[]) => {
    if (visionRunning) return;
    if (folderPaths.length === 0) {
      message.info('没有可识别的文件夹');
      return;
    }
    const hide = message.loading('正在统计图片…', 0);
    let paths: string[] = [];
    try {
      paths = await collectImagesUnderFolders(folderPaths);
    } finally {
      hide();
    }
    if (paths.length === 0) {
      message.info('这些文件夹里没有图片');
      return;
    }
    Modal.confirm({
      title: 'WD14 视觉识别',
      content: `将识别 ${folderPaths.length} 个文件夹里的 ${paths.length} 张图片（已识别的自动跳过）。识别在后台进行，可继续其它操作。`,
      okText: '开始',
      cancelText: '取消',
      onOk: () => useLibraryVisionStore.getState().start(paths),
    });
  };

  // ---- 表层视觉筛选：按文件夹聚合图片的视觉标签 ----
  const visionVersion = useLibraryVisionStore((s) => s.version);
  const visualRevision = useSyncExternalStore(subscribeLibraryVisualChanges, getLibraryVisualRevision);
  const [rootVisual, setRootVisual] = useState<{
    rootPath: string;
    summary: Awaited<ReturnType<typeof readLibraryRootVisualSummary>>;
  }>();
  const folderTagSets = rootVisual?.rootPath === rootPath ? rootVisual.summary.folderTagSets : undefined;
  const visualMeta = rootVisual?.rootPath === rootPath ? rootVisual.summary.visualMeta : undefined;
  const [visualSelected, setVisualSelected] = useState<string[]>(savedView?.tags ?? []);
  const [visualRule, setVisualRule] = useState<'or' | 'and'>(savedView?.rule ?? 'or');
  const [visionPanelOpen, setVisionPanelOpen] = useState(false);
  const [visualRev, setVisualRev] = useState(0);
  const [page, setPage] = useState(savedView?.page ?? 1);
  const [mediaPage, setMediaPage] = useState(savedView?.mediaPage ?? 1);
  const [visualEditPath, setVisualEditPath] = useState<string | null>(null);
  const viewKey = JSON.stringify([rootPath, categoryId, keyword, sort]);
  const mediaKey = JSON.stringify([viewKey, visualSelected, visualRule]);
  const previousView = useRef(viewKey);
  const previousMedia = useRef(mediaKey);
  const folderScrollKey = (targetPage: number) => `library:${viewKey}:${targetPage}`;

  useEffect(() => {
    folderViewCache.delete(rootPath);
    folderViewCache.set(rootPath, { sort, page, mediaPage, tags: visualSelected, rule: visualRule });
    if (folderViewCache.size > 16) folderViewCache.delete(folderViewCache.keys().next().value!);
  }, [rootPath, sort, page, mediaPage, visualSelected, visualRule]);

  useEffect(() => {
    let active = true;
    if (rootPath) {
      void readLibraryRootVisualSummary(rootPath).then((summary) => {
        if (active) setRootVisual({ rootPath, summary });
      }).catch(() => undefined);
    }
    return () => { active = false; };
  }, [rootPath, visionVersion, visualRevision]);

  const mediaFolderKey = useMemo(() =>
    folders.map((folder) => folder.name.toLowerCase()).sort().join('\0'),
  [folders]);
  const mediaQuery = useMemo(() => ({
    rootPath,
    folders: new Set(mediaFolderKey ? mediaFolderKey.split('\0') : []),
    tags: visualSelected,
    rule: visualRule,
    page: mediaPage,
  }), [mediaFolderKey, rootPath, visualSelected, visualRule, mediaPage]);
  const [mediaResult, setMediaResult] = useState<{
    query: typeof mediaQuery;
    total: number;
    records: Map<string, VisualRecord>;
  }>();
  useEffect(() => {
    if (!visualSelected.length) return;
    const recheck = () => setVisualRev((v) => v + 1);
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, [visualSelected.length]);

  const mediaTotal = mediaResult?.query === mediaQuery ? mediaResult.total : 0;
  const visualMap = mediaResult?.query === mediaQuery ? mediaResult.records : undefined;

  useEffect(() => {
    let active = true;
    if (mediaQuery.tags.length === 0) {
      setMediaResult(undefined);
    } else {
      const { rootPath, folders, tags, rule } = mediaQuery;
      void readLibraryVisualPage(rootPath, folders, tags, rule, mediaQuery.page, MEDIA_PAGE_SIZE)
        .then(({ records, total }) => {
          if (!active) return;
          const last = Math.max(1, Math.ceil(total / MEDIA_PAGE_SIZE));
          if (mediaQuery.page > last) {
            setMediaPage(last);
            return;
          }
          setMediaResult({ query: mediaQuery, records, total });
        }).catch(() => {
          if (active) setMediaResult({ query: mediaQuery, records: new Map(), total: 0 });
        });
    }
    return () => { active = false; };
  }, [mediaQuery, visionVersion, visualRevision, visualRev, mediaRevision]);

  const clearFoldersVisual = (folderPaths: string[]) => {
    if (folderPaths.length === 0) return;
    modal.confirm({
      title: `清除 ${folderPaths.length} 个文件夹的视觉标签？`,
      content: '将清除这些文件夹（含子文件夹）所有图片的视觉识别结果。',
      okText: '清除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        const n = await clearLibraryVisualTags(folderPaths);
        message.success(
          n > 0 ? `已清除 ${n} 条视觉标签` : '没有可清除的视觉标签',
        );
      },
    });
  };

  const displayFolders = useMemo(() => {
    if (!visualSelected.length) return sortedFolders;
    return sortedFolders.filter((f) => {
      const set = folderTagSets?.get(f.name.toLowerCase());
      if (!set) return false;
      return visualRule === 'and'
        ? visualSelected.every((k) => set.has(k))
        : visualSelected.some((k) => set.has(k));
    });
  }, [sortedFolders, visualSelected, visualRule, folderTagSets]);

  // 分页：只渲染当前页
  const pagedFolders = useMemo(
    () =>
      displayFolders.slice(
        (page - 1) * FOLDER_PAGE_SIZE,
        page * FOLDER_PAGE_SIZE,
      ),
    [displayFolders, page],
  );

  // 当前页文件夹封面缓存批量预查（一次 IPC 替代逐张 exists）
  useEffect(() => {
    const paths: string[] = [];
    for (const folder of pagedFolders) {
      if (folder.coverPath) paths.push(folder.coverPath);
    }
    if (paths.length > 0) void prefetchCachedThumbs(paths);
  }, [pagedFolders]);

  const {
    selected,
    isSelected,
    toggle,
    toggleAll,
    clear: clearSelection,
    selectedCount,
    allSelected,
  } = useSelection(pagedFolders.map((f) => f.path));

  const selectedFolders = useMemo(
    () => pagedFolders.filter((f) => selected.has(f.path)),
    [pagedFolders, selected],
  );

  // 关键字/视觉筛选/排序变化时回到第 1 页
  useEffect(() => {
    if (previousView.current === viewKey) return;
    previousView.current = viewKey;
    setPage(1);
  }, [viewKey]);

  useEffect(() => {
    if (!loading && folders.length > 0)
      setPage((current) => Math.min(current, Math.max(1, Math.ceil(displayFolders.length / FOLDER_PAGE_SIZE))));
  }, [displayFolders.length, folders.length, loading]);

  // ---- 根目录媒体视图：视觉筛选激活时，直接从索引取命中图片平铺（跨文件夹聚合）----
  const pagedMedia = useMemo(() => {
    const out: LibraryFile[] = [];
    for (const p of visualMap?.keys() ?? []) {
      const name = p.split(/[\\/]/).pop() || p;
      const dot = name.lastIndexOf('.');
      out.push({
        path: p,
        name,
        kind: 'image',
        ext: dot > 0 ? name.slice(dot + 1).toLowerCase() : '',
      });
    }
    return out;
  }, [visualMap]);

  const {
    selected: mediaSelected,
    toggle: mediaToggle,
    toggleAll: mediaToggleAll,
    clear: mediaClear,
    selectedCount: mediaSelectedCount,
    allSelected: mediaAllSelected,
  } = useSelection(pagedMedia.map((f) => f.path));

  useAgentSnapshotContext('library', 'selection', {
    folders: selectMode && visualSelected.length === 0
      ? selectedFolders.filter((folder) => !folder.sample).slice(0, 12).map((folder) => ({
          name: folder.name,
          path: folder.path,
          platform: folder.platform,
        }))
      : [],
    paths: selectMode && visualSelected.length > 0 ? [...mediaSelected].slice(0, 12) : [],
    total: selectMode ? (visualSelected.length > 0 ? mediaSelectedCount : selectedCount) : 0,
  });

  useEffect(() => {
    if (previousMedia.current === mediaKey) return;
    previousMedia.current = mediaKey;
    setMediaPage(1);
  }, [mediaKey]);

  // 切换视觉筛选时清空两种选择
  useEffect(() => {
    clearSelection();
    mediaClear();
  }, [visualSelected, clearSelection, mediaClear]);

  const handleVisualSaved = (rec: VisualRecord) =>
    setMediaResult((current) => {
      if (current?.query !== mediaQuery) return current;
      const records = new Map(current.records);
      records.set(rec.postId, rec);
      return { ...current, records };
    });

  const filterByVisualTag = (key: string) => {
    setVisualSelected([key]);
    setVisionPanelOpen(true);
  };

  const batchDeleteMedia = () => {
    const targets = pagedMedia.filter((f) => mediaSelected.has(f.path));
    if (targets.length === 0) return;
    modal.confirm({
      title: `删除 ${targets.length} 张图片？`,
      content: '将永久删除所选文件，删除后不可恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        const r = await deleteLibraryFiles(targets.map((f) => f.path));
        mediaClear();
        setVisualRev((v) => v + 1);
        message.success(`已删除 ${r.deleted} 张`);
      },
    });
  };

  const mountedItems = visualSelected.length ? pagedMedia.length : 0;
  useLayoutEffect(() => sampleListPaint('library', mountedItems), [mountedItems]);

  const visualTagCounts = useMemo(() => {
    const started = performance.now();
    const counts = new Map<
      string,
      { cat: string; zh: string; count: number }
    >();
    for (const f of folders) {
      const set = folderTagSets?.get(f.name.toLowerCase());
      if (!set) continue;
      for (const key of set) {
        const meta = visualMeta?.get(key);
        if (!meta) continue;
        const c = counts.get(key) || { cat: meta.cat, zh: meta.zh, count: 0 };
        c.count += 1;
        counts.set(key, c);
      }
    }
    recordPerformance('library-root-count-ms', performance.now() - started);
    return counts;
  }, [folders, folderTagSets, visualMeta]);

  const visualTagGroups = useMemo(() => {
    const order = [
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
    const byCat = new Map<
      string,
      { cat: string; zh: string; count: number }[]
    >();
    for (const v of visualTagCounts.values()) {
      const arr = byCat.get(v.cat) || [];
      arr.push(v);
      byCat.set(v.cat, arr);
    }
    const rank = (c: string) => {
      const i = order.indexOf(c);
      return i < 0 ? 99 : i;
    };
    return [...byCat.entries()]
      .sort((a, b) => rank(a[0]) - rank(b[0]))
      .map(
        ([cat, arr]) =>
          [cat, arr.sort((x, y) => y.count - x.count)] as [string, typeof arr],
      );
  }, [visualTagCounts]);

  const toggleVisual = (key: string) =>
    setVisualSelected((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );

  const openCreateModal = (names: string[]) => {
    setNewName('');
    setCreateNames(names);
  };

  const confirmCreate = () => {
    if (createNames.length === 0) return;
    try {
      const id = addCategory(rootId, newName);
      createNames.forEach((name) => addFolderToCategory(rootId, name, id));
      message.success(
        `已为 ${createNames.length} 个文件夹添加标签「${newName.trim()}」`,
      );
      setCreateNames([]);
      clearSelection();
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '创建标签失败');
    }
  };

  const batchAddTag = (categoryId: string) => {
    selectedFolders.forEach((f) =>
      addFolderToCategory(rootId, f.name, categoryId),
    );
    message.success(`已为 ${selectedCount} 个文件夹添加标签`);
    clearSelection();
  };

  const batchRemoveTag = (categoryId: string) => {
    selectedFolders.forEach((f) =>
      removeFolderFromCategory(rootId, f.name, categoryId),
    );
    message.success(`已移除标签`);
    clearSelection();
  };

  const batchClearTags = () => {
    selectedFolders.forEach((f) => clearFolderCategories(rootId, f.name));
    message.success('已清空所选文件夹的标签');
    clearSelection();
  };

  const addTagMenu: MenuProps = {
    items: [
      ...buildCategoryItems(categories, 'cat:', null),
      ...(categories.length ? [{ type: 'divider' as const }] : []),
      { key: 'new', label: '新建标签并添加…', icon: <PlusOutlined /> },
    ],
    onClick: ({ key }) => {
      if (key === 'new') {
        openCreateModal(selectedFolders.map((f) => f.name));
        return;
      }
      if (key.startsWith('cat:')) batchAddTag(key.slice(4));
    },
  };

  const removeTagMenu: MenuProps = {
    items: buildCategoryItems(categories, 'cat:', null),
    onClick: ({ key }) => {
      if (key.startsWith('cat:')) batchRemoveTag(key.slice(4));
    },
  };

  return (
    <div className="flex flex-col h-full">
      <div
        data-guide="library-toolbar"
        className="flex items-center flex-wrap gap-2 pb-2"
      >
        <Input
          allowClear
          value={keyword}
          onChange={(e) => onKeywordChange(e.target.value)}
          placeholder="筛选文件夹名"
          className="w-56"
        />
        <span className="text-sm text-app-text-5 shrink-0 whitespace-nowrap">
          {folders.length} 个文件夹
          {visualSelected.length > 0 ? ` · 命中 ${mediaTotal} 张图` : ''}
        </span>
        <span className="ml-auto" />
        <Button
          data-guide="library-select-btn"
          type={selectMode ? 'primary' : 'default'}
          onClick={toggleSelectMode}
        >
          多选
        </Button>
        <Button
          icon={visionRunning ? <LoadingOutlined /> : <ThunderboltOutlined />}
          disabled={
            visionRunning || (selectedCount === 0 && sortedFolders.length === 0)
          }
          onClick={() =>
            recognizeFolders(
              (selectedCount > 0 ? selectedFolders : sortedFolders).map(
                (f) => f.path,
              ),
            )
          }
          title={
            selectedCount > 0
              ? `WD14 识别所选 ${selectedCount} 个文件夹里的所有图片`
              : `WD14 识别当前列表 ${sortedFolders.length} 个文件夹里的所有图片`
          }
        >
          {selectedCount > 0 ? `识别所选 ${selectedCount}` : '识别'}
        </Button>
        <Button
          type={
            visionPanelOpen || visualSelected.length > 0 ? 'primary' : 'default'
          }
          icon={<SettingOutlined />}
          onClick={() => setVisionPanelOpen((v) => !v)}
          title="按视觉标签筛选文件夹"
        >
          视觉筛选
          {visualSelected.length > 0 ? ` ${visualSelected.length}` : ''}
        </Button>
        <span className="text-sm text-app-text-5 shrink-0 whitespace-nowrap">
          排序
        </span>
        <SortSelect
          value={sort}
          onChange={(v) => setSort(v as FolderSortKey)}
          options={FOLDER_SORT_OPTIONS}
        />
        <Button
          icon={<ReloadOutlined />}
          onClick={onRefresh}
          loading={loading || !!scanProgress}
        >
          刷新
        </Button>
      </div>

      {scanProgress && (
        <div className="mb-3 flex items-center gap-3 rounded-md border border-app-border-1 bg-app-surface px-3 py-2">
          <span className="shrink-0 text-xs text-app-text-4">
            正在扫描本地库
          </span>
          <Progress
            className="!m-0 flex-1"
            size="small"
            status="active"
            showInfo={false}
            percent={
              scanProgress.total > 0
                ? Math.min(
                    100,
                    Math.round((scanProgress.done / scanProgress.total) * 100),
                  )
                : 0
            }
          />
          <span className="max-w-[45%] shrink-0 truncate text-xs text-app-text-5">
            {scanProgress.total > 0
              ? `${scanProgress.done}/${scanProgress.total}`
              : '读取文件夹列表…'}
            {scanProgress.current ? ` · ${scanProgress.current}` : ''}
          </span>
        </div>
      )}

      <VisionFilterPanel
        open={visionPanelOpen}
        onClose={() => setVisionPanelOpen(false)}
        groups={visualTagGroups}
        selected={visualSelected}
        onToggle={toggleVisual}
        rule={visualRule}
        onRuleChange={setVisualRule}
        onClear={() => setVisualSelected([])}
        subtitle={
          visualSelected.length > 0
            ? `命中 ${mediaTotal} 张图`
            : `库根 · ${folderTagSets?.size ?? 0} 个文件夹`
        }
        emptyText="还没有识别结果，先点「识别」"
      />

      {selectMode && visualSelected.length > 0 && (
        <div className="flex items-center gap-2 pb-3">
          <span className="text-sm text-app-text-4">
            已选 {mediaSelectedCount} 张
          </span>
          <Button size="small" onClick={mediaToggleAll}>
            {mediaAllSelected ? '取消全选' : '全选'}
          </Button>
          <Button
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={mediaSelectedCount === 0}
            onClick={batchDeleteMedia}
          >
            删除图片
          </Button>
          {mediaSelectedCount > 0 && (
            <Button size="small" type="link" onClick={mediaClear}>
              清空选择
            </Button>
          )}
        </div>
      )}

      {selectMode && visualSelected.length === 0 && (
        <div className="flex items-center gap-2 pb-3">
          <span className="text-sm text-app-text-4">
            已选 {selectedCount} 个
          </span>
          <Button size="small" onClick={toggleAll}>
            {allSelected ? '取消全选' : '全选'}
          </Button>
          <Dropdown menu={addTagMenu} disabled={selectedCount === 0}>
            <Button size="small" disabled={selectedCount === 0}>
              添加标签
            </Button>
          </Dropdown>
          <Dropdown
            menu={removeTagMenu}
            disabled={selectedCount === 0 || categories.length === 0}
          >
            <Button
              size="small"
              disabled={selectedCount === 0 || categories.length === 0}
            >
              移除标签
            </Button>
          </Dropdown>
          <Button
            size="small"
            icon={<DeleteOutlined />}
            disabled={selectedCount === 0}
            onClick={batchClearTags}
          >
            清空标签
          </Button>
          <Button
            size="small"
            danger
            disabled={selectedCount === 0}
            onClick={() =>
              clearFoldersVisual(selectedFolders.map((f) => f.path))
            }
            title="清除所选文件夹（含子文件夹）的视觉标签"
          >
            清除视觉
          </Button>
          {selectedCount > 0 && (
            <Button size="small" type="link" onClick={clearSelection}>
              清空选择
            </Button>
          )}
        </div>
      )}

      <div ref={scrollRef} className="flex-1 overflow-y-auto pb-6">
        {loading && folders.length === 0 ? (
          <div className="flex justify-center py-20">
            <Spin size="large" />
          </div>
        ) : visualSelected.length > 0 ? (
          !visualMap ? (
            <div className="flex justify-center py-20">
              <Spin size="large" />
            </div>
          ) : mediaTotal === 0 ? (
            <Empty className="mt-16" description="没有命中视觉标签的图片" />
          ) : (
            <>
              <FileGrid
                files={pagedMedia}
                selectMode={selectMode}
                selected={mediaSelected}
                onToggle={mediaToggle}
                onDeleted={() => setVisualRev((v) => v + 1)}
                visualMap={visualMap}
                onEditVisual={(path) => setVisualEditPath(path)}
                onVisualSaved={handleVisualSaved}
                onFilterTag={filterByVisualTag}
              />
              {mediaTotal > MEDIA_PAGE_SIZE && (
                <div className="flex justify-center pt-4">
                  <Pagination
                    current={mediaPage}
                    pageSize={MEDIA_PAGE_SIZE}
                    total={mediaTotal}
                    showSizeChanger={false}
                    showQuickJumper
                    onChange={setMediaPage}
                  />
                </div>
              )}
            </>
          )
        ) : displayFolders.length === 0 ? (
          <Empty
            className="mt-16"
            description={
              keyword
                ? '没有匹配的文件夹'
                : '该分类下暂无文件夹，去「全部」里给文件夹打标签吧'
            }
          />
        ) : (
          <>
            <WindowedGrid
              items={pagedFolders}
              viewport={scrollRef}
              scrollKey={folderScrollKey(page)}
              className="grid grid-cols-[repeat(auto-fill,minmax(9rem,10rem))] gap-3 auto-rows-[12.5rem]"
              samplePage="library"
              itemKey={folderItemKey}
              onContextMenu={(e) => e.preventDefault()}
              renderItem={(folder) => (
                <FolderCard
                  key={folder.path}
                  folder={folder}
                  rootId={rootId}
                  categories={categories}
                  platform={
                    isExternal
                      ? undefined
                      : folderPlatform.get(folder.name.toLowerCase()) ||
                        folder.platform
                  }
                  selectMode={selectMode}
                  selected={isSelected(folder.path)}
                  onToggle={() => toggle(folder.path)}
                  onOpen={() => onOpen(folder)}
                  onReveal={async () => {
                    try {
                      await showInFolder(folder.path);
                    } catch (err: unknown) {
                      message.error(
                        getErrorMessage(err) || '打开资源管理器失败',
                      );
                    }
                  }}
                  onCreateAndAdd={() => openCreateModal([folder.name])}
                  onShowProps={() => setPropsTarget(folder)}
                  onClearVisual={() => clearFoldersVisual([folder.path])}
                  recognized={
                    folder.sample
                      ? !!folder.sampleRecognized
                      : Boolean(folderTagSets?.has(folder.name.toLowerCase()))
                  }
                />
              )}
            />
            {loading && (
              <div className="flex h-12 items-center justify-center" aria-hidden="true">
                <LoadingOutlined className="text-2xl text-ant-color-primary" />
              </div>
            )}
            {!loading && displayFolders.length > FOLDER_PAGE_SIZE && (
              <div className="flex justify-center pt-4">
                <Pagination
                  current={page}
                  pageSize={FOLDER_PAGE_SIZE}
                  total={displayFolders.length}
                  showSizeChanger={false}
                  showQuickJumper
                  onChange={(next) => {
                    clearGridAnchor(folderScrollKey(next));
                    setPage(next);
                  }}
                />
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        open={createNames.length > 0}
        title={
          createNames.length > 1
            ? `新建标签（${createNames.length} 个文件夹）`
            : '新建标签'
        }
        okText="创建并添加"
        cancelText="取消"
        onOk={confirmCreate}
        onCancel={() => setCreateNames([])}
        destroyOnClose
      >
        <Input
          autoFocus
          value={newName}
          placeholder="标签名，如 真人cos"
          onChange={(e) => setNewName(e.target.value)}
          onPressEnter={confirmCreate}
        />
      </Modal>

      <FolderProperties
        open={!!propsTarget}
        rootId={rootId}
        folderName={propsTarget?.name || ''}
        folderPath={propsTarget?.path}
        mediaCount={propsTarget?.mediaCount}
        showTags
        onClose={() => setPropsTarget(null)}
      />

      {/* WD14 批量识别进度（后台运行） */}
      {visionProgress && (
        <div className="fixed right-5 bottom-6 z-30 flex items-center gap-3 rounded-full border border-app-border-1 bg-app-white/95 px-3 py-2 shadow-lg">
          <Progress
            type="circle"
            size={34}
            percent={
              visionProgress.total
                ? Math.round((visionProgress.done / visionProgress.total) * 100)
                : 0
            }
            format={() => `${visionProgress.done}`}
          />
          <div className="text-xs leading-tight">
            <div className="font-medium">
              识别中 {visionProgress.index}/{visionProgress.total}
            </div>
            <div className="max-w-[180px] truncate text-app-text-5">
              {visionProgress.currentTitle}
            </div>
          </div>
          <Button
            size="small"
            danger
            onClick={() => useLibraryVisionStore.getState().stop()}
          >
            停止
          </Button>
        </div>
      )}

      <VisualTagEditor
        open={!!visualEditPath}
        filePath={visualEditPath}
        fileLabel={
          visualEditPath ? visualEditPath.split(/[\\/]/).pop() : undefined
        }
        record={visualEditPath ? visualMap?.get(visualEditPath) : undefined}
        onClose={() => setVisualEditPath(null)}
        onSaved={handleVisualSaved}
      />
    </div>
  );
};

interface FolderCardProps {
  folder: LibraryRootFolder;
  rootId: string;
  categories: LibraryCategory[];
  platform?: PlatformSource;
  selectMode: boolean;
  selected: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onReveal: () => void;
  onCreateAndAdd: () => void;
  onShowProps: () => void;
  onClearVisual: () => void;
  /** 该文件夹下已有图片完成视觉识别 */
  recognized: boolean;
}

const FolderCard: React.FC<FolderCardProps> = ({
  folder,
  rootId,
  categories,
  platform,
  selectMode,
  selected,
  onToggle,
  onOpen,
  onReveal,
  onCreateAndAdd,
  onShowProps,
  onClearVisual,
  recognized,
}) => {
  const isSample = folder.sample === true;
  const storeCategoryIds = useLibraryStore((s) =>
    s.getFolderCategoryIds(rootId, folder.name),
  );
  const categoryIds = isSample
    ? folder.sampleCategoryIds || []
    : storeCategoryIds;
  const coverOverride = useLibraryStore(
    (s) => s.coversByRoot[rootId]?.[folder.name],
  );
  const addFolderToCategory = useLibraryStore((s) => s.addFolderToCategory);
  const removeFolderFromCategory = useLibraryStore(
    (s) => s.removeFolderFromCategory,
  );
  const setFolderCover = useLibraryStore((s) => s.setFolderCover);
  const { message } = App.useApp();

  // 自定义封面可能在换电脑/换盘后失效：加载失败时确认文件确实不存在，
  // 然后丢弃覆盖并清掉记录，自动回到「文件夹内第一张图」的默认封面。
  const [coverOverrideFailed, setCoverOverrideFailed] = useState(false);
  useEffect(() => setCoverOverrideFailed(false), [coverOverride]);
  const handleCoverError = async () => {
    if (!coverOverride || coverOverrideFailed) return;
    const alive = await fs.exists(coverOverride).catch(() => true);
    if (alive) return;
    setCoverOverrideFailed(true);
    setFolderCover(rootId, folder.name, null);
  };
  const effectiveCover = coverOverrideFailed ? undefined : coverOverride;

  const menuItems: MenuProps['items'] = isSample
    ? [
        {
          key: 'open',
          label: '打开示例文件夹',
          icon: <FolderOpenOutlined />,
        },
        { key: 'props', label: '属性（示例）', icon: <InfoCircleOutlined /> },
      ]
    : [
        { key: 'open', label: '打开', icon: <FolderOpenOutlined /> },
        { key: 'reveal', label: '在资源管理器中打开' },
        { type: 'divider' },
        {
          key: 'tags',
          label: '标签',
          children: [
            ...buildCategoryItems(categories, 'tag:', null, categoryIds),
            ...(categories.length ? [{ type: 'divider' as const }] : []),
            { key: 'newtag', label: '新建标签并添加…', icon: <PlusOutlined /> },
          ],
        },
        { type: 'divider' },
        { key: 'props', label: '属性', icon: <InfoCircleOutlined /> },
        { key: 'clearVisual', label: '清除视觉标签', icon: <DeleteOutlined /> },
        ...(coverOverride
          ? [
              { type: 'divider' as const },
              {
                key: 'resetCover',
                label: '恢复默认缩略图',
                icon: <ReloadOutlined />,
              },
            ]
          : []),
      ];

  const onMenuClick: MenuProps['onClick'] = ({ key, domEvent }) => {
    domEvent.stopPropagation();
    if (key === 'open') return onOpen();
    if (isSample) {
      if (key === 'props') {
        message.info('这是示例文件夹，仅用于演示');
      }
      return;
    }
    if (key === 'reveal') return onReveal();
    if (key === 'newtag') return onCreateAndAdd();
    if (key === 'props') return onShowProps();
    if (key === 'clearVisual') return onClearVisual();
    if (key === 'resetCover') {
      setFolderCover(rootId, folder.name, null);
      message.success('已恢复默认缩略图');
      return;
    }
    if (key.startsWith('tag:')) {
      const id = key.slice(4);
      if (categoryIds.includes(id))
        removeFolderFromCategory(rootId, folder.name, id);
      else addFolderToCategory(rootId, folder.name, id);
    }
  };

  const menu = { items: menuItems, onClick: onMenuClick };

  return (
    <Dropdown trigger={['contextMenu']} menu={menu}>
      <li
        data-guide={isSample ? 'library-sample-folder' : 'library-folder-card'}
        className={`lib-card-cv relative bg-app-surface rounded-md border-[1px] overflow-hidden group ${
          selectMode && selected
            ? 'border-ant-color-primary ring-1 ring-ant-color-primary'
            : 'border-app-border-1'
        }`}
      >
        <button
          onClick={selectMode ? onToggle : onOpen}
          className="block w-full text-left"
          title={folder.name}
        >
          <FolderCover
            name={folder.name}
            coverPath={effectiveCover || folder.coverPath}
            coverKind={
              effectiveCover
                ? getMediaKind(effectiveCover) || 'image'
                : folder.coverKind
            }
            onError={handleCoverError}
            wrapperClassName="w-full h-[9rem]"
            className="object-cover w-full h-full transition-transform group-hover:scale-105"
          />
          <div className="px-2 py-2">
            <p className="truncate text-sm" title={folder.name}>
              {folder.name}
            </p>
            <p className="text-xs text-app-text-5 mt-0.5">
              {folder.mediaCount} 个媒体
            </p>
          </div>
        </button>
        <span className="absolute left-1 top-1">
          {selectMode ? (
            <Checkbox checked={selected} className="pointer-events-none" />
          ) : (
            categoryIds.length > 0 && (
              <span className="text-xs text-white bg-[rgba(0,0,0,0.5)] rounded-sm px-1 py-[0.05rem]">
                {categoryIds.length} 标签
              </span>
            )
          )}
        </span>
        {recognized && (
          <span
            title="已视觉识别"
            className="absolute right-1 top-1 z-10 flex h-4 w-4 items-center justify-center rounded-full bg-violet-500 text-white shadow"
          >
            <EyeOutlined className="text-[10px] leading-none" />
          </span>
        )}
        <PlatformBadge platform={platform} />
        {isSample && (
          <span className="absolute left-1 bottom-1 rounded bg-black/55 px-1 text-[10px] leading-4 text-white">
            示例
          </span>
        )}
      </li>
    </Dropdown>
  );
};
