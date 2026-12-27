import { getErrorMessage } from '../utils/error';
import {
  AppstoreAddOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  LeftOutlined,
  RightOutlined,
  SearchOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import {
  App,
  Button,
  Dropdown,
  Empty,
  Input,
  MenuProps,
  Modal,
  Select,
} from 'antd';
import { dialog, fs, invoke } from '@tauri-apps/api';
import { getCurrent } from '@tauri-apps/api/window';
import clsx from 'clsx';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { PageHeader } from '../components/PageHeader';
import { EntryEditModal } from '../components/launcher/EntryEditModal';
import { LauncherEntryIcon } from '../components/launcher/LauncherEntryIcon';
import {
  LAUNCHER_ALL_ID,
  LAUNCHER_UNCLASSIFIED_ID,
  LauncherTagSidebar,
} from '../components/launcher/LauncherTagSidebar';
import {
  DEFAULT_LAUNCHER_LIBRARY_ID,
  LauncherDragPayload,
  LauncherEntry,
  LauncherEntryKind,
  LauncherTag,
  collectTagSubtree,
  useLauncherStore,
} from '../stores/launcher';
import { useRealGuideStore } from '../stores/real-guide';
import { DropTarget, hitTestTarget, isTauri } from '../utils/drop-target';
import { cacheImageFile } from '../utils/image-cache';
import { showInFolder } from '../utils/shell';

export type LauncherDropTarget =
  | { kind: 'entry'; id: string }
  | { kind: 'tagEntry'; id: string }
  | {
      kind: 'tag';
      id: string;
      mode: 'before' | 'after' | 'child';
      invalid?: boolean;
    }
  | { kind: 'root' };

type TagEditState =
  | { mode: 'create'; parentId: string | null }
  | { mode: 'rename'; tag: LauncherTag };

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|ico)$/i;

/** 启动器为空（新用户）或播放引导时展示的示例标签与启动项（不读写磁盘） */
const SAMPLE_LAUNCHER_TAGS: LauncherTag[] = [
  {
    id: 'sample-launcher-tag-tool',
    libraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
    name: '示例·工具',
    parentId: null,
    order: -2,
  },
  {
    id: 'sample-launcher-tag-game',
    libraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
    name: '示例·游戏',
    parentId: null,
    order: -1,
  },
  {
    id: 'sample-launcher-tag-game-pc',
    libraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
    name: '单机',
    parentId: 'sample-launcher-tag-game',
    order: 0,
  },
];

const SAMPLE_LAUNCHER_ENTRIES: LauncherEntry[] = [
  {
    id: 'sample-launcher-entry-tool',
    libraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
    path: 'sample://launcher/tool.exe',
    name: '示例工具',
    kind: 'exe',
    iconMode: 'auto',
    tagIds: ['sample-launcher-tag-tool'],
    order: -3,
    createdAt: 0,
  },
  {
    id: 'sample-launcher-entry-folder',
    libraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
    path: 'sample://launcher/folder',
    name: '示例文件夹',
    kind: 'folder',
    iconMode: 'auto',
    tagIds: [],
    order: -2,
    createdAt: 0,
  },
  {
    id: 'sample-launcher-entry-shortcut',
    libraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
    path: 'sample://launcher/shortcut.lnk',
    name: '示例快捷方式',
    kind: 'shortcut',
    iconMode: 'auto',
    tagIds: ['sample-launcher-tag-game-pc'],
    order: -1,
    createdAt: 0,
  },
];

function isImagePath(filePath: string): boolean {
  return IMAGE_EXT.test(filePath);
}

/** 按扩展名判断文件类启动项（exe / 快捷方式） */
function classifyFile(
  path: string,
): { kind: 'exe' | 'shortcut'; name: string } | null {
  const base = path.split(/[\\/]/).filter(Boolean).pop() || path;
  if (/\.exe$/i.test(base)) {
    return { kind: 'exe', name: base.replace(/\.exe$/i, '') };
  }
  if (/\.(lnk|url)$/i.test(base)) {
    return { kind: 'shortcut', name: base.replace(/\.(lnk|url)$/i, '') };
  }
  return null;
}

/** 落点标签：命中优先，否则回退当前选中的自定义标签 */
function resolveTagId(
  hitTagId?: string,
  fallbackTagId?: string,
): string | undefined {
  if (hitTagId) return hitTagId;
  const custom = fallbackTagId
    ? useLauncherStore.getState().tags.some((t) => t.id === fallbackTagId)
    : false;
  if (!custom) {
    log.info('launcher drop 未命中标签，按未分类添加', { fallbackTagId });
  }
  return custom ? fallbackTagId : undefined;
}

/** 启动器：exe / 文件夹快捷启动，多标签树分类 */
export const LauncherPage: React.FC = () => {
  const { message, modal } = App.useApp();
  const entries = useLauncherStore((s) => s.entries);
  const tags = useLauncherStore((s) => s.tags);
  const libraries = useLauncherStore((s) => s.libraries);
  const activeLibraryId = useLauncherStore((s) => s.activeLibraryId);
  const setActiveLibrary = useLauncherStore((s) => s.setActiveLibrary);
  const addLibrary = useLauncherStore((s) => s.addLibrary);
  const renameLibrary = useLauncherStore((s) => s.renameLibrary);
  const removeLibrary = useLauncherStore((s) => s.removeLibrary);
  const addEntry = useLauncherStore((s) => s.addEntry);
  const updateEntry = useLauncherStore((s) => s.updateEntry);
  const setEntryTags = useLauncherStore((s) => s.setEntryTags);
  const removeEntry = useLauncherStore((s) => s.removeEntry);
  const moveEntry = useLauncherStore((s) => s.moveEntry);
  const addTag = useLauncherStore((s) => s.addTag);
  const renameTag = useLauncherStore((s) => s.renameTag);
  const moveTag = useLauncherStore((s) => s.moveTag);
  const removeTag = useLauncherStore((s) => s.removeTag);

  const [selectedTagId, setSelectedTagId] = useState(LAUNCHER_ALL_ID);
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState('');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [editEntry, setEditEntry] = useState<LauncherEntry | null>(null);
  const [tagEdit, setTagEdit] = useState<TagEditState | null>(null);
  const [tagName, setTagName] = useState('');
  const [libManageOpen, setLibManageOpen] = useState(false);
  const [newLibName, setNewLibName] = useState('');
  const selectedTagRef = useRef(selectedTagId);
  selectedTagRef.current = selectedTagId;
  const hoverTagRef = useRef<string | null>(null);
  const hoverDropTargetRef = useRef<DropTarget | null>(null);
  const [iconHoverEntryId, setIconHoverEntryId] = useState<string | null>(null);

  /** 当前库的启动项 / 标签（各库互相独立） */
  const activeEntries = useMemo(
    () => entries.filter((e) => e.libraryId === activeLibraryId),
    [entries, activeLibraryId],
  );
  const activeTags = useMemo(
    () => tags.filter((t) => t.libraryId === activeLibraryId),
    [tags, activeLibraryId],
  );
  const launcherGuideActive = useRealGuideStore((s) => s.tour?.id === 'launcher');
  const showSamples =
    (activeEntries.length === 0 && activeTags.length === 0) ||
    (launcherGuideActive && activeEntries.length === 0);
  const displayEntries = useMemo(
    () => (showSamples ? [...SAMPLE_LAUNCHER_ENTRIES, ...activeEntries] : activeEntries),
    [showSamples, activeEntries],
  );
  const displayTags = useMemo(
    () => (showSamples ? [...SAMPLE_LAUNCHER_TAGS, ...activeTags] : activeTags),
    [showSamples, activeTags],
  );

  // 切库后回到「全部」，避免停在上一个库的标签上
  useEffect(() => {
    setSelectedTagId(LAUNCHER_ALL_ID);
  }, [activeLibraryId]);

  // ---- 内部拖动（pointer 事件）：启动项排序 / 拖进标签；标签排序 / 拖成子标签 ----
  const dragSessionRef = useRef<{
    payload: LauncherDragPayload;
    startX: number;
    startY: number;
    active: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [dragUi, setDragUi] = useState<{
    payload: LauncherDragPayload;
    target: LauncherDropTarget | null;
    x: number;
    y: number;
  } | null>(null);

  const beginDrag = (
    payload: LauncherDragPayload,
    event: React.PointerEvent,
  ) => {
    if (event.button !== 0) return;
    dragSessionRef.current = {
      payload,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
  };

  useEffect(() => {
    const hitTest = (
      x: number,
      y: number,
      payload: LauncherDragPayload,
    ): LauncherDropTarget | null => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      if (!el) return null;
      if (el.closest('[data-launcher-root-drop]')) {
        return payload.kind === 'tag' ? { kind: 'root' } : null;
      }
      const tagEl = el.closest('[data-launcher-tag-id]') as HTMLElement | null;
      if (tagEl) {
        const id = tagEl.getAttribute('data-launcher-tag-id') || '';
        if (id === LAUNCHER_ALL_ID || id === LAUNCHER_UNCLASSIFIED_ID) {
          return null;
        }
        if (payload.kind === 'entry') return { kind: 'tagEntry', id };
        if (id === payload.id) return null;
        const tag = tags.find((t) => t.id === id);
        if (!tag) return null;
        const family = tags.filter((t) => t.libraryId === tag.libraryId);
        if (collectTagSubtree(family, payload.id).has(id)) {
          return { kind: 'tag', id, mode: 'child', invalid: true };
        }
        const rect = tagEl.getBoundingClientRect();
        const ratio = (y - rect.top) / rect.height;
        return {
          kind: 'tag',
          id,
          mode: ratio < 0.28 ? 'before' : ratio > 0.72 ? 'after' : 'child',
        };
      }
      const entryEl = el.closest(
        '[data-launcher-entry-id]',
      ) as HTMLElement | null;
      if (entryEl && payload.kind === 'entry') {
        const id = entryEl.getAttribute('data-launcher-entry-id') || '';
        if (id && id !== payload.id) return { kind: 'entry', id };
      }
      return null;
    };

    const performDrop = (
      payload: LauncherDragPayload,
      target: LauncherDropTarget | null,
    ) => {
      if (!target) return;
      if (payload.kind === 'entry') {
        const entry = entries.find((e) => e.id === payload.id);
        if (!entry) return;
        if (target.kind === 'tagEntry') {
          if (!entry.tagIds.includes(target.id)) {
            setEntryTags(entry.id, [...entry.tagIds, target.id]);
          }
        } else if (target.kind === 'entry') {
          moveEntry(entry.id, target.id);
        }
        return;
      }
      if (target.kind === 'root') moveTag(payload.id, null, 'root');
      else if (target.kind === 'tag' && !target.invalid) {
        moveTag(payload.id, target.id, target.mode);
      }
    };

    const onMove = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session) return;
      if (!session.active) {
        const dist = Math.hypot(
          event.clientX - session.startX,
          event.clientY - session.startY,
        );
        if (dist < 6) return;
        session.active = true;
      }
      if (event.cancelable) event.preventDefault();
      const target = hitTest(event.clientX, event.clientY, session.payload);
      setDragUi({
        payload: session.payload,
        target,
        x: event.clientX,
        y: event.clientY,
      });
    };

    const onUp = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session) return;
      dragSessionRef.current = null;
      if (!session.active) {
        setDragUi(null);
        return;
      }
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      const target = hitTest(event.clientX, event.clientY, session.payload);
      setDragUi(null);
      performDrop(session.payload, target);
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };
  }, [entries, tags, moveEntry, moveTag, setEntryTags]);

  // 外部文件拖拽时 DOM dragover 不一定触发，这里能记到就记；最终还有光标命中兜底
  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      const el = (event.target as Element | null)?.closest?.(
        '[data-launcher-tag-id]',
      );
      hoverTagRef.current = el?.getAttribute('data-launcher-tag-id') ?? null;
    };
    const clear = () => {
      hoverTagRef.current = null;
    };
    document.addEventListener('dragover', onDragOver, true);
    window.addEventListener('dragend', clear, true);
    return () => {
      document.removeEventListener('dragover', onDragOver, true);
      window.removeEventListener('dragend', clear, true);
    };
  }, []);

  const tagById = useMemo(
    () => new Map(displayTags.map((t) => [t.id, t])),
    [displayTags],
  );

  const subtreeMap = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const tag of displayTags) {
      map.set(tag.id, collectTagSubtree(displayTags, tag.id));
    }
    return map;
  }, [displayTags]);

  const sortedEntries = useMemo(
    () => [...displayEntries].sort((a, b) => a.order - b.order),
    [displayEntries],
  );

  const counts = useMemo(() => {
    const byId: Record<string, number> = {};
    for (const tag of displayTags) {
      const subtree = subtreeMap.get(tag.id) || new Set([tag.id]);
      byId[tag.id] = displayEntries.filter((e) =>
        e.tagIds.some((id) => subtree.has(id)),
      ).length;
    }
    return {
      all: displayEntries.length,
      unclassified: displayEntries.filter((e) => e.tagIds.length === 0).length,
      byId,
    };
  }, [displayEntries, displayTags, subtreeMap]);

  const filtered = useMemo(() => {
    let list = sortedEntries;
    if (selectedTagId === LAUNCHER_UNCLASSIFIED_ID) {
      list = list.filter((e) => e.tagIds.length === 0);
    } else if (selectedTagId !== LAUNCHER_ALL_ID) {
      const subtree = subtreeMap.get(selectedTagId);
      list = subtree
        ? list.filter((e) => e.tagIds.some((id) => subtree.has(id)))
        : [];
    }
    const kw = keyword.trim().toLowerCase();
    if (kw) {
      list = list.filter(
        (e) =>
          e.name.toLowerCase().includes(kw) ||
          e.tagIds.some((id) =>
            (tagById.get(id)?.name || '').toLowerCase().includes(kw),
          ),
      );
    }
    return list;
  }, [sortedEntries, selectedTagId, subtreeMap, keyword, tagById]);

  const launch = async (entry: LauncherEntry) => {
    if (!isTauri()) {
      message.info('启动功能仅在桌面版可用');
      return;
    }
    try {
      await invoke('launcher_open', { path: entry.path });
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '启动失败');
    }
  };

  const reveal = async (entry: LauncherEntry) => {
    try {
      await showInFolder(entry.path, entry.kind !== 'folder');
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '打开资源管理器失败');
    }
  };

  const addPrograms = async () => {
    try {
      const picked = await dialog.open({
        multiple: true,
        title: '选择程序或快捷方式',
        filters: [
          {
            name: '程序 / 快捷方式',
            extensions: ['exe', 'lnk', 'url'],
          },
        ],
      });
      const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
      files.forEach((path) => {
        const info = classifyFile(path);
        if (!info) return;
        addEntry({ path, name: info.name, kind: info.kind });
      });
      if (files.length > 0) {
        message.success(`已添加 ${files.length} 个启动项`);
      }
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '选择程序失败');
    }
  };

  const addFolder = async () => {
    try {
      const dir = await dialog.open({
        directory: true,
        title: '选择文件夹',
      });
      if (typeof dir !== 'string') return;
      const name = dir.split(/[\\/]/).filter(Boolean).pop() || dir;
      addEntry({ path: dir, name, kind: 'folder' });
      message.success('已添加文件夹');
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '选择文件夹失败');
    }
  };

  /** 拖入窗口的路径：exe/快捷方式直接收，文件夹用 readDir 探测；tagId 来自落点命中的标签行 */
  const addDroppedPaths = useCallback(
    async (paths: string[], tagId?: string) => {
      const targetTag = tagId
        ? useLauncherStore.getState().tags.find((t) => t.id === tagId)
        : undefined;
      const existing = new Set(
        useLauncherStore.getState().entries.map((e) => e.path.toLowerCase()),
      );
      let added = 0;
      let skipped = 0;
      for (const path of paths) {
        const file = classifyFile(path);
        let kind: LauncherEntryKind | null = file?.kind ?? null;
        if (!kind) {
          try {
            await fs.readDir(path);
            kind = 'folder';
          } catch {
            kind = null;
          }
        }
        if (!kind || existing.has(path.toLowerCase())) {
          skipped += 1;
          continue;
        }
        existing.add(path.toLowerCase());
        const base = path.split(/[\\/]/).filter(Boolean).pop() || path;
        const id = addEntry({
          path,
          name: file?.name || base,
          kind,
        });
        if (targetTag) setEntryTags(id, [targetTag.id]);
        added += 1;
      }
      if (added > 0) {
        message.success(
          `已添加 ${added} 项${targetTag ? `到「${targetTag.name}」` : ''}`,
        );
      }
      if (skipped > 0) {
        message.info(`跳过 ${skipped} 项（重复或不是 exe/快捷方式/文件夹）`);
      }
    },
    [addEntry, setEntryTags, message],
  );

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let lastHoverAt = 0;
    getCurrent()
      .onFileDropEvent((event) => {
        if (event.payload.type === 'hover') {
          // 拖动中持续记录落点（节流）；图片悬停卡片时高亮提示
          const now = Date.now();
          if (now - lastHoverAt < 120) return;
          lastHoverAt = now;
          const hasImage = event.payload.paths.some(isImagePath);
          void hitTestTarget().then((target) => {
            hoverDropTargetRef.current = target;
            setIconHoverEntryId(
              hasImage && target.entryId ? target.entryId : null,
            );
          });
          return;
        }
        if (event.payload.type === 'cancel') {
          hoverTagRef.current = null;
          hoverDropTargetRef.current = null;
          setIconHoverEntryId(null);
          return;
        }
        if (event.payload.type !== 'drop') return;
        const { paths } = event.payload;
        void (async () => {
          const domTag = hoverTagRef.current;
          const tauriHover = hoverDropTargetRef.current;
          hoverTagRef.current = null;
          hoverDropTargetRef.current = null;
          setIconHoverEntryId(null);

          const fresh = await hitTestTarget();
          const entryId = fresh.entryId || tauriHover?.entryId;
          const image = paths.find(isImagePath);
          if (entryId && image) {
            const entry = useLauncherStore
              .getState()
              .entries.find((e) => e.id === entryId);
            if (entry) {
              try {
                const cached = await cacheImageFile(
                  image,
                  'launcher-icons',
                  'custom',
                );
                updateEntry(entry.id, {
                  iconMode: 'custom',
                  customIcon: cached,
                });
                message.success(`已设为「${entry.name}」的图标`);
              } catch (err: unknown) {
                message.error(getErrorMessage(err) || '设置图标失败');
              }
              return;
            }
          }

          const tagId = resolveTagId(
            fresh.tagId || domTag || tauriHover?.tagId || undefined,
            selectedTagRef.current,
          );
          await addDroppedPaths(paths, tagId);
        })();
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [addDroppedPaths, updateEntry, message]);

  const openCreateTag = (parentId: string | null) => {
    setTagName('');
    setTagEdit({ mode: 'create', parentId });
  };

  const openRenameTag = (tag: LauncherTag) => {
    setTagName(tag.name);
    setTagEdit({ mode: 'rename', tag });
  };

  const confirmTagEdit = () => {
    if (!tagEdit) return;
    const name = tagName.trim();
    if (!name) {
      message.error('标签名不能为空');
      return;
    }
    try {
      if (tagEdit.mode === 'create') {
        addTag(name, tagEdit.parentId);
      } else {
        renameTag(tagEdit.tag.id, name);
      }
      setTagEdit(null);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '操作失败');
    }
  };

  const confirmRemoveTag = (tag: LauncherTag) => {
    const subtree = collectTagSubtree(tags, tag.id);
    modal.confirm({
      title: `删除标签「${tag.name}」？`,
      content:
        subtree.size > 1
          ? '其所有子标签也会被删除；启动项只会解除关联，不会被删除。'
          : '启动项只会解除关联，不会被删除。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removeTag(tag.id);
        if (subtree.has(selectedTagId)) setSelectedTagId(LAUNCHER_ALL_ID);
      },
    });
  };

  const confirmRemoveEntry = (entry: LauncherEntry) => {
    modal.confirm({
      title: `删除启动项「${entry.name}」？`,
      content: '只删除配置，不会删除磁盘上的程序或文件夹。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removeEntry(entry.id);
        if (selectedEntryId === entry.id) setSelectedEntryId(null);
      },
    });
  };

  const confirmAddLibrary = () => {
    const name = newLibName.trim();
    if (!name) {
      message.error('库名不能为空');
      return;
    }
    try {
      addLibrary(name);
      setNewLibName('');
      setSelectedTagId(LAUNCHER_ALL_ID);
      setSelectedEntryId(null);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '新建库失败');
    }
  };

  const confirmRemoveLibrary = (id: string, name: string) => {
    if (libraries.length <= 1) return;
    modal.confirm({
      title: `删除启动器库「${name}」？`,
      content:
        '会同时删除该库里的启动项和标签配置，但不会删除磁盘上的程序或文件夹。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => {
        removeLibrary(id);
        setSelectedTagId(LAUNCHER_ALL_ID);
        setSelectedEntryId(null);
      },
    });
  };

  const librarySwitcher = (
    <div
      data-guide="launcher-library-switcher"
      className="flex items-center gap-1 px-2 py-2 border-b-[1px] border-app-border-1"
    >
      <Select
        size="small"
        className="flex-1 min-w-0"
        value={activeLibraryId}
        onChange={(id) => setActiveLibrary(id)}
        options={libraries.map((l) => ({ value: l.id, label: l.name }))}
      />
      <Button
        size="small"
        icon={<SettingOutlined />}
        title="管理启动器库"
        onClick={() => setLibManageOpen(true)}
      />
    </div>
  );

  const dragGhostName = dragUi
    ? dragUi.payload.kind === 'entry'
      ? entries.find((e) => e.id === dragUi.payload.id)?.name
      : tags.find((t) => t.id === dragUi.payload.id)?.name
    : undefined;
  const dropTarget = dragUi?.target ?? null;

  return (
    <div className="flex flex-col h-screen">
      <PageHeader />
      <div className="flex-1 min-h-0 flex gap-2 pb-4">
        {!sidebarCollapsed && (
          <LauncherTagSidebar
            tags={displayTags}
            selectedId={selectedTagId}
            onSelect={(id) => {
              if (suppressClickRef.current) return;
              setSelectedTagId(id);
            }}
            counts={counts}
            header={librarySwitcher}
            dragPayload={dragUi?.payload ?? null}
            tagDropTarget={dropTarget?.kind === 'tag' ? dropTarget : null}
            entryOverTagId={
              dropTarget?.kind === 'tagEntry' ? dropTarget.id : null
            }
            rootDropActive={dropTarget?.kind === 'root'}
            onTagPointerDown={(event, tag) =>
              beginDrag({ kind: 'tag', id: tag.id }, event)
            }
            onAddRoot={() => openCreateTag(null)}
            onAddChild={(tag) => openCreateTag(tag.id)}
            onRename={openRenameTag}
            onRemove={confirmRemoveTag}
          />
        )}
        <button
          type="button"
          data-guide="launcher-sidebar-toggle"
          aria-label={sidebarCollapsed ? '展开标签树' : '折叠标签树'}
          title={sidebarCollapsed ? '展开标签树' : '折叠标签树'}
          onClick={() => setSidebarCollapsed((v) => !v)}
          className="flex w-7 shrink-0 items-center justify-center rounded-md border border-app-border-2 bg-app-surface text-app-text-5 transition-colors hover:text-app-text-1"
        >
          {sidebarCollapsed ? <RightOutlined /> : <LeftOutlined />}
        </button>
        <section
          className="flex-1 min-w-0 flex flex-col"
          aria-label="启动器内容"
        >
          {showSamples && (
            <div
              data-guide="launcher-samples"
              className="mb-2 rounded-md border border-dashed border-app-border-2 bg-app-surface-2 px-3 py-2 text-xs leading-relaxed text-app-text-5"
            >
              {activeEntries.length === 0
                ? '当前启动器还没有启动项，先显示 3 个示例启动项帮你了解界面；添加真实启动项后示例会自动隐藏。'
                : '当前正在播放启动器引导，临时显示 3 个示例启动项；退出引导后示例会自动隐藏。'}
            </div>
          )}
          <div
            data-guide="launcher-toolbar"
            className="flex flex-wrap items-center gap-2 pb-2"
          >
            <Input
              allowClear
              prefix={<SearchOutlined className="text-app-text-6" />}
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索名称或标签"
              className="w-56"
            />
            <span className="text-sm text-app-text-5">
              共 {displayEntries.length} 个
              {filtered.length !== displayEntries.length
                ? ` · 当前 ${filtered.length} 个`
                : ''}
            </span>
            <span className="text-xs text-app-text-6">
              支持把 exe / 快捷方式 / 文件夹拖进页面；图片拖到卡片上可设为图标
            </span>
            <span className="ml-auto" />
            <Button icon={<AppstoreAddOutlined />} onClick={addPrograms}>
              添加应用
            </Button>
            <Button icon={<FolderAddOutlined />} onClick={addFolder}>
              添加文件夹
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto pb-6">
            {filtered.length === 0 ? (
              <Empty
                className="mt-16"
                description={
                  displayEntries.length === 0
                    ? '还没有启动项，点右上角「添加应用 / 添加文件夹」，或直接拖入 exe / .lnk / .url'
                    : '没有匹配的启动项'
                }
              />
            ) : (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(9rem,10rem))] gap-3">
                {filtered.map((entry) => (
                  <EntryCard
                    key={entry.id}
                    entry={entry}
                    tags={displayTags}
                    selected={selectedEntryId === entry.id}
                    dragging={
                      dragUi?.payload.kind === 'entry' &&
                      dragUi.payload.id === entry.id
                    }
                    dropBefore={
                      dropTarget?.kind === 'entry' && dropTarget.id === entry.id
                    }
                    iconHover={iconHoverEntryId === entry.id}
                    onClick={() => {
                      if (suppressClickRef.current) return;
                      setSelectedEntryId(entry.id);
                    }}
                    onLaunch={() =>
                      entry.path.startsWith('sample://')
                        ? message.info('这是示例启动项，仅用于演示')
                        : launch(entry)
                    }
                    onReveal={() =>
                      entry.path.startsWith('sample://')
                        ? message.info('这是示例启动项，仅用于演示')
                        : reveal(entry)
                    }
                    onEdit={() =>
                      entry.path.startsWith('sample://')
                        ? message.info('这是示例启动项，仅用于演示')
                        : setEditEntry(entry)
                    }
                    onRemove={() =>
                      entry.path.startsWith('sample://')
                        ? message.info('这是示例启动项，仅用于演示')
                        : confirmRemoveEntry(entry)
                    }
                    onPointerDown={(e) =>
                      beginDrag({ kind: 'entry', id: entry.id }, e)
                    }
                  />
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>

      <EntryEditModal
        open={!!editEntry}
        entry={editEntry}
        tags={activeTags}
        onClose={() => setEditEntry(null)}
      />

      <Modal
        open={!!tagEdit}
        title={tagEdit?.mode === 'rename' ? '重命名标签' : '新建标签'}
        okText={tagEdit?.mode === 'rename' ? '保存' : '创建'}
        cancelText="取消"
        onOk={confirmTagEdit}
        onCancel={() => setTagEdit(null)}
        destroyOnClose
      >
        <Input
          autoFocus
          value={tagName}
          placeholder="标签名，如 游戏 / 工具"
          onChange={(e) => setTagName(e.target.value)}
          onPressEnter={confirmTagEdit}
        />
        {tagEdit?.mode === 'create' && tagEdit.parentId && (
          <p className="mt-2 text-xs text-app-text-5">
            将创建为「{tagById.get(tagEdit.parentId)?.name || '父标签'}
            」的子标签
          </p>
        )}
      </Modal>

      <Modal
        open={libManageOpen}
        title="管理启动器库"
        footer={null}
        onCancel={() => setLibManageOpen(false)}
      >
        <div className="space-y-2">
          {libraries.map((l) => (
            <div key={l.id} className="flex items-center gap-2">
              <Input
                size="small"
                defaultValue={l.name}
                onBlur={(e) => renameLibrary(l.id, e.target.value)}
                className="w-40 shrink-0"
              />
              <span className="min-w-0 flex-1 truncate text-xs text-app-text-5">
                {l.id === activeLibraryId
                  ? `当前 · ${activeEntries.length} 个启动项`
                  : `${entries.filter((e) => e.libraryId === l.id).length} 个启动项`}
              </span>
              <Button
                size="small"
                danger
                disabled={libraries.length <= 1}
                onClick={() => confirmRemoveLibrary(l.id, l.name)}
              >
                删除
              </Button>
            </div>
          ))}
        </div>
        <div className="mt-4 border-t-[1px] border-app-border-1 pt-3">
          <div className="mb-2 text-sm text-app-text-4">新建库</div>
          <div className="flex items-center gap-2">
            <Input
              size="small"
              value={newLibName}
              placeholder="例如：项目 / 游戏"
              onChange={(e) => setNewLibName(e.target.value)}
              onPressEnter={confirmAddLibrary}
            />
            <Button size="small" type="primary" onClick={confirmAddLibrary}>
              新建
            </Button>
          </div>
        </div>
        <div className="mt-3 text-xs text-app-text-5">
          每个库的启动项和标签相互独立；删除库只删除配置，不会删除磁盘里的文件。
        </div>
      </Modal>

      {dragUi && (
        <div
          className="pointer-events-none fixed z-[9999] max-w-[16rem] truncate rounded-md bg-gray-900/85 px-2 py-1 text-xs text-white shadow-lg"
          style={{ left: dragUi.x + 14, top: dragUi.y + 14 }}
        >
          {dragGhostName ||
            (dragUi.payload.kind === 'entry' ? '启动项' : '标签')}
        </div>
      )}
    </div>
  );
};

interface EntryCardProps {
  entry: LauncherEntry;
  tags: LauncherTag[];
  selected: boolean;
  dragging: boolean;
  /** 拖动到这张卡片前面 */
  dropBefore: boolean;
  /** 图片拖到卡片上：高亮提示可设为图标 */
  iconHover: boolean;
  onClick: () => void;
  onLaunch: () => void;
  onReveal: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onPointerDown: React.PointerEventHandler<HTMLLIElement>;
}

const EntryCard: React.FC<EntryCardProps> = ({
  entry,
  tags,
  selected,
  dragging,
  dropBefore,
  iconHover,
  onClick,
  onLaunch,
  onReveal,
  onEdit,
  onRemove,
  onPointerDown,
}) => {
  const tagNames = entry.tagIds
    .map((id) => tags.find((t) => t.id === id)?.name)
    .filter((name): name is string => !!name);

  const menu: MenuProps = {
    items: [
      { key: 'launch', label: '启动', icon: <FolderOpenOutlined /> },
      { key: 'reveal', label: '在资源管理器中显示' },
      { type: 'divider' },
      { key: 'edit', label: '编辑', icon: <EditOutlined /> },
      {
        key: 'remove',
        label: '删除',
        icon: <DeleteOutlined />,
        danger: true,
      },
    ],
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (key === 'launch') onLaunch();
      if (key === 'reveal') onReveal();
      if (key === 'edit') onEdit();
      if (key === 'remove') onRemove();
    },
  };

  return (
    <Dropdown trigger={['contextMenu']} menu={menu}>
      <li
        data-launcher-entry-id={entry.id}
        data-guide="launcher-entry-card"
        onClick={onClick}
        onDoubleClick={onLaunch}
        onPointerDown={onPointerDown}
        className={clsx(
          'relative cursor-grab select-none overflow-hidden rounded-md border-[1px] bg-app-surface transition-shadow hover:shadow-sm active:cursor-grabbing',
          selected
            ? 'border-ant-color-primary ring-1 ring-ant-color-primary'
            : 'border-app-border-1',
          iconHover && 'ring-2 ring-ant-color-primary',
          dragging && 'opacity-40',
        )}
        title={`${entry.name}\n${entry.path}`}
      >
        {dropBefore && (
          <span className="pointer-events-none absolute inset-y-0 left-0 z-20 w-0.5 bg-ant-color-primary" />
        )}
        <div className="h-[6.5rem] w-full overflow-hidden">
          <LauncherEntryIcon entry={entry} size={40} fill />
        </div>
        {iconHover && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[rgba(0,0,0,0.45)] px-2 text-center text-xs text-white">
            松手设为图标
          </div>
        )}
        <div className="px-2 pb-2">
          <p className="truncate text-center text-sm" title={entry.name}>
            {entry.name}
          </p>
          <div className="mt-1 flex h-4 flex-wrap justify-center gap-1 overflow-hidden">
            {tagNames.slice(0, 3).map((name) => (
              <span
                key={name}
                className="max-w-full truncate rounded bg-app-surface-2 px-1 text-[10px] leading-4 text-app-text-4"
              >
                {name}
              </span>
            ))}
          </div>
        </div>
      </li>
    </Dropdown>
  );
};
