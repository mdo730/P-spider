import { errorInfo, getErrorMessage } from '../utils/error';
import { nanoid } from 'nanoid';
import * as R from 'ramda';
import dayjs from 'dayjs';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import MediaType from '../enums/MediaType';
import { RetweetMode, Subscription } from '../interfaces/Subscription';
import type { TwitterPost } from '../interfaces/TwitterPost';
import { TwitterUser } from '../interfaces/TwitterUser';
import {
  TwitterRetweet,
  getUser,
  getUserMedias,
  getUserRetweets,
} from '../twitter/api';
import { buildPostUrl } from '../twitter/url';
import {
  RetweetNote,
  bestVideoUrl,
  upsertRetweetNotes,
} from '../services/retweets';
import { aria2 } from '../utils/aria2';
import {
  getAdapter,
  PlatformPost,
  PlatformSource,
  withCreator,
} from '../platforms';
import { toPlatformMedia, toPlatformPost } from '../platforms/twitter';
import { useAppStateStore } from './app-state';
import { useSettingsStore } from './settings';
import {
  CreateDownloadTaskParams,
  onTaskCompleted,
  prepareArchiverPostDir,
  useDownloadStore,
} from './download';
import { createTauriFileStorage } from './persist/tauri-file-storage';
import { hasSubscriptionAlert } from '../utils/filter-subscriptions';
import { delay } from '../utils';
import { isSpectatorOn } from '../utils/spectator';
import {
  FeedSource,
  cachedTwitterPhotosSince,
  platformPostToFeedItem,
  writeFeedItems,
} from '../services/feed';
import {
  fetchPixivUser,
  fetchPixivWorks,
  PixivUser,
  PixivWork,
  PixivWorkType,
} from '../services/pixiv';
import { downloadPixivWork } from '../services/pixiv-download';
import { enqueueMegaDownloads } from '../services/mega';
import { newDownloadBatch } from '../utils/download-batches';

/**
 * 各站点独立限流参数：X / pawchive / pixiv 是**不同站点**，可并行检测、互不占用并发槽
 * （原先所有订阅共用一个队列，几条慢的 pawchive 会堵住全部 X）。
 */
const SOURCE_THROTTLE: Record<string, { limit: number; gapMs: number }> = {
  // X：串行 + 间隔（X 对 UserByScreenName 限流极严，并发极易触发风控返回 HTML/空）
  twitter: { limit: 1, gapMs: 700 },
  // 归档站直连：串行、间隔 1200ms
  pawchive: { limit: 1, gapMs: 1200 },
  // pixiv：并发 2、间隔 1000ms（官方限速较严）
  pixiv: { limit: 2, gapMs: 1000 },
};
const DEFAULT_THROTTLE = { limit: 2, gapMs: 400 };
/** 订阅出错后的重试间隔（ms）：比正常间隔短，但远大于调度 tick，避免每秒死循环 */
const ERROR_RETRY_MS = 5 * 60 * 1000;
let rateLimitedUntil = 0;

export interface CheckSummary {
  success: number;
  failed: number;
  skipped: number;
  cooldown: number;
}
interface CheckResult {
  downloaded: number;
  outcome: keyof CheckSummary;
}

export function checkSummaryText(result: CheckSummary) {
  return [
    '订阅检查成功 ' + result.success,
    result.failed && '失败 ' + result.failed,
    result.skipped && '跳过 ' + result.skipped,
    result.cooldown && '限流冷却 ' + result.cooldown,
  ].filter(Boolean).join(' · ');
}

// 进度独立于 persist，避免每次更新进度都重写整份订阅文件。
export const useSubscriptionProgress = create<SubscriptionCheckProgress | null>(() => null);

function createRound() {
  const jobs = new Map<string, Promise<void>>();
  const active = new Map<string, string>();
  const summary: CheckSummary = { success: 0, failed: 0, skipped: 0, cooldown: 0 };
  let finish!: (result: CheckSummary) => void;
  const finished = new Promise<CheckSummary>((resolve) => { finish = resolve; });
  let done = 0;
  let newCount = 0;
  const publish = () => useSubscriptionProgress.setState({
    total: jobs.size, done, newCount, current: active.values().next().value || '',
  }, true);

  async function run(sub: Subscription) {
    active.set(sub.id, sub.displayName || sub.username || sub.id);
    publish();
    try {
      const result = await checkSubscription(sub);
      summary[result.outcome]++;
      newCount += result.downloaded;
    } catch (err) {
      summary.failed++;
      useSubscriptionStore.getState().updateSubscription(
        sub.id, failedCheck(getErrorMessage(err) || '未知原因', Date.now()),
      );
      log().error('Subscription check failed', { id: sub.id, err: errorInfo(err) });
    } finally {
      active.delete(sub.id);
      done++;
      if (done === jobs.size) {
        round = undefined;
        useSubscriptionProgress.setState(null, true);
        finish(summary);
      } else {
        publish();
      }
    }
  }

  function add(subs: Subscription[]) {
    for (const sub of subs) {
      if (jobs.has(sub.id)) continue;
      const source = sub.source || 'twitter';
      const cfg = SOURCE_THROTTLE[source] ?? DEFAULT_THROTTLE;
      const lanes = siteQueues.get(source) ?? Array<Promise<void>>(cfg.limit).fill(Promise.resolve());
      const task = lanes.shift()!.then(() => run(sub));
      jobs.set(sub.id, task);
      lanes.push(task.then(async () => {
        if (source !== 'twitter' || Date.now() >= rateLimitedUntil) await delay(cfg.gapMs);
      }));
      siteQueues.set(source, lanes);
    }
    publish();
  }
  return { jobs, add, finished };
}

// 定时、手动、导入与新增共用每站的并发槽。同一轮只检查一次，后来加入的作者也计入总数。
const siteQueues = new Map<string, Promise<void>[]>();
let round: ReturnType<typeof createRound> | undefined;
function enqueueChecks(subs: Subscription[]) {
  const current = round ??= createRound();
  current.add(subs);
  return current;
}

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('SUB');
  return _log;
}

export interface CreateSubscriptionParams {
  username: string;
  intervalMin: number;
  mediaTypes: MediaType[];
  /** pixiv 作品类型（插画/漫画/动图） */
  workTypes?: ('illust' | 'manga' | 'ugoira')[];
  /** 转贴模式（off / include / only；默认 off） */
  retweetMode?: RetweetMode;
  /** 观察模式：只进时间流，不自动下载（默认 false） */
  observe?: boolean;
  /** @deprecated 用 retweetMode 代替（兼容旧调用） */
  includeRetweets?: boolean;
  /** 平台源，默认 twitter（阶段3 UI 支持多平台后由表单选择） */
  source?: PlatformSource;
}

/** 取订阅的转贴模式（兼容旧字段 includeRetweets） */
export function retweetModeOf(
  s: Pick<Subscription, 'retweetMode' | 'includeRetweets'>,
): RetweetMode {
  return s.retweetMode ?? (s.includeRetweets === true ? 'include' : 'off');
}

export interface SubscriptionCheckProgress {
  total: number;
  done: number;
  current: string;
  newCount: number;
}

export interface SubscriptionStore {
  subscriptions: Subscription[];
  /** 新增订阅；若同平台+同用户名已存在则改为**更新**其选项（返回 updated） */
  addSubscription: (
    params: CreateSubscriptionParams,
  ) => Promise<'created' | 'updated'>;
  removeSubscription: (id: string) => void;
  updateSubscription: (id: string, patch: Partial<Subscription>) => void;
  setEnabled: (id: string, enabled: boolean) => void;
  ignoreAllAlerts: () => void;
  checkNow: (id: string) => Promise<void>;
  checkAll: () => Promise<CheckSummary>;
  exportSubscriptions: () => string;
  importSubscriptions: (json: string) => { added: number; skipped: number };
}

export const useSubscriptionStore = create(
  persist<SubscriptionStore, [], [], { subscriptions: Subscription[] }>(
    (set, get) => ({
      subscriptions: [],
      addSubscription: async ({
        username,
        intervalMin,
        mediaTypes,
        workTypes,
        retweetMode,
        observe,
        includeRetweets,
        source,
      }) => {
        const src = source || 'twitter';
        const mode: RetweetMode =
          retweetMode ?? (includeRetweets === true ? 'include' : 'off');

        // 去重：同平台 + 同用户名已存在 → 更新其选项，不再新增一条
        const existing = get().subscriptions.find(
          (s) =>
            (s.source || 'twitter') === src &&
            s.username.toLowerCase() === username.trim().toLowerCase(),
        );
        if (existing) {
          get().updateSubscription(existing.id, {
            intervalMin,
            mediaTypes,
            workTypes,
            retweetMode: mode,
            observe: observe === true,
          });
          log().info('Subscription updated (dedup)', {
            id: existing.id,
            username,
          });
          return 'updated';
        }

        const id = nanoid();
        const sub: Subscription = {
          id,
          source: src,
          username,
          intervalMin,
          mediaTypes,
          workTypes,
          retweetMode: mode,
          observe: observe === true,
          enabled: true,
          downloadedCount: 0,
          dailyStats: {},
          status: 'idle',
        };
        set({
          subscriptions: R.append(sub, get().subscriptions),
        });
        log().info('Subscription added', sub);
        enqueueChecks([sub]);
        return 'created';
      },
      removeSubscription: (id) => {
        set({
          subscriptions: R.filter((s: Subscription) => s.id !== id)(
            get().subscriptions,
          ),
        });
      },
      updateSubscription: (id, patch) => {
        set({
          subscriptions: get().subscriptions.map((sub) => {
            if (sub.id !== id) return sub;
            const next = { ...sub, ...patch };
            if (next.status === 'idle' || hasSubscriptionAlert(next)) delete next.ignoredError;
            return next;
          }),
        });
      },
      setEnabled: (id, enabled) => {
        get().updateSubscription(id, { enabled });
      },
      ignoreAllAlerts: () => {
        set({
          subscriptions: get().subscriptions.map((sub) =>
            hasSubscriptionAlert(sub) ? { ...sub, ignoredError: sub.errorMessage ?? '' } : sub,
          ),
        });
      },
      checkNow: async (id) => {
        const sub = R.find((s: Subscription) => s.id === id)(
          get().subscriptions,
        );
        if (!sub) return;
        await enqueueChecks([sub]).jobs.get(id);
      },
      checkAll: async () => {
        const subs = get().subscriptions;
        if (!subs.length) return { success: 0, failed: 0, skipped: 0, cooldown: 0 };
        return enqueueChecks(subs).finished;
      },
      exportSubscriptions: () => {
        const subs = get().subscriptions;
        const data = {
          version: 1,
          subscriptions: subs.map((s) => ({
            source: s.source,
            username: s.username,
            intervalMin: s.intervalMin,
            mediaTypes: s.mediaTypes,
            retweetMode: retweetModeOf(s),
            // 兼容旧版导入器
            includeRetweets: retweetModeOf(s) === 'include',
            enabled: s.enabled,
          })),
        };
        return JSON.stringify(data, undefined, 2);
      },
      importSubscriptions: (json: string) => {
        let parsed: {
          version?: number;
          subscriptions?: {
            // 外部 JSON 的 source 可能是旧值（如 'kemono'），导入时归并
            source?: string;
            username: string;
            intervalMin?: number;
            mediaTypes?: MediaType[];
            retweetMode?: RetweetMode;
            includeRetweets?: boolean;
            enabled?: boolean;
          }[];
        };
        try {
          parsed = JSON.parse(json);
        } catch (err) {
          log().error('Import subscriptions parse failed', err);
          throw new Error('导入文件格式不正确，不是有效的 JSON');
        }

        const list = parsed?.subscriptions;
        if (!Array.isArray(list)) {
          throw new Error('导入文件格式不正确，缺少 subscriptions 字段');
        }

        const existing = new Set(
          get().subscriptions.map(
            (s) => `${s.source || 'twitter'}:${s.username.toLowerCase()}`,
          ),
        );

        let added = 0;
        let skipped = 0;
        const newSubs: Subscription[] = [];

        for (const item of list) {
          if (!item?.username) {
            skipped++;
            continue;
          }
          const username = item.username.trim();
          const source: PlatformSource =
            item.source === 'pixiv'
              ? 'pixiv'
              : item.source === 'pawchive' || item.source === 'kemono'
                ? 'pawchive'
                : 'twitter';
          const key = `${source}:${username.toLowerCase()}`;
          if (!username || existing.has(key)) {
            skipped++;
            continue;
          }
          const sub: Subscription = {
            id: nanoid(),
            source,
            username,
            intervalMin: item.intervalMin || DEFAULT_INTERVAL_MIN,
            mediaTypes:
              Array.isArray(item.mediaTypes) && item.mediaTypes.length > 0
                ? item.mediaTypes
                : [MediaType.Photo, MediaType.Video, MediaType.Gif],
            retweetMode:
              item.retweetMode ??
              (item.includeRetweets === true ? 'include' : 'off'),
            enabled: item.enabled !== false,
            downloadedCount: 0,
            dailyStats: {},
            status: 'idle',
          };
          existing.add(key);
          newSubs.push(sub);
          added++;
        }

        if (newSubs.length > 0) {
          set({
            subscriptions: get().subscriptions.concat(newSubs),
          });
          enqueueChecks(newSubs);
        }

        return { added, skipped };
      },
    }),
    {
      name: 'subscriptions',
      version: 7,
      storage: createTauriFileStorage(),
      partialize: (state) => ({ subscriptions: state.subscriptions }),
      // 同版本也会留下已中断的 running 及旧版写入的本地冷却，均不算站点异常。
      merge: (saved, current) => {
        const { subscriptions } = (saved ?? current) as Pick<SubscriptionStore, 'subscriptions'>;
        return {
          ...current,
          subscriptions: subscriptions.map((sub) => {
            const skipped = sub.source === 'twitter' && sub.status === 'error' &&
              /^X 限流中，约 \d+ 分钟后重试$/.test(sub.errorMessage ?? '');
            if (!skipped && sub.status !== 'running') return sub;
            return { ...sub, status: 'idle' as const, errorMessage: undefined, lastCheckedAt: undefined };
          }),
        };
      },
      skipHydration: true,
      migrate(state: any) {
        state.subscriptions = state.subscriptions.map((s: any) => {
          const dailyStats: Record<string, { count: number; bytes: number }> =
            {};
          const rawStats: Record<
            string,
            number | { count: number; bytes: number }
          > = s.dailyStats || {};
          for (const [date, value] of Object.entries(rawStats)) {
            if (typeof value === 'number') {
              dailyStats[date] = { count: value, bytes: 0 };
            } else {
              dailyStats[date] = value;
            }
          }
          return {
            ...s,
            // v4：旧订阅平台源统一补为 twitter；v5：kemono 订阅迁移为 pawchive（同 service/id 通用）
            // v6：includeRetweets 默认 false（转贴仅进时间流，不下载）
            // v7：includeRetweets 布尔 → retweetMode（true→include / false→off）
            source: s.source === 'kemono' ? 'pawchive' : s.source || 'twitter',
            retweetMode:
              s.retweetMode ?? (s.includeRetweets === true ? 'include' : 'off'),
            dailyStats,
            downloadedCount: s.downloadedCount || 0,
          };
        });
        return state;
      },
    },
  ),
);

/**
 * 执行一次订阅检查：按订阅平台分发到对应实现。
 * - twitter：原逻辑，走 twitter/api，新推文自动下载
 * - pawchive：走适配器（目录结构：saveDirBase/创作者名/帖子标题）
 */
async function checkSubscription(sub: Subscription): Promise<CheckResult> {
  const current = useSubscriptionStore.getState().subscriptions.find(
    (entry) => entry.id === sub.id,
  );
  if (!current) return { downloaded: 0, outcome: 'skipped' };
  if (current.source === 'twitter') {
    if (Date.now() < rateLimitedUntil) return { downloaded: 0, outcome: 'cooldown' };
    return checkTwitterSubscription(current);
  }
  if (current.source === 'pixiv') return checkPixivSubscription(current);
  return checkArchiverSubscription(current);
}

/** 旧基线必须出现在本页，才能确认排在它之前且匹配规则的内容。 */
function firstNewMatchingWork<T extends { id: string }>(
  items: readonly T[],
  baseline: string | undefined,
  matches: (item: T) => boolean,
): T | undefined {
  if (!baseline) return undefined;
  const index = items.findIndex((item) => item.id === baseline);
  return index > 0 ? items.slice(0, index).find(matches) : undefined;
}

function newWorkRecord(
  sub: Subscription,
  work: { id: string } | undefined,
  at: number,
): Partial<Subscription> {
  if (!work || work.id === sub.lastNewWorkId) return {};
  return { lastNewWorkAt: at, lastNewWorkId: work.id };
}

function successfulCheck(at: number): Partial<Subscription> {
  return { status: 'idle', lastCheckedAt: at, lastCheckSucceededAt: at };
}

function failedCheck(message: string, at: number): Partial<Subscription> {
  return {
    status: 'error',
    errorMessage: message,
    lastCheckedAt: at,
    lastCheckFailedAt: at,
  };
}

/** 入队失败仍沿用原来的 error 重试节奏，保留检查成功的独立记录。 */
function failedAfterRefresh(
  message: string,
  refreshAt: number,
): Partial<Subscription> {
  return {
    status: 'error',
    errorMessage: `下载处理失败：${message}`,
    lastCheckedAt: Date.now(),
    lastCheckSucceededAt: refreshAt,
  };
}

/**
 * X（twitter）订阅检查：
 * 1. 解析用户名拿到 userId
 * 2. 拉取最新一页媒体推文
 * 3. 与 lastTweetId 对比，筛出新增推文
 * 4. 新推文的媒体自动加入下载队列
 * 5. 更新 lastTweetId 与最后检查时间
 */
async function checkTwitterSubscription(
  sub: Subscription,
): Promise<CheckResult> {
  const { updateSubscription } = useSubscriptionStore.getState();

  const update = (patch: Partial<Subscription>) =>
    updateSubscription(sub.id, patch);

  // 检查 cookie 是否就绪
  if (!useAppStateStore.getState().cookieString) {
    update({ status: 'error', errorMessage: '未登录，请先配置 Cookie', lastCheckedAt: Date.now() });
    return { downloaded: 0, outcome: 'skipped' };
  }

  update({ status: 'running', errorMessage: undefined });
  let refreshAt: number | undefined;
  let discovery: Partial<Subscription> = {};
  let retweetFailure: { message: string; at: number } | undefined;

  try {
    const user = await getUser(sub.username);
    const { twitterPosts } = await getUserMedias(user.id, undefined, 20);

    // 时间流 v2：订阅刷新「顺带」把最新一页写进 feed 缓存（不新增轮询；下不下载都能看到）
    await writeFeedItems(
      (twitterPosts || []).map((p) =>
        platformPostToFeedItem(toPlatformPost(p), 'twitter'),
      ),
    );

    const mode = retweetModeOf(sub);
    if (mode !== 'off') {
      try {
        await syncSubscriptionRetweets(sub, user);
      } catch (err) {
        const resetAt = (err as { rateLimitReset?: number })?.rateLimitReset;
        if (resetAt && resetAt > Date.now()) rateLimitedUntil = resetAt;
        log().warn('同步转贴失败', { id: sub.id, err: errorInfo(err) });
        retweetFailure = {
          message: `部分检查失败，转贴未同步：${getErrorMessage(err) || '未知原因'}`,
          at: Date.now(),
        };
      }
    }
    if (!retweetFailure) refreshAt = Date.now();

    // X 媒体页可能乱序、重复或回退。仅处理比旧基线大的 ID，首次只建立基线。
    const baseline = sub.lastTweetId && /^\d+$/.test(sub.lastTweetId) ? sub.lastTweetId : undefined;
    const autoDownload = mode !== 'only' && !sub.observe && !isSpectatorOn();
    const byId = new Map<string, TwitterPost>();
    for (const post of twitterPosts) {
      if (/^\d+$/.test(post.id)) byId.set(post.id, post);
    }
    if (baseline && autoDownload && sub.mediaTypes.includes(MediaType.Photo)) {
      for (const item of cachedTwitterPhotosSince(user.id, baseline)) {
        if (byId.has(item.id)) continue;
        byId.set(item.id, {
          id: item.id, user, createdAt: dayjs(item.time), fullText: item.text,
          medias: item.medias.map((m, i) => ({
            id: item.id + '-' + (i + 1), url: m.url, type: MediaType.Photo,
          })),
        });
      }
    }
    const posts = [...byId.values()].sort((a, b) => b.id.length - a.id.length || b.id.localeCompare(a.id));
    const newPosts = baseline ? posts.filter((p) => BigInt(p.id) > BigInt(baseline)) : [];
    const newestId = newPosts[0]?.id ?? baseline ?? posts[0]?.id;
    if (mode !== 'only') {
      const work = newPosts.find((post) =>
        post.medias?.some((media) => sub.mediaTypes.includes(media.type)),
      );
      discovery = newWorkRecord(sub, work, Date.now());
    }

    let downloaded = 0;
    if (newPosts.length && autoDownload) {
      const { batchCreateDownloadTask } = useDownloadStore.getState();
      const paramsList: CreateDownloadTaskParams[] = [];
      for (const post of newPosts) {
        const medias = (post.medias || []).filter((m) =>
          sub.mediaTypes.includes(m.type),
        );
        for (const media of medias) {
          paramsList.push({
            source: 'twitter',
            post: toPlatformPost(post),
            media: toPlatformMedia(media),
            subscriptionId: sub.id,
          });
        }
      }

      if (paramsList.length > 0) {
        if (!aria2.ready) throw new Error('下载引擎尚未就绪，保留上次进度等待重试');
        downloaded = await batchCreateDownloadTask(paramsList);
      }
    }

    update({
      ...(retweetFailure
        ? failedCheck(retweetFailure.message, retweetFailure.at)
        : successfulCheck(refreshAt ?? Date.now())),
      lastTweetId: newestId,
      ...discovery,
      displayName: user.name,
      avatar: user.avatar,
      downloadedCount: sub.downloadedCount + downloaded,
      dailyStats: addDailyStats(sub.dailyStats, downloaded),
    });

    return { downloaded, outcome: retweetFailure ? 'failed' : 'success' };
  } catch (err: unknown) {
    log().error('Subscription check failed', {
      id: sub.id,
      err: errorInfo(err),
    });
    if (refreshAt !== undefined) {
      update({
        ...failedAfterRefresh(getErrorMessage(err) || '未知原因', refreshAt),
        ...discovery,
      });
      return { downloaded: 0, outcome: 'failed' };
    }
    if (retweetFailure) {
      update({
        ...failedCheck(retweetFailure.message, retweetFailure.at),
        ...discovery,
      });
      return { downloaded: 0, outcome: 'failed' };
    }
    const resetAt = (err as { rateLimitReset?: number })?.rateLimitReset;
    let message = getErrorMessage(err) || '未知原因';
    if (resetAt && resetAt > Date.now()) {
      rateLimitedUntil = resetAt;
      const hm = new Date(resetAt).toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
      });
      message = `X 限流，${hm} 后重试`;
    }
    update(failedCheck(message, Date.now()));
    return { downloaded: 0, outcome: 'failed' };
  }
}

/** 把一条转贴（原创推文 + 转贴时间）转成时间流缓存条目 */
function toRetweetNote(
  rt: TwitterRetweet,
  retweeter: Subscription,
): RetweetNote | null {
  const o = rt.original;
  const sn = o.user?.screenName;
  if (!o.id || !sn) return null;
  const medias = (o.medias || [])
    .map((m) => ({
      url: m.url || '',
      type: m.type,
      videoUrl: bestVideoUrl(m),
    }))
    .filter((m) => !!m.url);
  if (medias.length === 0) return null;
  return {
    id: o.id,
    screenName: sn,
    authorName: o.user?.name,
    authorAvatar: o.user?.avatar,
    text: o.fullText,
    link: buildPostUrl(sn, o.id),
    retweetedAt: (rt.retweetedAt || dayjs()).toISOString(),
    retweetedBy: [
      { screenName: retweeter.username, name: retweeter.displayName },
    ],
    medias,
  };
}

/**
 * 抓取该用户转贴里的媒体并写入时间流缓存（不下载）。
 * 去重：① 存储层按原创推文 id 合并（同一条多人转只留一条）；
 * ② 原作者**已经是订阅用户**的转贴跳过（其原创内容本就会被订阅抓取）。
 */
async function syncSubscriptionRetweets(
  sub: Subscription,
  user: TwitterUser,
): Promise<void> {
  const { retweets } = await getUserRetweets(user.id, undefined, 40);
  if (retweets.length === 0) return;
  const subscribedNames = new Set(
    useSubscriptionStore
      .getState()
      .subscriptions.filter((s) => s.source === 'twitter')
      .map((s) => s.username.toLowerCase()),
  );
  const notes: RetweetNote[] = [];
  for (const rt of retweets) {
    const note = toRetweetNote(rt, sub);
    if (!note) continue;
    if (subscribedNames.has(note.screenName.toLowerCase())) continue;
    notes.push(note);
  }
  if (notes.length > 0) await upsertRetweetNotes(notes);
}

/**
 * Pawchive 订阅检查：走 getAdapter(sub.source) 解析创作者并拉取最新一页帖子，
 * 与 lastPostId（复用 lastTweetId 字段）对比建立基线，
 * 新帖的 medias 按 mediaTypes 过滤后加入下载队列
 * （目录结构：saveDirBase/创作者名/帖子标题，附件保留原始文件名）。
 */
async function checkArchiverSubscription(
  sub: Subscription,
): Promise<CheckResult> {
  const { updateSubscription } = useSubscriptionStore.getState();
  const update = (patch: Partial<Subscription>) =>
    updateSubscription(sub.id, patch);

  update({ status: 'running', errorMessage: undefined });
  let refreshAt: number | undefined;
  let discovery: Partial<Subscription> = {};

  try {
    const adapter = getAdapter(sub.source);
    const creator = await adapter.resolveCreator(sub.username);
    const { posts } = await adapter.fetchPosts(creator.id, undefined, 20);
    // fetchPosts 返回的帖子 creator 无 name，填充已解析的 creator（目录命名用创作者名）
    const enrichedPosts = withCreator(posts, creator);

    // 时间流 v2：订阅刷新「顺带」把最新一页写进 feed 缓存
    await writeFeedItems(
      (enrichedPosts || []).map((p) =>
        platformPostToFeedItem(p, sub.source as FeedSource),
      ),
    );

    refreshAt = Date.now();

    if (!enrichedPosts || enrichedPosts.length === 0) {
      update({
        ...successfulCheck(refreshAt),
        displayName: creator.name || creator.username,
        avatar: creator.avatar,
      });
      return { downloaded: 0, outcome: 'success' };
    }

    // 取第一条（最新）作为新基线
    const newestId = enrichedPosts[0].id;
    const work = firstNewMatchingWork(
      enrichedPosts,
      sub.lastTweetId,
      (post) =>
        (post.medias || []).some((media) => sub.mediaTypes.includes(media.type)) ||
        (post.links?.length ?? 0) > 0,
    );
    discovery = newWorkRecord(sub, work, refreshAt);

    // 是否有新帖：最新一条与上次基线不同即视为有新内容
    const isNew = newestId !== sub.lastTweetId;

    let downloaded = 0;

    // 超级旁观者：跳过自动下载（仍更新基线）
    if (isNew && sub.lastTweetId && !isSpectatorOn() && !sub.observe) {
      const newPosts = R.takeWhile(
        (p: PlatformPost) => p.id !== sub.lastTweetId,
        enrichedPosts,
      );
      if (newPosts.length > 0) {
        const { batchCreateDownloadTask } = useDownloadStore.getState();
        const paramsList: CreateDownloadTaskParams[] = [];
        const linkOnlyPosts: PlatformPost[] = [];
        const batch = newDownloadBatch();
        for (const post of newPosts) {
          const medias = (post.medias || []).filter((m) =>
            sub.mediaTypes.includes(m.type),
          );
          if (medias.length > 0) {
            for (const media of medias) {
              paramsList.push({
                source: sub.source,
                post,
                media,
                subscriptionId: sub.id,
              });
            }
          } else if ((post.links?.length || 0) > 0) {
            // 纯外链帖（无附件但有网盘链接）：单独建目录 + 写链接清单，不下载
            linkOnlyPosts.push(post);
          }
        }
        if (paramsList.length > 0) {
          if (!aria2.ready) throw new Error('下载引擎尚未就绪，保留上次进度等待重试');
          downloaded = await batchCreateDownloadTask(paramsList, batch);
        }
        for (const post of linkOnlyPosts) {
          try {
            await prepareArchiverPostDir(post);
          } catch (err: unknown) {
            log().error('Failed to write external links file', {
              id: sub.id,
              postId: post.id,
              err,
            });
          }
        }
        // 归档站帖内含 MEGA 网盘链接：后台串行下载到帖子目录的 mega/ 子夹
        if (sub.source === 'pawchive') {
          enqueueMegaDownloads(newPosts, batch);
        }
      }
    }

    update({
      ...successfulCheck(refreshAt),
      lastTweetId: newestId,
      ...discovery,
      displayName: creator.name || creator.username,
      avatar: creator.avatar,
      downloadedCount: sub.downloadedCount + downloaded,
      dailyStats: addDailyStats(sub.dailyStats, downloaded),
    });

    return { downloaded, outcome: 'success' };
  } catch (err: unknown) {
    log().error('Pawchive subscription check failed', {
      id: sub.id,
      err: errorInfo(err),
    });
    const message = getErrorMessage(err) || '未知原因';
    update({
      ...(refreshAt === undefined
        ? failedCheck(message, Date.now())
        : failedAfterRefresh(message, refreshAt)),
      ...discovery,
    });
    return { downloaded: 0, outcome: 'failed' };
  }
}

/** 把一件 pixiv 作品转成 feed 缓存条目（时间流用；列表已带缩略图，不再逐件拉详情） */
function pixivWorkToFeedItem(work: PixivWork, user?: PixivUser) {
  const post: PlatformPost = {
    id: work.id,
    creator: {
      id: user?.id || work.userId,
      name: user?.name || work.userNick,
      username: user?.account || work.userName,
      // 列表接口不一定带头像，优先用订阅检查时解析到的作者头像
      avatar: user?.avatar || work.userAvatar,
      profileUrl: `https://www.pixiv.net/users/${user?.id || work.userId}`,
    },
    publishedAt: dayjs(work.createDate),
    text: work.title,
    medias: work.thumbUrl
      ? [
          {
            id: `${work.id}-0`,
            type: MediaType.Photo,
            url: work.thumbUrl,
            downloadUrl: work.thumbUrl,
          },
        ]
      : [],
    tags: work.tags,
    postUrl: `https://www.pixiv.net/artworks/${work.id}`,
    source: 'pixiv',
  };
  return {
    ...platformPostToFeedItem({ ...post, views: work.views, bookmarks: work.bookmarks }, 'pixiv'),
    imageCount: work.type === 'ugoira' ? 0 : work.pageCount,
  };
}

/**
 * pixiv 订阅检查（L3）：自建列表，不依赖 pixiv「关注」。
 * 按 workTypes 拉「插画（含动图）」和/或「漫画」最新一页 → 各与自身基线对比
 * （插画=lastTweetId、漫画=lastMangaId）→ 新的下载 + 写 feed（进时间流 v2）。
 */
async function checkPixivSubscription(
  sub: Subscription,
): Promise<CheckResult> {
  const { updateSubscription } = useSubscriptionStore.getState();
  const update = (patch: Partial<Subscription>) =>
    updateSubscription(sub.id, patch);

  // 缺少本地登录配置时未发起站点检查，只更新状态和调度时间。
  if (!useSettingsStore.getState().pixiv?.refreshToken?.trim()) {
    update({
      status: 'error',
      errorMessage: '未配置 pixiv refresh_token，请到「设置 → pixiv」填写',
      lastCheckedAt: Date.now(),
    });
    return { downloaded: 0, outcome: 'skipped' };
  }

  update({ status: 'running', errorMessage: undefined });

  const types: PixivWorkType[] =
    sub.workTypes && sub.workTypes.length > 0
      ? (sub.workTypes as PixivWorkType[])
      : ['illust', 'ugoira'];
  const matches = (w: PixivWork) => types.includes(w.type);

  try {
    const user = await fetchPixivUser(sub.username);
    const wantsPhoto = sub.mediaTypes.includes(MediaType.Photo);
    const batch = newDownloadBatch();
    let downloaded = 0;
    const feedItems: ReturnType<typeof pixivWorkToFeedItem>[] = [];
    let newestIllust = sub.lastTweetId; // 插画 + 动图共用一个列表/基线
    let newestManga = sub.lastMangaId;
    let foundNewWork = false;

    const run = async (listType: 'illust' | 'manga') => {
      const { works } = await fetchPixivWorks(sub.username, 0, listType);
      if (!works || works.length === 0) return;
      const baseline =
        listType === 'illust' ? sub.lastTweetId : sub.lastMangaId;
      const newestId = works[0].id;
      foundNewWork ||= Boolean(firstNewMatchingWork(works, baseline, matches));
      // 只保留勾选的作品类型（动图属于 illust 列表，需按 type 细分）
      const selected = works.filter(matches);
      feedItems.push(...selected.map((w) => pixivWorkToFeedItem(w, user)));

      // 新的下载（超级旁观者：跳过下载，但仍更新基线与 feed）
      if (
        newestId !== baseline &&
        baseline &&
        wantsPhoto &&
        !isSpectatorOn() &&
        !sub.observe
      ) {
        const newWorks = R.takeWhile(
          (w: PixivWork) => w.id !== baseline,
          works,
        ).filter(matches);
        for (const work of newWorks) {
          try {
            downloaded += await downloadPixivWork(work, batch, sub.id);
          } catch (err) {
            log().warn('pixiv 作品下载失败', { id: work.id, err });
          }
        }
      }
      if (listType === 'illust') newestIllust = newestId;
      else newestManga = newestId;
    };

    if (types.includes('illust') || types.includes('ugoira'))
      await run('illust');
    if (types.includes('manga')) await run('manga');

    if (feedItems.length > 0) await writeFeedItems(feedItems);

    const refreshAt = Date.now();
    update({
      ...successfulCheck(refreshAt),
      lastTweetId: newestIllust,
      lastMangaId: newestManga,
      ...(foundNewWork ? { lastNewWorkAt: refreshAt } : {}),
      displayName: user.name,
      avatar: user.avatar,
      downloadedCount: sub.downloadedCount + downloaded,
      dailyStats: addDailyStats(sub.dailyStats, downloaded),
    });

    return { downloaded, outcome: 'success' };
  } catch (err: unknown) {
    log().error('pixiv subscription check failed', {
      id: sub.id,
      err: errorInfo(err),
    });
    update(failedCheck(getErrorMessage(err) || '未知原因', Date.now()));
    return { downloaded: 0, outcome: 'failed' };
  }
}

const DEFAULT_INTERVAL_MIN = 720;

export interface DailyStat {
  count: number;
  bytes: number;
}

/**
 * 将新增数量累加到当天（本地时区），返回新对象
 */
export function addDailyStats(
  stats: Record<string, DailyStat> | undefined,
  downloaded: number,
): Record<string, DailyStat> {
  if (downloaded <= 0) return stats || {};
  const today = dayjs().format('YYYY-MM-DD');
  const prev = stats?.[today] || { count: 0, bytes: 0 };
  return {
    ...(stats || {}),
    [today]: { count: prev.count + downloaded, bytes: prev.bytes },
  };
}

/**
 * 将下载完成的字节数累加到指定订阅当天（本地时区）
 */
export function addTaskBytes(
  stats: Record<string, DailyStat> | undefined,
  bytes: number,
): Record<string, DailyStat> {
  if (bytes <= 0) return stats || {};
  const today = dayjs().format('YYYY-MM-DD');
  const prev = stats?.[today] || { count: 0, bytes: 0 };
  return {
    ...(stats || {}),
    [today]: { count: prev.count, bytes: prev.bytes + bytes },
  };
}

// 调度循环：每隔 1 秒检查一次是否有到点的订阅
async function scheduleSubscriptions() {
  const { subscriptions } = useSubscriptionStore.getState();
  const now = Date.now();

  const due = subscriptions.filter((sub) => {
    if (!sub.enabled) return false;
    if (sub.source === 'twitter' && now < rateLimitedUntil) return false;
    if (sub.status === 'running') return false;
    if (!sub.lastCheckedAt) return true; // 从未检查过
    const base = (sub.intervalMin || DEFAULT_INTERVAL_MIN) * 60 * 1000;
    // 出错的重试间隔更短（5 分钟），但绝不是每秒死循环
    const intervalMs =
      sub.status === 'error' ? Math.min(base, ERROR_RETRY_MS) : base;
    return now - sub.lastCheckedAt >= intervalMs;
  });

  // 限流检查所有到点订阅（避免瞬时高并发被 X 风控）
  if (!round && due.length) await enqueueChecks(due).finished;

  setTimeout(scheduleSubscriptions, 1000);
}

// 监听订阅发起的下载任务完成，累加字节数到当天
onTaskCompleted.listen((task) => {
  if (!task.subscriptionId || !task.totalSize || task.totalSize === Infinity) {
    return;
  }
  const { updateSubscription, subscriptions } = useSubscriptionStore.getState();
  const sub = subscriptions.find((s) => s.id === task.subscriptionId);
  if (!sub) return;
  updateSubscription(sub.id, {
    dailyStats: addTaskBytes(sub.dailyStats, task.totalSize),
  });
});

// 主窗口恢复旧档案、启动 aria2 并绑定下载事件后再检查到期作者。
let schedulerStarted = false;
export function startSubscriptionScheduler() {
  if (schedulerStarted || !useSubscriptionStore.persist.hasHydrated()) return;
  schedulerStarted = true;
  void scheduleSubscriptions();
}
