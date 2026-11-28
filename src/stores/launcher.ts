import { nanoid } from 'nanoid';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createTauriFileStorage } from './persist/tauri-file-storage';

export type LauncherEntryKind = 'exe' | 'folder' | 'shortcut';

/** 默认启动器库：旧数据升级后归入这里 */
export const DEFAULT_LAUNCHER_LIBRARY_ID = 'default';

export interface LauncherLibrary {
  id: string;
  name: string;
  order: number;
}

export interface LauncherEntry {
  id: string;
  /** 所属启动器库 */
  libraryId: string;
  path: string;
  name: string;
  kind: LauncherEntryKind;
  iconMode: 'auto' | 'custom';
  /** 自定义图标文件绝对路径（iconMode === 'custom' 时有效） */
  customIcon?: string;
  tagIds: string[];
  order: number;
  createdAt: number;
}

export interface LauncherTag {
  id: string;
  /** 所属启动器库 */
  libraryId: string;
  name: string;
  parentId: string | null;
  order: number;
}

export type LauncherTagDropMode = 'before' | 'after' | 'child' | 'root';

/** 启动器内部拖动（启动项 / 标签） */
export interface LauncherDragPayload {
  kind: 'entry' | 'tag';
  id: string;
}

interface LauncherStore {
  /** 功能总开关：默认关闭，在设置里开启后才显示侧栏入口 */
  featureEnabled: boolean;
  libraries: LauncherLibrary[];
  activeLibraryId: string;
  entries: LauncherEntry[];
  tags: LauncherTag[];
  setFeatureEnabled: (enabled: boolean) => void;
  setActiveLibrary: (id: string) => void;
  addLibrary: (name: string) => string;
  renameLibrary: (id: string, name: string) => void;
  /** 仅删除配置（条目/标签），绝不删除磁盘文件 */
  removeLibrary: (id: string) => void;
  addEntry: (input: {
    path: string;
    name: string;
    kind: LauncherEntryKind;
  }) => string;
  updateEntry: (id: string, patch: Partial<Omit<LauncherEntry, 'id'>>) => void;
  removeEntry: (id: string) => void;
  setEntryTags: (id: string, tagIds: string[]) => void;
  /** 把 draggedId 移到 targetId 前面（同一库内） */
  moveEntry: (draggedId: string, targetId: string) => void;
  addTag: (name: string, parentId?: string | null) => string;
  renameTag: (id: string, name: string) => void;
  /** 拖动标签：排序 / 变成目标子标签 / 移回根级（targetId 在 root 时忽略） */
  moveTag: (
    draggedId: string,
    targetId: string | null,
    mode: LauncherTagDropMode,
  ) => void;
  /** 删除标签及其所有子标签；条目只解除关联，不删除 */
  removeTag: (id: string) => void;
}

function nextEntryOrder(entries: LauncherEntry[]): number {
  return entries.reduce((max, e) => Math.max(max, e.order), -1) + 1;
}

function nextTagOrder(tags: LauncherTag[], parentId: string | null): number {
  return (
    tags
      .filter((t) => t.parentId === parentId)
      .reduce((max, t) => Math.max(max, t.order), -1) + 1
  );
}

function nextLibraryOrder(libraries: LauncherLibrary[]): number {
  return libraries.reduce((max, l) => Math.max(max, l.order), -1) + 1;
}

/** 标签自身 + 所有后代 id */
export function collectTagSubtree(
  tags: LauncherTag[],
  id: string,
): Set<string> {
  const out = new Set<string>([id]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const tag of tags) {
      if (tag.parentId && out.has(tag.parentId) && !out.has(tag.id)) {
        out.add(tag.id);
        changed = true;
      }
    }
  }
  return out;
}

type PersistedLauncher = Pick<
  LauncherStore,
  'featureEnabled' | 'libraries' | 'activeLibraryId' | 'entries' | 'tags'
>;

const DEFAULT_LIBRARY: LauncherLibrary = {
  id: DEFAULT_LAUNCHER_LIBRARY_ID,
  name: '默认库',
  order: 0,
};

export const useLauncherStore = create(
  persist<LauncherStore, [], [], PersistedLauncher>(
    (set, get) => ({
      featureEnabled: false,
      libraries: [DEFAULT_LIBRARY],
      activeLibraryId: DEFAULT_LAUNCHER_LIBRARY_ID,
      entries: [],
      tags: [],
      setFeatureEnabled: (enabled) => set({ featureEnabled: enabled }),
      setActiveLibrary: (id) => {
        if (!get().libraries.some((l) => l.id === id)) return;
        set({ activeLibraryId: id });
      },
      addLibrary: (name) => {
        const trimmed = name.trim();
        if (!trimmed) throw new Error('库名不能为空');
        const id = nanoid();
        set((s) => ({
          libraries: [
            ...s.libraries,
            { id, name: trimmed, order: nextLibraryOrder(s.libraries) },
          ],
          activeLibraryId: id,
        }));
        return id;
      },
      renameLibrary: (id, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        set((s) => ({
          libraries: s.libraries.map((l) =>
            l.id === id ? { ...l, name: trimmed } : l,
          ),
        }));
      },
      removeLibrary: (id) => {
        const { libraries, activeLibraryId } = get();
        if (libraries.length <= 1) return;
        const nextLibraries = libraries.filter((l) => l.id !== id);
        set({
          libraries: nextLibraries,
          entries: get().entries.filter((e) => e.libraryId !== id),
          tags: get().tags.filter((t) => t.libraryId !== id),
          activeLibraryId:
            activeLibraryId === id ? nextLibraries[0].id : activeLibraryId,
        });
      },
      addEntry: ({ path, name, kind }) => {
        const id = nanoid();
        const trimmed = name.trim() || path.split(/[\\/]/).pop() || path;
        const libraryId = get().activeLibraryId;
        set((s) => ({
          entries: [
            ...s.entries,
            {
              id,
              libraryId,
              path,
              name: trimmed,
              kind,
              iconMode: 'auto',
              tagIds: [],
              order: nextEntryOrder(
                s.entries.filter((e) => e.libraryId === libraryId),
              ),
              createdAt: Date.now(),
            },
          ],
        }));
        return id;
      },
      updateEntry: (id, patch) => {
        set((s) => ({
          entries: s.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)),
        }));
      },
      removeEntry: (id) => {
        set((s) => ({ entries: s.entries.filter((e) => e.id !== id) }));
      },
      setEntryTags: (id, tagIds) => {
        const unique = [...new Set(tagIds)];
        set((s) => ({
          entries: s.entries.map((e) =>
            e.id === id ? { ...e, tagIds: unique } : e,
          ),
        }));
      },
      moveEntry: (draggedId, targetId) => {
        if (draggedId === targetId) return;
        const all = get().entries;
        const dragged = all.find((e) => e.id === draggedId);
        if (!dragged) return;
        const family = all
          .filter((e) => e.libraryId === dragged.libraryId)
          .sort((a, b) => a.order - b.order);
        const from = family.findIndex((e) => e.id === draggedId);
        if (from < 0) return;
        const [moved] = family.splice(from, 1);
        const to = family.findIndex((e) => e.id === targetId);
        family.splice(to < 0 ? family.length : to, 0, moved);
        const orderById = new Map(family.map((e, i) => [e.id, i]));
        set({
          entries: all.map((e) =>
            orderById.has(e.id)
              ? { ...e, order: orderById.get(e.id) as number }
              : e,
          ),
        });
      },
      addTag: (name, parentId = null) => {
        const trimmed = name.trim();
        if (!trimmed) throw new Error('标签名不能为空');
        if (parentId && !get().tags.some((t) => t.id === parentId)) {
          throw new Error('父标签不存在');
        }
        const id = nanoid();
        const libraryId = get().activeLibraryId;
        set((s) => ({
          tags: [
            ...s.tags,
            {
              id,
              libraryId,
              name: trimmed,
              parentId,
              order: nextTagOrder(
                s.tags.filter((t) => t.libraryId === libraryId),
                parentId,
              ),
            },
          ],
        }));
        return id;
      },
      renameTag: (id, name) => {
        const trimmed = name.trim();
        if (!trimmed) return;
        set((s) => ({
          tags: s.tags.map((t) => (t.id === id ? { ...t, name: trimmed } : t)),
        }));
      },
      moveTag: (draggedId, targetId, mode) => {
        const all = get().tags;
        const dragged = all.find((t) => t.id === draggedId);
        if (!dragged) return;
        const family = all.filter((t) => t.libraryId === dragged.libraryId);
        const target =
          mode === 'root' || !targetId
            ? undefined
            : family.find((t) => t.id === targetId);
        if (mode !== 'root' && !target) return;
        // 不能拖到自己或自己的后代下面
        if (target && collectTagSubtree(family, draggedId).has(target.id)) {
          return;
        }
        let parentId: string | null;
        if (mode === 'root') parentId = null;
        else if (mode === 'child') parentId = target?.id ?? null;
        else parentId = target?.parentId ?? null;

        const siblings = family
          .filter((t) => t.parentId === parentId && t.id !== draggedId)
          .sort((a, b) => a.order - b.order);
        let index: number;
        if (mode === 'child' || mode === 'root' || !target) {
          index = siblings.length;
        } else {
          const ti = siblings.findIndex((t) => t.id === target.id);
          index = ti < 0 ? siblings.length : mode === 'after' ? ti + 1 : ti;
        }
        const reordered = [...siblings];
        reordered.splice(index, 0, { ...dragged, parentId });
        const orderById = new Map(reordered.map((t, i) => [t.id, i]));
        set({
          tags: all.map((t) => {
            if (t.id === draggedId) {
              return { ...t, parentId, order: orderById.get(t.id) ?? 0 };
            }
            const order = orderById.get(t.id);
            return order === undefined ? t : { ...t, order };
          }),
        });
      },
      removeTag: (id) => {
        const all = get().tags;
        const tag = all.find((t) => t.id === id);
        const family = tag
          ? all.filter((t) => t.libraryId === tag.libraryId)
          : all;
        const descendants = collectTagSubtree(family, id);
        set((s) => ({
          tags: s.tags.filter((t) => !descendants.has(t.id)),
          entries: s.entries.map((e) =>
            e.tagIds.some((t) => descendants.has(t))
              ? { ...e, tagIds: e.tagIds.filter((t) => !descendants.has(t)) }
              : e,
          ),
        }));
      },
    }),
    {
      name: 'launcher',
      storage: createTauriFileStorage(),
      version: 2,
      migrate: (persisted, version) => {
        const state = persisted as Partial<PersistedLauncher>;
        if (!state) return state as PersistedLauncher;
        if (version < 2) {
          const lib = DEFAULT_LIBRARY;
          return {
            ...state,
            libraries: [lib],
            activeLibraryId: lib.id,
            entries: (state.entries || []).map((e) => ({
              ...e,
              libraryId: lib.id,
            })),
            tags: (state.tags || []).map((t) => ({
              ...t,
              libraryId: lib.id,
            })),
          } as PersistedLauncher;
        }
        return state as PersistedLauncher;
      },
      partialize: (state) => ({
        featureEnabled: state.featureEnabled,
        libraries: state.libraries,
        activeLibraryId: state.activeLibraryId,
        entries: state.entries,
        tags: state.tags,
      }),
    },
  ),
);
