import { getErrorMessage } from '../utils/error';
import {
  LeftOutlined,
  RightOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { App, Breadcrumb, Button, Empty, Input, Modal, Select } from 'antd';
import { dialog } from '@tauri-apps/api';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { PageHeader } from '../components/PageHeader';
import {
  ALL_CATEGORY_ID,
  CategorySidebar,
  UNCLASSIFIED_CATEGORY_ID,
} from '../components/library/CategorySidebar';
import { FolderDetail } from '../components/library/FolderDetail';
import { FolderGrid } from '../components/library/FolderGrid';
import {
  SAMPLE_LIBRARY_CATEGORIES,
  SAMPLE_LIBRARY_FOLDERS,
  SampleFolderDetail,
} from '../components/library/SampleLibrary';
import { useRealGuideStore } from '../stores/real-guide';
import {
  EMPTY_CATEGORIES,
  collectCategorySubtree,
  useLibraryStore,
} from '../stores/library';
import { DEFAULT_ROOT_ID, useLibraryRootsStore } from '../stores/library-roots';
import { useSettingsStore } from '../stores/settings';
import {
  LibraryRootFolder,
  LibrarySubFolder,
  RootSummaryProgress,
  readRootSummaryCache,
  summarizeLibraryRootProgressive,
  writeRootSummaryCache,
} from '../utils/library';

import { useAgentSnapshotContext } from '../hooks/useAgentSnapshotContext';
import { onAgentLibraryChanged } from '../services/agent-library';

/** 本地库：分类管理 saveDirBase 下的一级文件夹，浏览已下载媒体 */
export const LibraryPage: React.FC = () => {
  const { message } = App.useApp();
  const saveDirBase = useSettingsStore((s) => s.download.saveDirBase);
  const activeRootId = useLibraryRootsStore((s) => s.activeRootId);
  const roots = useLibraryRootsStore((s) => s.roots);
  const setActiveRoot = useLibraryRootsStore((s) => s.setActiveRoot);
  const addRoot = useLibraryRootsStore((s) => s.addRoot);
  const renameRoot = useLibraryRootsStore((s) => s.renameRoot);
  const removeRoot = useLibraryRootsStore((s) => s.removeRoot);
  const isExternal = activeRootId !== DEFAULT_ROOT_ID;
  const rootPath = isExternal
    ? roots.find((r) => r.id === activeRootId)?.path || ''
    : saveDirBase;
  const categories = useLibraryStore(
    (s) => s.categoriesByRoot[activeRootId] ?? EMPTY_CATEGORIES,
  );

  const [selectedId, setSelectedId] = useState<string>(ALL_CATEGORY_ID);
  const [rootFolders, setRootFolders] = useState<LibraryRootFolder[]>([]);
  const [loading, setLoading] = useState(false);
  const [scanProgress, setScanProgress] = useState<RootSummaryProgress | null>(
    null,
  );
  const [progressDelayed, setProgressDelayed] = useState(false);
  const scanAbortRef = useRef<AbortController | null>(null);
  const scanSeqRef = useRef(0);
  const scanning = scanProgress !== null;
  // 增量检查通常几百毫秒内完成：延迟一点再显示进度条，避免每次启动闪一下
  useEffect(() => {
    if (!scanning) {
      setProgressDelayed(false);
      return;
    }
    const timer = window.setTimeout(() => setProgressDelayed(true), 350);
    return () => window.clearTimeout(timer);
  }, [scanning]);
  const [keyword, setKeyword] = useState('');
  const [opened, setOpened] = useState<LibraryRootFolder | null>(null);
  // 空库 / 本地库引导时展示示例文件夹，不读写磁盘
  const libraryGuideActive = useRealGuideStore((s) => s.tour?.id === 'library');
  const sampleMode =
    !loading &&
    activeRootId === DEFAULT_ROOT_ID &&
    (rootFolders.length === 0 || libraryGuideActive);
  /** 进详情时的文件夹顺序快照：打标签会让当前文件夹退出筛选，但上/下仍按快照走 */
  const [navFolders, setNavFolders] = useState<LibraryRootFolder[]>([]);
  const [subStack, setSubStack] = useState<LibrarySubFolder[]>([]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  useAgentSnapshotContext('library', 'library', {
    view: opened ? 'folder' : sampleMode ? 'sample' : 'root',
    folder: opened && !opened.sample
      ? { name: opened.name, path: opened.path, platform: opened.platform }
      : undefined,
    subfolder: opened && !opened.sample ? subStack[subStack.length - 1]?.path : undefined,
    scanning,
  });

  const [addOpen, setAddOpen] = useState(false);
  const [newRootName, setNewRootName] = useState('');
  const [newRootPath, setNewRootPath] = useState('');
  const [manageOpen, setManageOpen] = useState(false);

  const switchRoot = (id: string) => {
    setActiveRoot(id);
    setSelectedId(ALL_CATEGORY_ID);
    setOpened(null);
    setNavFolders([]);
    setSubStack([]);
  };
  const openAddRoot = () => {
    setNewRootName('');
    setNewRootPath('');
    setAddOpen(true);
  };
  const pickRootDir = async () => {
    try {
      const dir = await dialog.open({ directory: true, title: '选择库根目录' });
      if (typeof dir === 'string') {
        setNewRootPath(dir);
        setNewRootName(
          (prev) => prev || dir.split(/[\\/]/).filter(Boolean).pop() || dir,
        );
      }
    } catch (err) {
      message.error(getErrorMessage(err) || '选择目录失败');
    }
  };
  const confirmAddRoot = () => {
    if (!newRootPath) {
      message.error('请先选择目录');
      return;
    }
    const id = addRoot(newRootName || newRootPath, newRootPath);
    setAddOpen(false);
    switchRoot(id);
  };

  // 切换库根时回到「全部」并关闭已打开的文件夹
  useEffect(() => {
    setSelectedId(ALL_CATEGORY_ID);
    setOpened(null);
    setNavFolders([]);
    setSubStack([]);
  }, [activeRootId]);

  const loadFolders = useCallback(
    async (refresh = false) => {
      if (!rootPath) {
        scanAbortRef.current?.abort();
        setRootFolders([]);
        setScanProgress(null);
        setLoading(false);
        return;
      }
      // 使上一次未完成的扫描作废
      scanAbortRef.current?.abort();
      const controller = new AbortController();
      scanAbortRef.current = controller;
      const seq = ++scanSeqRef.current;

      // 先用上次会话持久化的摘要立即显示（不再每次启动都干等全量扫描）
      const cached = refresh ? null : readRootSummaryCache(rootPath);
      const hasCached = !!cached && cached.length > 0;
      if (hasCached) {
        setRootFolders(cached);
        setLoading(false);
      } else {
        setLoading(true);
      }
      setScanProgress({ done: 0, total: 0 });

      try {
        const final = await summarizeLibraryRootProgressive(
          rootPath,
          {
            onListed: (listed) => {
              if (seq !== scanSeqRef.current) return;
              setScanProgress({ done: 0, total: listed.length });
              // 缓存里已不存在的文件夹先移除；新增的文件夹随扫描完成逐个出现
              const validPaths = new Set(listed.map((f) => f.path));
              setRootFolders((prev) => {
                const kept = prev.filter((f) => validPaths.has(f.path));
                return kept.length === prev.length ? prev : kept;
              });
              if (listed.length === 0) {
                setRootFolders([]);
                setLoading(false);
              }
            },
            onFolder: (folder) => {
              if (seq !== scanSeqRef.current) return;
              setRootFolders((prev) => {
                const idx = prev.findIndex((f) => f.path === folder.path);
                if (idx >= 0) {
                  const next = prev.slice();
                  next[idx] = folder;
                  return next;
                }
                return [...prev, folder];
              });
            },
            onProgress: (p) => {
              if (seq === scanSeqRef.current) setScanProgress(p);
            },
          },
          controller.signal,
          { cached, forceFull: refresh },
        );
        if (seq !== scanSeqRef.current) return;
        setRootFolders(final);
        writeRootSummaryCache(rootPath, final);
      } catch (err: unknown) {
        if (seq !== scanSeqRef.current) return;
        log.error(err);
        message.error(
          getErrorMessage(err) || '读取保存目录失败，请检查设置中的保存路径',
        );
        if (!hasCached) setRootFolders([]);
      } finally {
        if (seq === scanSeqRef.current) {
          setLoading(false);
          setScanProgress(null);
        }
      }
    },
    [rootPath, message],
  );

  useEffect(() => {
    loadFolders(false);
    return () => {
      scanAbortRef.current?.abort();
    };
  }, [loadFolders]);

  useEffect(() => onAgentLibraryChanged.listen(({ rootIds, removed }) => {
    if (!rootIds.includes(activeRootId)) return;
    if (removed?.rootId === activeRootId && opened?.name === removed.folderName) {
      setOpened(null);
      setSubStack([]);
    }
    void loadFolders(false);
  }), [activeRootId, loadFolders, opened?.name]);

  const displayCategories = useMemo(
    () => (sampleMode ? [...SAMPLE_LIBRARY_CATEGORIES, ...categories] : categories),
    [sampleMode, categories],
  );
  const allRootFolders = useMemo(
    () => (sampleMode ? [...SAMPLE_LIBRARY_FOLDERS, ...rootFolders] : rootFolders),
    [sampleMode, rootFolders],
  );

  const counts = useMemo(() => {
    const assigned = new Set(displayCategories.flatMap((c) => c.folders));
    const byId: Record<string, number> = {};
    for (const category of displayCategories) {
      const subtree = collectCategorySubtree(displayCategories, category.id);
      byId[category.id] = allRootFolders.filter((folder) =>
        displayCategories.some(
          (c) => subtree.has(c.id) && c.folders.includes(folder.name),
        ),
      ).length;
    }
    return {
      all: allRootFolders.length,
      unclassified: allRootFolders.filter((f) => !assigned.has(f.name)).length,
      byId,
    };
  }, [allRootFolders, displayCategories]);

  const filteredFolders = useMemo(() => {
    let list = allRootFolders;
    if (selectedId === UNCLASSIFIED_CATEGORY_ID) {
      const assigned = new Set(displayCategories.flatMap((c) => c.folders));
      list = list.filter((f) => !assigned.has(f.name));
    } else if (selectedId !== ALL_CATEGORY_ID) {
      const subtree = collectCategorySubtree(displayCategories, selectedId);
      list = list.filter((f) =>
        displayCategories.some(
          (c) => subtree.has(c.id) && c.folders.includes(f.name),
        ),
      );
    }
    const kw = keyword.trim().toLowerCase();
    if (kw) {
      list = list.filter((f) => f.name.toLowerCase().includes(kw));
    }
    return list;
  }, [allRootFolders, displayCategories, selectedId, keyword]);

  const handleSelectCategory = (id: string) => {
    setSelectedId(id);
    setOpened(null);
    setNavFolders([]);
    setSubStack([]);
  };

  /** 打开文件夹时快照当前列表顺序，供详情页上/下导航使用 */
  const openFolder = (folder: LibraryRootFolder) => {
    setNavFolders(filteredFolders);
    setOpened(folder);
    setSubStack([]);
  };

  const currentDir = subStack.length
    ? subStack[subStack.length - 1].path
    : opened?.path || '';

  const backToLibrary = () => {
    setOpened(null);
    setNavFolders([]);
    setSubStack([]);
  };
  const openedIndex = opened
    ? navFolders.findIndex((f) => f.path === opened.path)
    : -1;
  const goPrevFolder = () => {
    if (openedIndex > 0) {
      setOpened(navFolders[openedIndex - 1]);
      setSubStack([]);
    }
  };
  const goNextFolder = () => {
    if (openedIndex >= 0 && openedIndex < navFolders.length - 1) {
      setOpened(navFolders[openedIndex + 1]);
      setSubStack([]);
    }
  };
  const goUpOne = () => {
    if (subStack.length > 0) setSubStack((prev) => prev.slice(0, -1));
    else backToLibrary();
  };

  const breadcrumbItems = [
    {
      title: <a onClick={backToLibrary}>本地库</a>,
    },
    ...(opened
      ? [
          {
            title:
              subStack.length > 0 ? (
                <a onClick={() => setSubStack([])}>{opened.name}</a>
              ) : (
                opened.name
              ),
          },
        ]
      : []),
    ...subStack.map((folder, index) => ({
      title:
        index === subStack.length - 1 ? (
          folder.name
        ) : (
          <a onClick={() => setSubStack((prev) => prev.slice(0, index + 1))}>
            {folder.name}
          </a>
        ),
    })),
  ];

  return (
    <div className="flex flex-col h-screen">
      <PageHeader />
      {!rootPath ? (
        <Empty
          className="mt-24"
          description={
            isExternal
              ? '该库根路径无效，请在「管理库根」里检查或重新选择'
              : '尚未设置保存目录，请先到「设置 → 下载」中设置保存路径'
          }
        />
      ) : (
        <div className="flex-1 min-h-0 flex gap-2 pb-4">
          {!sidebarCollapsed && (
            <CategorySidebar
              rootId={activeRootId}
              selectedId={selectedId}
              onSelect={handleSelectCategory}
              counts={counts}
              categories={displayCategories}
              header={
                <div
                  data-guide="library-roots"
                  className="flex items-center gap-1"
                >
                  <Select
                    size="small"
                    className="flex-1 min-w-0"
                    value={activeRootId}
                    onChange={(v) => {
                      if (v === '__add__') {
                        openAddRoot();
                        return;
                      }
                      switchRoot(v);
                    }}
                    options={[
                      { value: DEFAULT_ROOT_ID, label: '下载目录' },
                      ...roots.map((r) => ({ value: r.id, label: r.name })),
                      { value: '__add__', label: '＋ 添加库根…' },
                    ]}
                  />
                  <Button
                    size="small"
                    icon={<SettingOutlined />}
                    title="管理库根"
                    onClick={() => setManageOpen(true)}
                  />
                </div>
              }
            />
          )}
          <button
            type="button"
            data-guide="library-sidebar-toggle"
            aria-label={sidebarCollapsed ? '展开标签树' : '折叠标签树'}
            title={sidebarCollapsed ? '展开标签树' : '折叠标签树'}
            onClick={() => setSidebarCollapsed((v) => !v)}
            className="flex w-7 shrink-0 items-center justify-center rounded-md border border-app-border-2 bg-app-surface text-app-text-5 transition-colors hover:text-app-text-1"
          >
            {sidebarCollapsed ? <RightOutlined /> : <LeftOutlined />}
          </button>
          <section
            className="flex-1 min-w-0 flex flex-col"
            aria-label="本地库内容"
          >
            {opened && (
              <div className="flex items-center gap-3 pb-3">
                <Breadcrumb items={breadcrumbItems} />
                <div className="ml-auto flex shrink-0 gap-2">
                  <Button size="small" onClick={goUpOne}>
                    上一级
                  </Button>
                  {subStack.length > 0 && (
                    <Button size="small" onClick={backToLibrary}>
                      返回库
                    </Button>
                  )}
                </div>
              </div>
            )}
            {opened ? (
              opened.sample ? (
                <SampleFolderDetail
                  folder={opened}
                  hasPrev={openedIndex > 0}
                  hasNext={
                    openedIndex >= 0 && openedIndex < navFolders.length - 1
                  }
                  onPrev={goPrevFolder}
                  onNext={goNextFolder}
                />
              ) : (
                <FolderDetail
                  dir={currentDir}
                  rootId={activeRootId}
                  rootPath={rootPath}
                  isExternal={isExternal}
                  rootFolderName={opened.name}
                  hasPrevFolder={openedIndex > 0}
                  hasNextFolder={
                    openedIndex >= 0 && openedIndex < navFolders.length - 1
                  }
                  onPrevFolder={goPrevFolder}
                  onNextFolder={goNextFolder}
                  onOpenFolder={(folder) =>
                    setSubStack((prev) => [...prev, folder])
                  }
                />
              )
            ) : (
              <>
                {sampleMode && (
                  <div
                    data-guide="library-samples"
                    className="mb-2 rounded-md border border-dashed border-app-border-2 bg-app-surface-2 px-3 py-2 text-xs leading-relaxed text-app-text-5"
                  >
                    {rootFolders.length === 0
                      ? '当前本地库还没有真实内容，先显示 3 个示例文件夹帮你了解界面；下载或出现真实内容后示例会自动隐藏。'
                      : '当前正在播放本地库引导，临时显示 3 个示例文件夹；退出引导后示例会自动隐藏。'}
                  </div>
                )}
                <div className="flex-1 min-h-0">
                  <FolderGrid
                    rootId={activeRootId}
                    rootPath={rootPath}
                    isExternal={isExternal}
                    folders={filteredFolders}
                    loading={loading}
                    scanProgress={progressDelayed ? scanProgress : null}
                    keyword={keyword}
                    onKeywordChange={setKeyword}
                    onOpen={openFolder}
                    onRefresh={() => loadFolders(true)}
                  />
                </div>
              </>
            )}
          </section>
        </div>
      )}

      <Modal
        open={addOpen}
        title="添加库根"
        okText="添加"
        cancelText="取消"
        onOk={confirmAddRoot}
        onCancel={() => setAddOpen(false)}
        destroyOnClose
      >
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-sm text-app-text-4">名称</span>
            <Input
              value={newRootName}
              placeholder="给这个库起个名字"
              onChange={(e) => setNewRootName(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="w-14 shrink-0 text-sm text-app-text-4">目录</span>
            <Input
              value={newRootPath}
              placeholder="选择本地目录"
              readOnly
              onClick={pickRootDir}
            />
            <Button onClick={pickRootDir}>选择…</Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={manageOpen}
        title="管理库根"
        footer={null}
        onCancel={() => setManageOpen(false)}
      >
        <div className="mb-2 text-sm text-app-text-4">
          下载目录（默认，不可移除）
        </div>
        {roots.length === 0 ? (
          <div className="text-sm text-app-text-5">还没有外部库根</div>
        ) : (
          <div className="space-y-2">
            {roots.map((r) => (
              <div key={r.id} className="flex items-center gap-2">
                <Input
                  size="small"
                  defaultValue={r.name}
                  onBlur={(e) => renameRoot(r.id, e.target.value)}
                  className="w-40 shrink-0"
                />
                <span
                  className="min-w-0 flex-1 truncate text-xs text-app-text-5"
                  title={r.path}
                >
                  {r.path}
                </span>
                <Button size="small" danger onClick={() => removeRoot(r.id)}>
                  移除
                </Button>
              </div>
            ))}
          </div>
        )}
        <div className="mt-3 text-xs text-app-text-5">
          移除只删除配置，不会删除磁盘里的文件。
        </div>
      </Modal>
    </div>
  );
};
