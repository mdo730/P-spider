import { invoke } from '@tauri-apps/api';
import type { PlatformSource } from '../platforms';
import { confirmationFailure } from './agent-confirmation';
import {
  DEFAULT_ROOT_ID,
  resolveRootPath,
  useLibraryRootsStore,
} from '../stores/library-roots';
import { useSettingsStore } from '../stores/settings';
import { EventEmitter } from '../utils/event';
import type { ActionContext, ActionResult } from './agent-live-actions';

export type LibraryPermission = 'read' | 'confirm' | 'full';

export function agentLibraryPermission(): LibraryPermission {
  const value = useSettingsStore.getState().agentSnapshot?.libraryPermission;
  return value === 'full' || value === 'confirm' ? value : 'read';
}

export const onAgentLibraryChanged = new EventEmitter<{
  rootIds: string[];
  removed?: { rootId: string; folderName: string };
}>();
const collator = new Intl.Collator('zh-CN', {
  numeric: true,
  sensitivity: 'base',
});

interface NativeFolder {
  name: string;
  modifiedAt?: number;
}

export interface AuthorFolder extends NativeFolder {
  rootId: string;
  aliases: string[];
  author?: {
    platform?: string;
    id?: string;
    username?: string;
    displayName?: string;
  };
}

export interface AuthorHistory {
  platform: string;
  userId: string;
  usernames: string[];
  displayNames: string[];
  recordCount: number;
  lastLocalDownloadAt?: number | null;
}

export interface LibraryArgs {
  rootId?: string;
  query?: string;
  offset?: number;
  limit?: number;
  folderName?: string;
  destinationRootId?: string;
  destinationName?: string;
  mode?: 'auto' | 'migration' | 'manual';
  planId?: string;
  platform?: PlatformSource;
  accountId?: string;
  username?: string;
}

function roots() {
  return [
    { id: DEFAULT_ROOT_ID, name: '默认库' },
    ...useLibraryRootsStore
      .getState()
      .roots.map(({ id, name }) => ({ id, name })),
  ].filter(({ id }) => Boolean(resolveRootPath(id)));
}

export function authorNameKey(name: string) {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (kana) =>
      String.fromCharCode(kana.charCodeAt(0) - 0x60),
    )
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

export function authorNameAliases(name: string) {
  const base = name
    .replace(/(?:[-_\s]+copy|[-_\s]*副本)(?:\s*\d+)?$|[（(]\d+[）)]$/i, '')
    .trim();
  const named = [...base.matchAll(/[（(【[]([^）)】\]]+)[）)】\]]/g)].map(
    (match) => match[1],
  );
  const outside = base.replace(/[（(【[][^）)】\]]+[）)】\]]/g, '').trim();
  return [
    ...new Set([
      ...(base !== name ? [base] : []),
      ...named,
      ...(outside !== base ? [outside] : []),
    ]),
  ].filter((value) => /\p{L}/u.test(value));
}

export const getNativeFolders = (root: string) =>
  invoke<NativeFolder[]>('agent_library_folders', { root });

export async function authorHistory(root: string, names: string[], verifyFiles = false, includeMerged = false) {
  const all = await invoke<Record<string, AuthorHistory[]>>('hist_author_folders', {
    root, names, verifyFiles, includeMerged,
  });
  // Older history rows can lack an ID. Join a username-only row only when
  // exactly one recorded stable account owns that handle.
  for (const [folder, entries] of Object.entries(all)) {
    const identities = entries.filter(({ userId }) => userId);
    const handles = entries.filter(({ userId }) => !userId);
    const unmatched = handles.filter((entry) => {
      const candidates = identities.filter((identity) =>
        identity.platform === entry.platform && identity.usernames.some((name) =>
          entry.usernames.some((handle) => name.toLowerCase() === handle.toLowerCase()),
        ),
      );
      if (candidates.length !== 1) return true;
      const [identity] = candidates;
      identity.recordCount += entry.recordCount;
      identity.displayNames = [...new Set([...identity.displayNames, ...entry.displayNames])];
      identity.lastLocalDownloadAt = Math.max(
        identity.lastLocalDownloadAt ?? 0, entry.lastLocalDownloadAt ?? 0,
      ) || null;
      return false;
    });
    all[folder] = [...identities, ...unmatched].sort((a, b) =>
      b.recordCount - a.recordCount ||
      `${a.platform}:${a.userId}:${a.usernames[0]}`.localeCompare(
        `${b.platform}:${b.userId}:${b.usernames[0]}`,
      ),
    );
  }
  return all;
}

export async function scanAuthors(
  rootId: string,
  root: string,
): Promise<AuthorFolder[]> {
  const folders = await getNativeFolders(root);
  const history = await authorHistory(root, folders.map(({ name }) => name));
  return folders.map((folder) => {
    const entries = Object.prototype.hasOwnProperty.call(history, folder.name)
      ? history[folder.name]
      : [];
    const [entry] = entries;
    return {
      ...folder,
      rootId,
      aliases: [
        ...new Set([
          ...authorNameAliases(folder.name),
          ...(entries.length === 1 ? [...entry.displayNames.slice(0, 4), ...entry.usernames.slice(0, 4)] : []),
        ]),
      ],
      author: entries.length === 1
        ? {
            platform: entry.platform,
            id: entry.userId || undefined,
            username: entry.usernames[0],
            displayName: entry.displayNames[0],
          }
        : undefined,
    };
  });
}

export function suggestDuplicates(folders: AuthorFolder[]) {
  const groups = new Map<
    string,
    { reason: string; evidence: string; folders: AuthorFolder[] }
  >();
  const eventSuffix = /(?:[!！]|\s)\s*\d{1,2}\s*일페(?:\s+[A-Z]\d{1,3}(?:[-–]\d{1,3})?)?$/iu;
  const eventNames = new Set(folders.flatMap(({ name }) => eventSuffix.test(name)
    ? [authorNameKey(name.replace(eventSuffix, ''))] : []));
  for (const folder of folders) {
    const names = new Set([folder.name, ...folder.aliases].map(authorNameKey));
    const signals: [string, string, string][] = [...names]
      .filter((name) =>
        /[\p{Script=Han}\p{Script=Hiragana}]/u.test(name)
          ? name.length >= 2
          : name.length >= 4,
      )
      .map((name) => [
        `name:${name}`,
        '目录名或别名在统一假名、空格、符号后相同',
        name,
      ]);
    const account = folder.author?.id || folder.author?.username;
    const eventName = authorNameKey(folder.name.replace(eventSuffix, ''));
    if (eventName.length >= 4 && eventNames.has(eventName)) {
      signals.push([ `event:${eventName}`, '目录名去除活动和摊位后缀后相同', eventName ]);
    }
    if (folder.author?.platform && account) {
      const identity = `${folder.author.platform}:${account.toLowerCase()}`;
      signals.push([
        `account:${identity}`,
        '下载历史中的平台与作者账号匹配',
        identity,
      ]);
    }
    for (const [groupKey, reason, evidence] of signals) {
      const group = groups.get(groupKey) ?? { reason, evidence, folders: [] };
      group.folders.push(folder);
      groups.set(groupKey, group);
    }
  }
  const seen = new Set<string>();
  return [...groups.entries()]
    .filter(([, group]) => group.folders.length > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([, group]) => {
      const id = JSON.stringify(
        group.folders.map(({ rootId, name }) => [rootId, name]),
      );
      if (seen.has(id)) return [];
      seen.add(id);
      return [group];
    });
}

function paginate<T>(items: T[], args: LibraryArgs) {
  const offset = args.offset ?? 0;
  const limit = args.limit ?? 15;
  return {
    total: items.length,
    offset,
    nextOffset: offset + limit < items.length ? offset + limit : null,
    items: items.slice(offset, offset + limit),
  };
}

async function queryLibrary(
  method: string,
  args: LibraryArgs,
): Promise<ActionResult> {
  const configured = roots();
  const id = args.rootId ?? useLibraryRootsStore.getState().activeRootId;
  const selected =
    id === 'all' ? configured : configured.filter((root) => root.id === id);
  if (!selected.length)
    return { status: 'failed', message: '找不到已配置的库根。' };
  const scans = await Promise.allSettled(
    selected.map(({ id }) => scanAuthors(id, resolveRootPath(id))),
  );
  const inaccessibleRoots = selected.filter(
    (_, index) => scans[index].status === 'rejected',
  );
  if (inaccessibleRoots.length === scans.length)
    return { status: 'failed', message: '无法读取选定库根。' };
  const folders = scans
    .flatMap((scan) => (scan.status === 'fulfilled' ? scan.value : []))
    .sort(
      (a, b) =>
        collator.compare(a.name, b.name) || a.rootId.localeCompare(b.rootId),
    );
  const query = authorNameKey(args.query ?? '');
  const accepts = (folder: AuthorFolder) =>
    !query ||
    [folder.name, ...folder.aliases].some((name) => authorNameKey(name).includes(query));
  const meta = {
    rootId: id,
    roots: configured,
    inaccessibleRoots,
    scannedAt: new Date().toISOString(),
  };
  if (method === 'find_library_duplicate_authors') {
    const candidates = suggestDuplicates(folders).filter((group) =>
      group.folders.some(accepts),
    );
    const { items, ...page } = paginate(candidates, args);
    return {
      status: 'done',
      data: {
        ...meta,
        ...page,
        groups: items.map((group) => ({
          ...group,
          folderCount: group.folders.length,
          folders: group.folders.slice(0, 16),
        })),
      },
    };
  }
  const { items, ...page } = paginate(folders.filter(accepts), args);
  return { status: 'done', data: { ...meta, ...page, folders: items } };
}

const activeOperations = new Set<string>();

async function changeLibrary(
  method: string,
  args: LibraryArgs,
  context: ActionContext,
): Promise<ActionResult> {
  const permission = agentLibraryPermission();
  if (permission === 'read')
    return { status: 'denied', message: '本地库权限为只读。' };
  const { rootId, folderName, destinationRootId, destinationName } = args;
  const operation =
    method === 'trash_library_folder'
      ? 'trash'
      : method === 'move_library_folder'
        ? 'move'
        : 'copy';
  if (!rootId || !folderName || (operation !== 'trash' && !destinationRootId)) {
    return { status: 'failed', message: '操作缺少库根 ID 或目录名。' };
  }
  const root = resolveRootPath(rootId);
  const dest = destinationRootId
    ? resolveRootPath(destinationRootId)
    : undefined;
  if (!root || (operation !== 'trash' && !dest))
    return { status: 'failed', message: '只能操作已配置的库根。' };
  const key = `${rootId}:${folderName.toLowerCase()}`;
  if (activeOperations.has(key))
    return { status: 'failed', message: '该目录已有一个操作正在执行。' };
  activeOperations.add(key);
  try {
    const folder = (await getNativeFolders(root)).find(
      (item) => item.name === folderName,
    );
    if (!folder)
      return { status: 'failed', message: '请先查询库根内的实际目录名。' };
    if (permission === 'confirm') {
      const configured = roots();
      const label = (id: string | undefined) =>
        configured.find((item) => item.id === id)?.name || id;
      const title =
        operation === 'trash'
          ? '将目录移入回收站'
          : operation === 'copy'
            ? '复制库目录'
            : '移动库目录';
      const from = `「${label(rootId)} / ${folderName}」`;
      const description =
        operation === 'trash'
          ? `将 ${from} 移入 Windows 回收站。`
          : `将 ${from} ${operation === 'copy' ? '复制' : '移动'}到「${label(destinationRootId)} / ${destinationName || folderName}」。目标重名时会停止。`;
      const refused = confirmationFailure(await context.confirm(title, description));
      if (refused) return refused;
    }
    await context.progress('running');
    const now = agentLibraryPermission();
    if (
      !context.active() ||
      now === 'read' ||
      (permission === 'full' && now !== 'full') ||
      resolveRootPath(rootId) !== root ||
      (dest && resolveRootPath(destinationRootId!) !== dest)
    ) {
      return {
        status: 'denied',
        message: '库根或操作权限已变化，请重新发起。',
      };
    }
    await invoke('agent_library_folder_action', {
      operation,
      root,
      name: folderName,
      expectedModifiedAt: folder.modifiedAt,
      destinationRoot: dest,
      destinationName,
    });
    onAgentLibraryChanged.emit({
      rootIds: destinationRootId ? [rootId, destinationRootId] : [rootId],
      removed: operation === 'copy' ? undefined : { rootId, folderName },
    });
    return {
      status: 'done',
      data: {
        operation,
        rootId,
        folderName,
        destinationRootId,
        destinationName: dest ? destinationName || folderName : undefined,
      },
    };
  } finally {
    activeOperations.delete(key);
  }
}

export async function handleAgentLibrary(
  method: string,
  args: LibraryArgs,
  context: ActionContext,
) {
  if (
    method === 'list_library_author_folders' ||
    method === 'find_library_duplicate_authors'
  ) {
    await context.progress('running');
    return queryLibrary(method, args);
  }
  return changeLibrary(method, args, context);
}
