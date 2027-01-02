import { validateMemoryArgs } from '../services/agent-memory';
import { fs, path } from '@tauri-apps/api';
import { appWindow, UserAttentionType } from '@tauri-apps/api/window';
import { App } from 'antd';
import { nanoid } from 'nanoid';
import { createElement, useEffect, useState } from 'react';
import type { RefObject } from 'react';
import {
  handleLiveAction,
  liveActionError,
} from '../services/agent-live-actions';
import type { SnapshotTarget } from '../services/agent-snapshot';
import type { HpoiMatch } from '../services/hpoi';
import type { PlatformSource } from '../platforms';
import type { ConfirmationFailure, PendingAgentConfirmation } from '../services/agent-confirmation';
import { useSettingsStore } from '../stores/settings';
import { HpoiMatchPreview } from '../components/figmemo/HpoiMatchPreview';

const operationFile =
  /^(call|running|progress|confirmation|executing|result)-([a-f0-9-]{36})\.json$/;

interface Command {
  schemaVersion: 1;
  id: string;
  session: string;
  method: string;
  args: Record<string, unknown>;
  expiresAt: number;
}

function validateArgs(command: Command) {
  const { args, method } = command;
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw new Error('无效的操作参数。');
  validateMemoryArgs(args);
  const { period, metric, kind, note, reference, companyId } = args;
  if (period !== undefined && (typeof period !== 'string' || !['today','yesterday','last7','last30'].includes(period)))
    throw new Error('统计日期范围无效。');
  if (metric !== undefined && (typeof metric !== 'string' || !['views','likes','bookmarks'].includes(metric)))
    throw new Error('排行指标无效。');
  const {
    id,
    probe,
    page,
    query,
    status,
    limit,
    postId,
    itemId,
    expectedItemId,
    rootId,
    offset,
    folderName,
    postFolder,
    groupIds,
    keepName,
    destinationRootId,
    destinationName,
    planId,
    mode,
    platform,
    accountId,
    username,
  } = args;
  for (const value of [method === 'get_library_download_route' ? undefined : id, page, status, postId, rootId, destinationRootId]) {
    if (
      value !== undefined &&
      (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value))
    ) {
      throw new Error('无效的记录 ID、页面或状态。');
    }
  }
  if (method === 'get_library_download_route' && id !== undefined &&
      (typeof id !== 'string' || !/^[A-Za-z0-9_:-]{1,100}$/.test(id)))
    throw new Error('无效的下载任务 ID。');
  if (
    query !== undefined &&
    (typeof query !== 'string' || query.length > 200 || !query.trim())
  )
    throw new Error('无效的搜索关键词。');
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 30)
  )
    throw new Error('无效的条数。');
  if (method === 'diagnose_pawchive_download' && (!id || (probe !== undefined && typeof probe !== 'boolean')))
    throw new Error('Pawchive 诊断参数无效。');
  if (method === 'open_page' && !page) throw new Error('操作缺少页面 ID。');
  if ((method === 'retry_download' || method === 'recheck_subscription') && !id)
    throw new Error('操作缺少记录 ID。');
  const positiveId = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  if (method === 'get_hpoi_product' || method === 'open_hpoi') {
    if ((method === 'open_hpoi' || itemId !== undefined) && !positiveId(itemId))
      throw new Error('HPOI 词条 ID 无效。');
    if (page !== undefined && page !== 'figmemo' && page !== 'moeyo')
      throw new Error('HPOI 来源页面无效。');
    if (companyId !== undefined && !positiveId(companyId))
      throw new Error('HPOI 厂商 ID 无效。');
  }
  if (method === 'list_hpoi_company_products' &&
      (!positiveId(companyId) || (typeof limit === 'number' && limit > 8)))
    throw new Error('HPOI 厂商 ID 或商品条数无效。');
  if (
    method === 'set_figmemo_hpoi_match' &&
    (!postId ||
      !positiveId(itemId) ||
      (expectedItemId !== null && !positiveId(expectedItemId)))
  )
    throw new Error('HPOI 关联参数有误。');
  if (
    offset !== undefined &&
    (typeof offset !== 'number' ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 1_000_000)
  ) {
    throw new Error('无效的分页位置。');
  }
  if (
    ((method === 'apply_library_author_merge' || method === 'recycle_library_duplicate_files' || planId !== undefined) &&
      (typeof planId !== 'string' || !/^[A-Za-z0-9_-]{21}$/.test(planId))) ||
    (mode !== undefined && mode !== 'auto' && mode !== 'migration' && mode !== 'manual')
  ) throw new Error('合并方案 ID 或模式无效。');
  if (groupIds !== undefined && (!Array.isArray(groupIds) ||
      groupIds.length < 1 || groupIds.length > 5 ||
      !groupIds.every((id) => Number.isInteger(id) && id >= 1 && id <= 10000))) {
    throw new Error('查重组编号无效。');
  }
  for (const name of [folderName, destinationName, postFolder, keepName]) {
    if (
      name !== undefined &&
      (typeof name !== 'string' ||
        !name.trim() ||
        name === '.' || name === '..' ||
        name.length > 255 ||
        /[\\/:*?"<>|]/.test(name))
    ) {
      throw new Error('请输入单个目录名。');
    }
  }
  if (platform !== undefined &&
      (typeof platform !== 'string' ||
        !['twitter', 'pixiv', 'pawchive', 'figmemo', 'moeyo', 'hpoi'].includes(platform)))
    throw new Error('无效的下载来源。');
  for (const value of [accountId, username]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim() ||
        value.length > 100 || Array.from(value).some((character) =>
          character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)))
      throw new Error('无效的下载账号。');
  }
  return {
    kind, note, reference, companyId,
    period,
    metric,
    id,
    probe,
    page,
    query,
    status,
    limit,
    postId,
    itemId,
    expectedItemId,
    rootId,
    offset,
    folderName,
    postFolder,
    groupIds,
    keepName,
    destinationRootId,
    destinationName,
    planId,
    mode,
    platform,
    accountId,
    username,
  } as {
    kind?: 'image' | 'idea' | 'preference';
    note?: string;
    reference?: string;
    period?: import('../services/agent-activity').Period;
    metric?: import('../services/agent-activity').Metric;
    id?: string;
    probe?: boolean;
    page?: string;
    query?: string;
    status?: string;
    limit?: number;
    postId?: string;
    itemId?: number;
    companyId?: number;
    expectedItemId?: number | null;
    rootId?: string;
    offset?: number;
    folderName?: string;
    postFolder?: string;
    groupIds?: number[];
    keepName?: string;
    destinationRootId?: string;
    destinationName?: string;
    planId?: string;
    mode?: 'auto' | 'migration' | 'manual';
    platform?: PlatformSource;
    accountId?: string;
    username?: string;
  };
}

async function writeRecord(directory: string, name: string, data: object) {
  const file = await path.join(directory, name);
  const temporary = `${file}.${nanoid(8)}.tmp`;
  try {
    await fs.writeTextFile(
      temporary,
      JSON.stringify({ schemaVersion: 1, ...data }),
    );
    await fs.renameFile(temporary, file);
  } catch (error) {
    await fs.removeFile(temporary).catch(() => undefined);
    throw error;
  }
}

export function useAgentLiveBridge(selected: RefObject<SnapshotTarget | null>) {
  const { modal } = App.useApp();
  const external = useSettingsStore((s) =>
    s.agentSnapshot?.allowLiveAccess === true ? s.agentSnapshot.directory : undefined,
  );
  const internal = useSettingsStore((s) => s.assistantAccess === true);
  const [privateInbox, setPrivateInbox] = useState<string>();
  // Internal consent must never turn on access for an external MCP client.
  useEffect(() => {
    if (!internal || external || privateInbox) return;
    void path.appDataDir()
      .then((base) => path.join(base, 'assistant-inbox'))
      .then(setPrivateInbox)
      .catch(() => undefined);
  }, [internal, external, privateInbox]);
  const inbox = external || (internal ? privateInbox : undefined);
  useEffect(() => {
    if (
      !inbox ||
      !('__TAURI__' in window || '__TAURI_INTERNALS__' in window)
    )
      return;
    const session = nanoid();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = 0;
    let heartbeatAt = 0;
    let cleanedAt = 0;
    const pending = new Map<string, PendingAgentConfirmation>();
    const active = () => {
      const { agentSnapshot: settings, assistantAccess } = useSettingsStore.getState();
      return (
        !controller.signal.aborted &&
        (external
          ? settings?.directory === inbox && settings.allowLiveAccess === true
          : assistantAccess === true && !(settings?.allowLiveAccess && settings.directory))
      );
    };

    const showConfirmation = (title: string, description: string, expiresAt: number, preview?: HpoiMatch) =>
      new Promise<true | ConfirmationFailure>((resolve) => {
        const closed = {
          status: 'denied',
          message: '实时连接关闭，确认已取消。',
          data: { reason: 'connection_closed' },
        } as const;
        if (!active()) {
          resolve(closed);
          return;
        }
        const abort = () => finish(closed);
        const finish = (result: true | ConfirmationFailure) => {
          clearTimeout(expiration);
          controller.signal.removeEventListener('abort', abort);
          dialog.destroy();
          resolve(result);
        };
        const dialog = modal.confirm({
          title: `智能体请求：${title}`,
          content: preview
            ? createElement(
                'div',
                null,
                createElement('p', null, description),
                createElement(HpoiMatchPreview, { match: preview }),
              )
            : description,
          okText: preview ? '确认替换' : '执行',
          cancelText: '取消',
          onOk: () => finish(true),
          onCancel: () => finish({
            status: 'denied',
            message: '用户取消了此次操作。',
            data: { reason: 'user_declined' },
          }),
        });
        const expiration = setTimeout(() => finish({
          status: 'timed_out',
          message: '等待 P-Spider 确认超时，请重新发起操作。',
          data: { reason: 'confirmation_timeout' },
        }), Math.max(0, expiresAt - Date.now()));
        controller.signal.addEventListener('abort', abort, { once: true });
        void (async () => {
          if (await appWindow.isFocused() || !active()) return;
          if (!(await appWindow.isVisible())) await appWindow.show();
          if (active()) await appWindow.requestUserAttention(UserAttentionType.Informational);
        })().catch(() => undefined);
      });

    const run = async (directory: string, id: string) => {
      const source = await path.join(directory, `call-${id}.json`);
      const claimed = await path.join(directory, `running-${id}.json`);
      try {
        await fs.renameFile(source, claimed);
      } catch {
        return;
      }
      const update = async (result: object, fileType = 'result') => {
        if (active())
          await writeRecord(directory, `${fileType}-${id}.json`, {
            id,
            session,
            updatedAt: Date.now(),
            ...result,
          });
      };
      try {
        const body = await fs.readTextFile(claimed);
        if (body.length > 4096) return;
        const command = JSON.parse(body) as Command | null;
        const now = Date.now();
        if (
          !active() ||
          command?.schemaVersion !== 1 ||
          command.id !== id ||
          command.session !== session ||
          !Number.isSafeInteger(command.expiresAt) ||
          command.expiresAt < now ||
          command.expiresAt > now + 20_000
        )
          return;
        let previousStatus: 'running' | 'awaiting_confirmation' | undefined;
        const progress = async (status: 'running' | 'awaiting_confirmation', data?: object) => {
          if (status === previousStatus) return;
          const fileType = status === 'awaiting_confirmation' ? 'confirmation'
            : previousStatus === 'awaiting_confirmation' ? 'executing' : 'progress';
          await update({ status, data }, fileType);
          previousStatus = status;
        };
        await update(
          await handleLiveAction(command.method, validateArgs(command), {
            selected: () => selected.current ?? undefined,
            active,
            pendingConfirmations: () => [...pending.values()],
            confirm: async (title, description, preview) => {
              const prompt = { id, title, expiresAt: Date.now() + 90_000 };
              pending.set(id, prompt);
              try {
                await progress('awaiting_confirmation', {
                  ...prompt,
                  instructions: '请切到 P-Spider 主窗口查看确认弹窗。',
                });
                return await showConfirmation(title, description, prompt.expiresAt, preview);
              } finally {
                pending.delete(id);
              }
            },
            progress,
          }),
        );
      } catch (error) {
        await update({
          status: 'failed',
          message: liveActionError(error),
        }).catch(() => undefined);
      } finally {
        await fs.removeFile(claimed).catch(() => undefined);
      }
    };

    const poll = async () => {
      try {
        if (!active()) return;
        const directory = await path.join(inbox, 'agent-rpc');
        const now = Date.now();
        if (now >= heartbeatAt) {
          await fs.createDir(directory, { recursive: true });
          await writeRecord(directory, 'session.json', {
            session,
            liveActionProtocol: 6,
            expiresAt: now + 8000,
          });
          heartbeatAt = now + 3000;
        }
        const cleanup = now >= cleanedAt;
        if (cleanup) cleanedAt = now + 60_000;
        for (const entry of await fs.readDir(directory)) {
          const match = entry.name?.match(operationFile);
          if (entry.children || !match || !active()) continue;
          const [, type, id] = match;
          if (type === 'call' && running < 4) {
            running++;
            void run(directory, id)
              .catch(() => undefined)
              .finally(() => {
                running--;
              });
          } else if (type !== 'call' && cleanup) {
            // Keep results long enough for the client to read them after confirmation.
            try {
              const file = await path.join(directory, entry.name!);
              const record = JSON.parse(await fs.readTextFile(file));
              const timestamp =
                type === 'running' ? record.expiresAt : record.updatedAt;
              if (
                typeof timestamp === 'number' &&
                now - timestamp > 15 * 60_000
              )
                await fs.removeFile(file);
            } catch {
              // A concurrent client may have removed or replaced this record.
            }
          }
        }
      } catch {
        // If the inbox is temporarily unavailable, let the heartbeat expire and try again.
      } finally {
        if (active()) timer = setTimeout(poll, 700);
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [external, inbox, modal, selected]);
}
