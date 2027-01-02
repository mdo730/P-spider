import { handleMemory } from './agent-memory';
import type { MemoryArgs } from './agent-memory';
import { activityStats, rankTimeline } from './agent-activity';
import type { Period, Metric } from './agent-activity';
import { FOOTER_PAGES } from '../constants/navigation';
import { ROUTES } from '../constants/routes';
import { useDownloadStore } from '../stores/download';
import { useFigmemoStore } from '../stores/figmemo';
import { useHpoiIntelStore } from '../stores/hpoi-intel';
import { useLauncherStore } from '../stores/launcher';
import { useMoeyoStore } from '../stores/moeyo';
import { useRouteStore } from '../stores/route';
import { useSettingsStore } from '../stores/settings';
import { useSubscriptionStore } from '../stores/subscription';
import { AriaStatus } from '../utils/aria2';
import { getErrorMessage } from '../utils/error';
import {
  createAgentSnapshot,
  describeDownload,
  describeSubscription,
  diagnosticText,
  readProxySnapshot,
} from './agent-snapshot';
import type { SnapshotTarget } from './agent-snapshot';
import { articleProduct, companyProducts } from './agent-hpoi';
import { getAgentFigmemoTarget } from './agent-figmemo';
import { agentLibraryPermission, handleAgentLibrary } from './agent-library';
import { handleLibraryFileDuplicates } from './agent-library-file-duplicates';
import type { FileDuplicateArgs } from './agent-library-file-duplicates';
import { handleAgentLibraryMerge } from './agent-library-merge';
import { queryLibraryDownloadRoute } from './agent-library-routing';
import { confirmationFailure } from './agent-confirmation';
import type { ConfirmationFailure, PendingAgentConfirmation } from './agent-confirmation';
import { searchHpoiCatalogue } from './hpoi-catalogue';
import { fetchHpoiItemById, findHpoiCandidates, hpoiDetailUrl } from './hpoi';
import type { HpoiMatch } from './hpoi';
import { diagnosePawchiveDownload } from './pawchive-diagnostic';
import { testProxyConnection } from './proxy-test';

const visibleRoutes = () => {
  const hidden = useSettingsStore.getState().sidebar?.hidden ?? [];
  const enabled: Record<string, boolean> = {
    figmemo: useFigmemoStore.getState().featureEnabled,
    intel: useHpoiIntelStore.getState().featureEnabled,
    launcher: useLauncherStore.getState().featureEnabled,
    moeyo: useMoeyoStore.getState().featureEnabled,
  };
  return ROUTES.filter(
    (route) => FOOTER_PAGES.includes(route.id) || (!hidden.includes(route.id) && enabled[route.id] !== false),
  );
};

interface ActionArgs extends FileDuplicateArgs, MemoryArgs {
  period?: Period;
  metric?: Metric;
  probe?: boolean;
  id?: string;
  page?: string;
  query?: string;
  status?: string;
  limit?: number;
  postId?: string;
  itemId?: number;
  companyId?: number;
  expectedItemId?: number | null;
}

function matching<T>(
  records: T[],
  args: ActionArgs,
  describe: (item: T) => { id: string; status: string },
  search: (item: T) => string,
) {
  const query = args.query?.trim().toLowerCase();
  return records
    .filter((item) => {
      const { id, status } = describe(item);
      return (
        (!args.id || id === args.id) &&
        (!args.status || status === args.status) &&
        (!query || search(item).toLowerCase().includes(query))
      );
    })
    .slice(0, args.limit ?? 15)
    .map(describe);
}

export function liveActionError(error: unknown) {
  return diagnosticText(getErrorMessage(error)) || 'P-Spider 无法完成此操作。';
}

export type ActionResult =
  | { status: 'done'; data: unknown }
  | { status: 'conflict'; message: string; data: unknown }
  | { status: 'denied' | 'failed'; message: string; data?: unknown }
  | ConfirmationFailure;

export interface ActionContext {
  selected: () => SnapshotTarget | undefined;
  active: () => boolean;
  confirm: (
    title: string,
    description: string,
    preview?: HpoiMatch,
  ) => Promise<boolean | ConfirmationFailure>;
  pendingConfirmations?: () => PendingAgentConfirmation[];
  progress: (status: 'running' | 'awaiting_confirmation') => Promise<void>;
}

const inFlight = new Set<string>();

const done = (data: unknown): ActionResult => ({ status: 'done', data });

function describeHpoi(match: HpoiMatch) {
  const { itemId, name, nameCN, companyName, scale, releaseDate } = match;
  return {
    itemId,
    name,
    nameCN,
    companyName,
    scale,
    releaseDate,
    url: hpoiDetailUrl(itemId),
  };
}

const currentFigmemo = (postId?: string) =>
  useRouteStore.getState().route?.id === 'figmemo'
    ? getAgentFigmemoTarget(postId)
    : undefined;

async function findFigmemoMatches(
  postId: string | undefined,
  context: ActionContext,
) {
  const target = currentFigmemo(postId);
  if (!target)
    return {
      status: 'failed',
      message: '请打开要校正的 fig-memo 文章详情。',
    } as const;
  const { product, title, url } = target;
  const before = await target.readMatch();
  await context.progress('running');
  const candidates = await findHpoiCandidates(
    product,
    5,
    5,
    before ? [before.itemId] : [],
  );
  const latest = currentFigmemo(target.postId);
  if (!latest) return figmemoConflict(target.postId, 'article_changed');
  const currentMatch = await latest.readMatch();
  const currentItemId = currentMatch?.itemId ?? null;
  return done({
    article: { postId: target.postId, title, url, product },
    currentItemId,
    currentMatch: currentMatch ? describeHpoi(currentMatch) : null,
    candidates: candidates
      .filter((match) => match.itemId !== currentItemId)
      .map((match) => ({
        ...describeHpoi(match),
        score: match.score,
        evidence: match.evidence,
      })),
  });
}

function figmemoConflict(
  postId: string,
  reason: 'article_changed' | 'match_changed' | 'busy',
  currentMatch?: HpoiMatch,
): ActionResult {
  return {
    status: 'conflict',
    message:
      reason === 'busy'
        ? '这篇文章已有一个关联操作正在进行。'
        : '文章或当前 HPOI 关联已变化，请重新查询。',
    data: {
      postId,
      reason,
      ...(reason === 'match_changed'
        ? {
            currentItemId: currentMatch?.itemId ?? null,
            currentMatch: currentMatch ? describeHpoi(currentMatch) : null,
          }
        : {}),
    },
  };
}

async function applyFigmemoMatch(
  args: ActionArgs,
  context: ActionContext,
): Promise<ActionResult> {
  const { postId, itemId, expectedItemId } = args;
  if (!postId || itemId === undefined || expectedItemId === undefined) {
    return {
      status: 'failed',
      message: '操作缺少文章 ID、候选词条 ID 或当前关联 ID。',
    };
  }
  const target = currentFigmemo(postId);
  if (!target) return figmemoConflict(postId, 'article_changed');
  const initial = await target.readMatch();
  if (!currentFigmemo(postId))
    return figmemoConflict(postId, 'article_changed');
  if (initial?.itemId === itemId) {
    return done({
      postId,
      match: describeHpoi(initial),
      changed: false,
    });
  }
  if ((initial?.itemId ?? null) !== expectedItemId)
    return figmemoConflict(postId, 'match_changed', initial);
  const key = `figmemo-hpoi:${postId}`;
  if (inFlight.has(key)) return figmemoConflict(postId, 'busy');
  inFlight.add(key);
  try {
    await context.progress('running');
    const match = await fetchHpoiItemById(itemId);
    if (!context.active())
      return { status: 'denied', message: '实时访问已关闭。' };
    const article = currentFigmemo(postId);
    if (!article) return figmemoConflict(postId, 'article_changed');
    const current = await article.readMatch();
    if ((current?.itemId ?? null) !== expectedItemId)
      return figmemoConflict(postId, 'match_changed', current);
    if (!currentFigmemo(postId))
      return figmemoConflict(postId, 'article_changed');

    const allowedDirectly = () =>
      useSettingsStore.getState().agentSnapshot?.allowHpoiMatchActions === true;
    const direct = allowedDirectly();
    if (!direct) {
      const description = `将「${target.title}」关联到 HPOI「${match.nameCN}」（#${match.itemId}）。`;
      const refused = confirmationFailure(await context.confirm('更正 HPOI 关联', description, match));
      if (refused) return refused;
    }

    const authorized = () => context.active() && (!direct || allowedDirectly());
    const canWrite = () => authorized() && Boolean(currentFigmemo(postId));
    if (!authorized()) return { status: 'denied', message: '关联授权已关闭。' };
    const latest = currentFigmemo(postId);
    if (!latest) return figmemoConflict(postId, 'article_changed');
    await context.progress('running');
    if (!(await latest.saveMatch(match, expectedItemId, canWrite))) {
      if (!authorized())
        return { status: 'denied', message: '关联授权已关闭。' };
      const article = currentFigmemo(postId);
      if (!article) return figmemoConflict(postId, 'article_changed');
      const actual = await article.readMatch();
      if (actual?.itemId === itemId)
        return done({ postId, match: describeHpoi(actual), changed: false });
      if ((actual?.itemId ?? null) !== expectedItemId)
        return figmemoConflict(postId, 'match_changed', actual);
      return {
        status: 'failed',
        message:
          'HPOI 关联未保存。请重新查询文章状态，或查看 P-Spider 中的错误提示。',
      };
    }
    return done({
      postId,
      previousItemId: expectedItemId,
      match: describeHpoi(match),
      changed: true,
    });
  } finally {
    inFlight.delete(key);
  }
}

export async function handleLiveAction(
  method: string,
  args: ActionArgs,
  context: ActionContext,
): Promise<ActionResult> {
  if (!context.active())
    return { status: 'denied', message: '实时访问已关闭。' };
  switch (method) {
    case 'remember_note':
    case 'search_memories':
    case 'forget_memory':
      return handleMemory(method, args, context);
    case 'get_activity_stats':
      return done(await activityStats(args.period));
    case 'rank_timeline_posts':
      return done(await rankTimeline(args));
    case 'get_live_context': {
      const route = useRouteStore.getState().route;
      const agent = useSettingsStore.getState().agentSnapshot;
      return done({
        page: route
          ? createAgentSnapshot(
              { id: route.id, name: route.name },
              context.selected(),
            )
          : null,
        pages: visibleRoutes().map(({ id, name }) => ({ id, name })),
        network: readProxySnapshot(),
        pendingConfirmations: context.pendingConfirmations?.() ?? [],
        permissions: {
          library: agentLibraryPermission(),
          hpoiMatch: agent?.allowHpoiMatchActions ? 'direct' : 'confirm',
          subscriptionRefreshAndDownloadRetry: agent?.allowDownloadActions
            ? 'direct'
            : 'confirm',
        },
      });
    }
    case 'open_page': {
      const route = visibleRoutes().find(({ id }) => id === args.page);
      if (!route)
        return { status: 'failed', message: '此页面不存在或未启用。' };
      useRouteStore.getState().setRoute(route);
      return done({ page: { id: route.id, name: route.name } });
    }
    case 'list_subscriptions': {
      const store = useSubscriptionStore.getState();
      const records = [...store.subscriptions].sort(
        (a, b) => (b.lastCheckedAt ?? 0) - (a.lastCheckedAt ?? 0),
      );
      return done({
        total: records.length,
        subscriptions: matching(
          records,
          args,
          describeSubscription,
          (item) => `${item.username} ${item.displayName ?? ''} ${item.source}`,
        ),
      });
    }
    case 'list_downloads': {
      const records = [...useDownloadStore.getState().downloadTasks].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      return done({
        total: records.length,
        downloads: matching(
          records,
          args,
          describeDownload,
          (item) => `${item.fileName} ${item.source}`,
        ),
      });
    }
    case 'diagnose_pawchive_download':
      if (!args.id) return { status: 'failed', message: '请指定 Pawchive 下载任务。' };
      return done(await diagnosePawchiveDownload(args.id, args.probe === true));
    case 'test_proxy':
      await context.progress('running');
      try {
        return done({
          ...readProxySnapshot(),
          ...(await testProxyConnection()),
        });
      } catch (error) {
        return done({
          ...readProxySnapshot(),
          outcome: 'request-failed',
          checkedAt: new Date().toISOString(),
          error: liveActionError(error),
        });
      }
    case 'get_hpoi_product':
    case 'open_hpoi':
      return articleProduct(args, method === 'open_hpoi', context, () =>
        visibleRoutes().some((route) => route.id === 'intel'),
      );
    case 'list_hpoi_company_products':
      if (!args.companyId) return { status: 'failed', message: '缺少制作厂商 ID。' };
      return companyProducts(args.companyId, args.limit ?? 6, context);
    case 'search_hpoi': {
      if (!args.query?.trim())
        return { status: 'failed', message: '请输入 HPOI 搜索关键词。' };
      await context.progress('running');
      return done(await searchHpoiCatalogue(args.query, args.limit ?? 15));
    }
    case 'get_figmemo_hpoi_candidates':
      return findFigmemoMatches(args.postId, context);
    case 'set_figmemo_hpoi_match':
      return applyFigmemoMatch(args, context);
    case 'recheck_subscription':
    case 'retry_download':
      break;
    case 'list_library_author_folders':
    case 'find_library_duplicate_authors':
    case 'copy_library_folder':
    case 'move_library_folder':
    case 'trash_library_folder':
      return handleAgentLibrary(method, args, context);
    case 'plan_library_file_duplicates':
    case 'recycle_library_duplicate_files':
      return handleLibraryFileDuplicates(method, args, context);
    case 'plan_library_author_merge':
    case 'apply_library_author_merge':
      return handleAgentLibraryMerge(method, args, context);
    case 'get_library_download_route':
      return queryLibraryDownloadRoute(args);
    default:
      return { status: 'failed', message: 'P-Spider 不支持此操作。' };
  }

  const key = `${method}:${args.id}`;
  if (inFlight.has(key))
    return {
      status: 'failed',
      message: '这条记录已有一个智能体操作正在进行。',
    };
  const isSubscription = method === 'recheck_subscription';
  const findSubscription = () =>
    useSubscriptionStore
      .getState()
      .subscriptions.find((item) => item.id === args.id);
  const findDownload = () =>
    useDownloadStore
      .getState()
      .downloadTasks.find((item) => item.gid === args.id);
  const subscription = isSubscription ? findSubscription() : undefined;
  const download = !isSubscription ? findDownload() : undefined;
  if (!subscription && !download)
    return { status: 'failed', message: '找不到指定记录。' };
  const title = subscription ? '刷新订阅' : '重试下载';
  const description = subscription
    ? `刷新 ${subscription.displayName || subscription.username}。新增内容可能按该订阅配置加入下载队列。`
    : `重新下载 ${download?.fileName}。`;
  inFlight.add(key);
  try {
    if (!useSettingsStore.getState().agentSnapshot?.allowDownloadActions) {
      const refused = confirmationFailure(await context.confirm(title, description));
      if (refused) return refused;
    }
    if (!context.active())
      return { status: 'denied', message: '实时访问已关闭。' };
    await context.progress('running');
    if (subscription) {
      const current = findSubscription();
      if (!current?.enabled || current.status === 'running') {
        return {
          status: 'failed',
          message: '该订阅已暂停、已删除，或正在刷新。',
        };
      }
      await useSubscriptionStore.getState().checkNow(subscription.id);
      const updated = findSubscription();
      return done({
        subscription: updated ? describeSubscription(updated) : null,
      });
    }
    const current = findDownload();
    if (!current || current.status !== AriaStatus.Error || current.retryingAt) {
      return {
        status: 'failed',
        message: '只可重试当前处于错误状态且未在重试的下载。',
      };
    }
    await useDownloadStore.getState().redownloadTask(current.gid);
    const updated = findDownload();
    return done({
      requestedId: current.gid,
      download: updated ? describeDownload(updated) : null,
      message: updated
        ? '已处理重试请求，请查看返回的状态。'
        : '原记录可能已由新下载任务替换，请查询最新下载列表。',
    });
  } finally {
    inFlight.delete(key);
  }
}
