import { invoke, path } from '@tauri-apps/api';
import { nanoid } from 'nanoid';
import { useDownloadStore } from '../stores/download';
import { normalizePath } from '../stores/download-history';
import { resolveRootPath } from '../stores/library-roots';
import { AriaStatus } from '../utils/aria2';
import { invalidateTraceCache } from '../utils/library/trace';
import { confirmationFailure } from './agent-confirmation';
import { agentLibraryPermission, onAgentLibraryChanged } from './agent-library';
import type { LibraryArgs } from './agent-library';
import type { ActionContext, ActionResult } from './agent-live-actions';
import { withoutDownloadWrites } from './download-routing';

interface FileCopy {
  name: string;
  hasHistory: boolean;
}

interface DuplicateGroup {
  directory: string[];
  bytes: number;
  sha256: string;
  files: FileCopy[];
}

interface DuplicatePlan {
  rootId: string;
  root: string;
  folderName: string;
  postFolder?: string;
  expiresAt: number;
  filesScanned: number;
  groups: DuplicateGroup[];
}

interface Selection {
  directory: string[];
  bytes: number;
  sha256: string;
  keep: string;
  copies: string[];
}

export interface FileDuplicateArgs extends LibraryArgs {
  postFolder?: string;
  groupIds?: number[];
  keepName?: string;
}

const plans = new Map<string, DuplicatePlan>();
const scanning = new Set<string>();
const applying = new Set<string>();

const numbered = (name: string) => /^[0-9]{2,4}_/.test(name);

function recommendation(group: DuplicateGroup) {
  const linked = group.files.filter((file) => file.hasHistory);
  if (linked.length === 1) return { keep: linked[0].name, reason: '有下载历史' };
  if (linked.length > 1) return { keep: undefined, reason: '多个副本有下载历史，保留这些副本' };
  const named = group.files.filter((file) => numbered(file.name));
  if (named.length === 1) return { keep: named[0].name, reason: '唯一带附件编号的名称，需确认' };
  return { keep: undefined, reason: '请指定保留文件' };
}

function page(planId: string, plan: DuplicatePlan, args: FileDuplicateArgs): ActionResult {
  const offset = args.offset ?? 0;
  const limit = Math.min(args.limit ?? 2, 2);
  return {
    status: 'done',
    data: {
      planId,
      rootId: plan.rootId,
      folderName: plan.folderName,
      postFolder: plan.postFolder,
      filesScanned: plan.filesScanned,
      expiresAt: plan.expiresAt,
      total: plan.groups.length,
      nextOffset: offset + limit < plan.groups.length ? offset + limit : null,
      groups: plan.groups.slice(offset, offset + limit).map((group, i) => {
        const { keep, reason } = recommendation(group);
        const manageable = group.files.length <= 21;
        const candidates = group.files.filter((file) => !file.hasHistory && file.name !== keep);
        return {
          groupId: offset + i + 1,
          directory: group.directory,
          bytesPerFile: group.bytes,
          sha256: group.sha256,
          fileCount: group.files.length,
          files: group.files.slice(0, 21),
          suggestedKeep: keep,
          basis: reason,
          suggestedRecycle: keep && manageable ? candidates.map((file) => file.name) : [],
          recyclableBytes: keep && manageable ? candidates.length * group.bytes : 0,
          needsUserChoice: keep === undefined,
          groupTooLarge: !manageable,
        };
      }),
    },
  };
}

function availablePlan(id: string | undefined) {
  const plan = id ? plans.get(id) : undefined;
  return plan && plan.expiresAt > Date.now() && resolveRootPath(plan.rootId) === plan.root ? plan : undefined;
}

async function preview(args: FileDuplicateArgs, context: ActionContext): Promise<ActionResult> {
  if (args.planId) {
    const plan = availablePlan(args.planId);
    return plan ? page(args.planId, plan, args) : { status: 'failed', message: '查重预览已过期或库根已变化。' };
  }
  const { rootId, folderName, postFolder } = args;
  const root = rootId && resolveRootPath(rootId);
  if (!rootId || !root || !folderName)
    return { status: 'failed', message: '请指定已配置库根和一级作者目录。' };
  const scope = JSON.stringify([rootId, folderName, postFolder]);
  if (scanning.size >= 2 || scanning.has(scope))
    return { status: 'failed', message: '查重扫描正在运行，请稍后查询。' };
  scanning.add(scope);
  try {
    await context.progress('running');
    const scan = await invoke<{ filesScanned: number; groups: DuplicateGroup[] }>(
      'agent_library_scan_duplicate_files', { root, folderName, postFolder },
    );
    if (!context.active() || resolveRootPath(rootId) !== root)
      return { status: 'denied', message: '实时访问或库根已变化。' };
    for (const id of plans.keys()) {
      if (!availablePlan(id)) plans.delete(id);
    }
    if (plans.size >= 8) {
      const oldest = plans.keys().next().value;
      if (oldest) plans.delete(oldest);
    }
    const planId = nanoid();
    const plan = { rootId, root, folderName, postFolder, ...scan, expiresAt: Date.now() + 600_000 };
    plans.set(planId, plan);
    return page(planId, plan, args);
  } finally {
    scanning.delete(scope);
  }
}

function resolveSelections(plan: DuplicatePlan, ids: number[], keepName?: string): Selection[] {
  if (!ids.length || ids.length > 5 || new Set(ids).size !== ids.length ||
    (keepName !== undefined && ids.length !== 1)) throw new Error('请选择 1 到 5 个不同的查重组。');
  return ids.map((id) => {
    const group = plan.groups[id - 1];
    if (!group || group.files.length > 21) throw new Error('查重组不存在或含有过多文件。');
    const keep = keepName ?? recommendation(group).keep;
    if (!keep || !group.files.some((file) => file.name === keep))
      throw new Error('请先确认一个准确的保留文件名。');
    const copies = group.files.filter((file) => file.name !== keep && !file.hasHistory).map((file) => file.name);
    if (!copies.length) throw new Error('这个查重组没有可回收的无历史副本。');
    return { directory: group.directory, bytes: group.bytes, sha256: group.sha256, keep, copies };
  });
}

async function apply(args: FileDuplicateArgs, context: ActionContext): Promise<ActionResult> {
  const { planId, groupIds, keepName } = args;
  if (agentLibraryPermission() === 'read') return { status: 'denied', message: '本地库权限为只读。' };
  const plan = availablePlan(planId);
  if (!plan || !planId || !groupIds) return { status: 'failed', message: '请先生成有效的查重预览。' };
  if (applying.has(planId)) return { status: 'failed', message: '这份预览已有回收操作正在执行。' };
  applying.add(planId);
  try {
    const selections = resolveSelections(plan, groupIds, keepName);
    const count = selections.reduce((sum, item) => sum + item.copies.length, 0);
    if (count > 20) return { status: 'failed', message: '每次最多回收 20 个副本。' };
    const description = selections.map((group) =>
      '在 ' + (group.directory.join('/') || '作者目录顶层') + ' 保留 ' + group.keep +
      '，回收 ' + group.copies.join('、'),
    ).join('。');
    const refused = confirmationFailure(await context.confirm(
      '回收 ' + count + ' 个相同内容的副本',
      '作者目录「' + plan.folderName + '」。' + description + '。',
    ));
    if (refused) return refused;
    await context.progress('running');
    const result = await withoutDownloadWrites(async () => {
      if (!context.active() || agentLibraryPermission() === 'read' || availablePlan(planId) !== plan)
        return { status: 'denied' as const, message: '库根、预览或权限已变化。' };
      const folders = new Set<string>();
      const candidatePaths = new Set<string>();
      for (const group of selections) {
        const dir = await path.join(plan.root, plan.folderName, ...group.directory);
        folders.add(normalizePath(dir));
        for (const file of group.copies) candidatePaths.add(normalizePath(await path.join(dir, file)));
      }
      for (const task of useDownloadStore.getState().downloadTasks) {
        const dir = normalizePath(task.dir);
        if (!folders.has(dir)) continue;
        if ([AriaStatus.Active, AriaStatus.Waiting, AriaStatus.Paused].includes(task.status) ||
          (task.status === AriaStatus.Complete && candidatePaths.has(normalizePath(dir + '/' + task.fileName))))
          return { status: 'conflict' as const, message: '文件仍被下载任务使用，请重新预览。', data: {} };
      }
      if (!context.active() || agentLibraryPermission() === 'read' || availablePlan(planId) !== plan)
        return { status: 'denied' as const, message: '库根、预览或权限已变化。' };
      plans.delete(planId);
      const data = await invoke<{ recycled: string[][]; failed?: string[]; remaining: string[][] }>(
        'agent_library_recycle_duplicate_files',
        { root: plan.root, folderName: plan.folderName, selections },
      );
      if (data.recycled.length) {
        invalidateTraceCache();
        onAgentLibraryChanged.emit({ rootIds: [plan.rootId] });
      }
      return data.failed
        ? { status: 'conflict' as const, message: '操作提前停止，请核对已回收和剩余文件后重新预览。', data }
        : { status: 'done' as const, data };
    });
    return result ?? { status: 'conflict', message: '应用有下载正在提交，请稍后再试。', data: {} };
  } finally {
    applying.delete(planId);
  }
}

export function handleLibraryFileDuplicates(method: string, args: FileDuplicateArgs, context: ActionContext) {
  return method === 'plan_library_file_duplicates' ? preview(args, context) : apply(args, context);
}
