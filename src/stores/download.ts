import { getErrorMessage } from '../utils/error';
import { fs, invoke, notification, path } from '@tauri-apps/api';
import MediaType from '../enums/MediaType';
import { nanoid } from 'nanoid';
import * as R from 'ramda';
import { create } from 'zustand';
import { CreationTask } from '../interfaces/CreationTask';
import { DownloadFilter } from '../interfaces/DownloadFilter';
import { DownloadTask } from '../interfaces/DownloadTask';
import { AriaStatus, aria2 } from '../utils/aria2';
import { getUserMedias, getUserTweets } from '../twitter/api';
import { useSettingsStore } from './settings';
import { resolveVariables } from '../utils/file-name-template';
import { FileNameTemplateData } from '../interfaces/FileNameTemplateData';
import {
  getAdapter,
  PlatformCreator,
  PlatformMedia,
  PlatformPost,
  PlatformSource,
  withCreator,
} from '../platforms';
import { toPlatformPost } from '../platforms/twitter';
import { unicodeFilenamify } from '../utils/unicode';
import dayjs from 'dayjs';
import { notification as antNotification } from 'antd';
import { EventEmitter } from '../utils/event';
import { delay } from '../utils';
import { pinUserFolderName } from '../services/user-folders';
import { routedDownloadDir, withDownloadWrite } from '../services/download-routing';
import {
  flushFailedDownloadTasks,
  loadFailedDownloadTasks,
  schedulePersistFailedTasks,
} from '../services/failed-downloads';

let _log: ICategoriedLogger;

function log() {
  if (_log) return _log;
  _log = window.log.category('DL');
  return _log;
}

/** 下载任务完成事件（携带任务信息，订阅功能借此统计字节数） */
export const onTaskCompleted = new EventEmitter<DownloadTask>();

export interface CreateDownloadTaskParams {
  source: PlatformSource;
  post: PlatformPost;
  media: PlatformMedia;
  subscriptionId?: string;
}

/** 自动重试：每个失败任务最多自动重试次数 */
const AUTO_RETRY_MAX = 8;
/** 排队中尚未提交给 aria2 的临时 gid 前缀 */
const PENDING_GID_PREFIX = 'pending-';
/** pawchive 附件请求最小间隔（服务器要求 ≤1 请求/秒） */
const PAWCHIVE_ADD_SPACING_MS = 1200;
/** 可识别的 pawchive 下载 UA（对方明确要求不要伪装浏览器） */
const PAWCHIVE_UA =
  'P-Spider/1.9.3 (+https://github.com/mdo730/P-spider)';
const MAX_PAWCHIVE_COOLDOWN_MS = 2 * 60 * 60 * 1000;

let lastPawchiveAddAt = 0;
let pawchiveCooldownUntil = 0;
/** pawchive addUri 串行链：保证同一时间只有一个请求在排队/提交 */
let pawchiveChain: Promise<void> = Promise.resolve();
let failedTasksLoaded = false;
let failedRetryLoopStarted = false;
const retryingTaskGids = new Set<string>();
const handlingFailureGids = new Set<string>();

async function withPawchiveSlot<T>(
  fn: () => Promise<T>,
  opts?: { skipIfCooling?: boolean },
): Promise<T | null> {
  let release!: () => void;
  const prev = pawchiveChain;
  pawchiveChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev.catch(() => undefined);
  try {
    for (;;) {
      const now = Date.now();
      const cooldownWait = pawchiveCooldownUntil - now;
      if (cooldownWait > 0) {
        // 全局冷却期间不发射新请求
        if (opts?.skipIfCooling) return null;
        await delay(cooldownWait);
        continue;
      }
      const spacingWait = lastPawchiveAddAt + PAWCHIVE_ADD_SPACING_MS - now;
      if (spacingWait <= 0) break;
      // 仅为了错峰（≥1.2s 间隔）而等待，不跳过
      await delay(spacingWait);
    }
    lastPawchiveAddAt = Date.now();
    return await fn();
  } finally {
    release();
  }
}

async function mergeAriaStatusToDownloadTask(
  ariaStatus: any,
  oldTask: DownloadTask,
  now = Date.now(),
): Promise<DownloadTask> {
  return {
    ...oldTask,
    gid: ariaStatus.gid,
    status: ariaStatus.status,
    completeSize: Number(ariaStatus.completedLength),
    totalSize: Number(ariaStatus.totalLength),
    downloadSpeed: Number(ariaStatus.downloadSpeed) || 0,
    fileName: await path.basename(ariaStatus.files[0].path),
    error: ariaStatus.errorMessage,
    dir: ariaStatus.dir,
    updatedAt: now,
    nextRetryAt: undefined,
    autoRetryDisabled: false,
    retryingAt: undefined,
  };
}

/**
 * 计算归档站（pawchive）帖子的保存目录：saveDirBase/<创作者名>_<service>/帖子标题。
 * 目录名加 service 后缀（如「サインこす_fanbox」），避免与 X 的显示名同名而撞进同一个文件夹。
 * 帖子含外链时目录名加 [needDL] 后缀，并幂等写入外链清单 txt（标题 + 外链）。
 * 供 prepareDownloadTask（有附件帖）与 checkArchiverSubscription（纯外链帖）复用。
 */
export async function prepareArchiverPostDir(
  post: PlatformPost,
): Promise<{ dir: string; hasExternalLinks: boolean }> {
  return withDownloadWrite(() => prepareArchiverDirectory(post));
}

async function prepareArchiverDirectory(
  post: PlatformPost,
): Promise<{ dir: string; hasExternalLinks: boolean }> {
  const settings = useSettingsStore.getState();
  const creator = post.creator;
  // service 取自 creator.id（形如 "fanbox/11229342"）
  const service =
    (creator?.id || '').split('/')[0] || post.source || 'pawchive';
  // 创作者显示名绑定（改名不新建夹），再拼 service 后缀
  let baseName = creator?.name || creator?.username || 'unknown';
  if (creator) {
    baseName = await pinUserFolderName(
      post.source || 'pawchive',
      { id: creator.id, username: creator.username },
      baseName,
    );
  }
  const creatorName = unicodeFilenamify(`${baseName}_${service}`);
  let postTitle = unicodeFilenamify(post.text || post.id || 'untitled');
  const hasExternalLinks = (post.links?.length || 0) > 0;
  if (hasExternalLinks) {
    postTitle = `${postTitle}[needDL]`;
  }
  const usualDir = await path.join(
    settings.download.saveDirBase,
    creatorName,
    postTitle,
  );
  const dir = await routedDownloadDir(
    settings.download.saveDirBase, usualDir, post.source || 'pawchive', creator,
  );
  if (hasExternalLinks) {
    // 幂等写入外链清单（同一帖多附件重复调用时避免重复写）；写入前确保目录存在
    const txtPath = await path.join(dir, '链接清单.txt');
    if (!(await fs.exists(txtPath))) {
      await fs.createDir(dir, { recursive: true });
      await fs.writeTextFile(
        txtPath,
        [`标题：${post.text || post.id || ''}`, ...(post.links || []), ''].join(
          '\n',
        ),
      );
    }
  }
  return { dir, hasExternalLinks };
}

export async function prepareDownloadTask({
  source,
  post,
  media,
  subscriptionId,
}: CreateDownloadTaskParams): Promise<DownloadTask> {
  const settings = useSettingsStore.getState();
  const downloadUrl = media.downloadUrl || media.url;
  if (!downloadUrl) {
    throw new Error('媒体没有下载链接');
  }

  let dir: string;
  let fileName: string;

  if (source === 'figmemo' || source === 'moeyo') {
    // fig-memo / moeyo：saveDirBase/<站点名>/<日期 标题>/<日期 原文件名>
    const creatorName = unicodeFilenamify(
      post.creator?.name || post.creator?.username || 'fig-memo',
    );
    const datePrefix = post.publishedAt
      ? post.publishedAt.format('YYYY-MM-DD')
      : '';
    const title = unicodeFilenamify(post.text || post.id || 'untitled');
    dir = await path.join(
      settings.download.saveDirBase,
      creatorName,
      `${datePrefix} ${title}`.trim(),
    );
    const baseName = media.fileName || `file-${media.id || Date.now()}`;
    fileName = `${datePrefix} ${baseName}`.trim();
  } else if (source !== 'twitter' && source !== 'pixiv') {
    // 归档站（pawchive）：固定两级目录；文件名走「归档站文件名模板」（空则保留原始文件名）
    const { dir: archiverDir } = await prepareArchiverPostDir(post);
    dir = archiverDir;
    const tpl = settings.download.pawchiveFileNameTemplate;
    const fallback = media.fileName || `file-${media.id || Date.now()}`;
    fileName = tpl
      ? resolveVariables(tpl, { media, post }) || fallback
      : fallback;
  } else {
    // twitter / pixiv：走文件名模板机制
    // 用户名绑定：同一账号改显示名（加活动/摊位后缀等）不再新建文件夹
    let postForDir = post;
    const creator = post.creator;
    if (creator) {
      const pinned = await pinUserFolderName(
        source,
        { id: creator.id, username: creator.username },
        creator.name || creator.username || '',
      );
      if (pinned && pinned !== creator.name) {
        postForDir = { ...post, creator: { ...creator, name: pinned } };
      }
    }
    const templateData: FileNameTemplateData = { media, post: postForDir };
    const resolvedDirName = settings.download.dirTemplate
      ? resolveVariables(settings.download.dirTemplate, templateData)
      : '';
    log().info('resolved dirName', resolvedDirName);
    dir = await path.join(settings.download.saveDirBase, resolvedDirName);
    dir = await routedDownloadDir(settings.download.saveDirBase, dir, source, creator);
    log().info('resolved dir', dir);

    fileName = resolveVariables(
      settings.download.fileNameTemplate,
      templateData,
    );
  }

  log().info('resolved fileName', fileName);

  const task: DownloadTask = {
    gid: '',
    source,
    status: AriaStatus.Waiting,
    completeSize: 0,
    totalSize: Infinity,
    fileName,
    media,
    post,
    error: '',
    dir,
    updatedAt: Date.now(),
    downloadUrl,
    ariaRetryCountRemains: AUTO_RETRY_MAX,
    subscriptionId,
  };

  return task;
}

const creationTaskAbortControllerMap = new Map<string, AbortController>();

/** 构造 aria2 addUri 的选项：归档站下载加 UA + Referer，降低 Cloudflare 限流（429） */
function aria2DownloadOptions(task: DownloadTask): Record<string, any> {
  const options: Record<string, any> = {
    dir: task.dir,
    out: task.fileName,
  };
  if (task.source !== 'twitter') {
    const isPawchive = task.source === 'pawchive';
    const referer =
      task.source === 'figmemo'
        ? 'https://fig-memo-r18.site/'
        : task.source === 'moeyo'
          ? 'https://moeyo.com/'
          : task.source === 'pixiv'
            ? 'https://www.pixiv.net/'
            : task.source === 'hpoi'
              ? 'https://www.hpoi.net/'
              : 'https://pawchive.pw/';
    const header = [
      isPawchive
        ? `User-Agent: ${PAWCHIVE_UA}`
        : 'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      `Referer: ${referer}`,
      isPawchive
        ? 'Accept: */*'
        : 'Accept: image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      'Accept-Language: zh-CN,zh;q=0.9,en;q=0.8',
      'Accept-Encoding: gzip, deflate, br',
    ];
    // pawchive 明确要求可识别 UA，不再发送浏览器 Sec-Fetch-* 伪装头
    if (!isPawchive) {
      header.push(
        'Sec-Fetch-Dest: image',
        'Sec-Fetch-Mode: no-cors',
        'Sec-Fetch-Site: cross-site',
      );
    }
    // pixiv：若填了 Cookie 一并带上（i.pximg.net 主要靠 Referer，Cookie 聊备一格）
    if (task.source === 'pixiv') {
      const cookie = useSettingsStore.getState().pixiv?.cookie;
      if (cookie) header.push(`Cookie: ${cookie}`);
    }
    options.header = header;
    if (isPawchive) {
      // 禁止 aria2 内部快速重试，统一交给后台重试队列做长退避
      options['max-tries'] = '1';
      options['retry-wait'] = '0';
    }
  }
  return options;
}

interface FailurePlan {
  retryable: boolean;
  friendlyError: string;
  delayMs: number;
  useThumb: boolean;
}

function planTaskFailure(
  task: DownloadTask,
  rawError: string,
  errorCode?: number,
): FailurePlan {
  const msg = rawError || '未知原因';
  const low = msg.toLowerCase();
  const errCode = errorCode;
  const attemptsUsed = Math.max(
    0,
    AUTO_RETRY_MAX - (task.ariaRetryCountRemains ?? 0),
  );
  const jitter = 0.9 + Math.random() * 0.2;
  const cap = (ms: number, max: number) =>
    Math.min(max, Math.round(ms * jitter));

  // 非瞬时错误：磁盘空间不足 / 本地文件读写失败 / 站点文件为空，不盲目循环重试
  const isPermanent =
    errCode === 9 ||
    (errCode !== undefined && errCode >= 12 && errCode <= 21) ||
    /源文件为空|磁盘空间不足|not enough disk|no space left|disk space|拒绝访问|permission denied|access is denied|read-only file system|无法创建|无法写入|unable to (?:create|open|rename|write)|could not (?:create|open|rename)|cannot open/i.test(
      low,
    );
  if (isPermanent) {
    return {
      retryable: false,
      friendlyError: `无法自动重试（本地文件或磁盘问题）：${msg}`,
      delayMs: 0,
      useThumb: false,
    };
  }

  const thumbUrl = task.media?.thumbUrl;
  const canUseThumb = !!thumbUrl && task.downloadUrl !== thumbUrl;

  const isNotFound =
    errCode === 3 || /resource not found|status=404|\b404\b|not found/i.test(msg);
  if (isNotFound && canUseThumb) {
    return {
      retryable: true,
      friendlyError: `原图 404，将改用缩略图重试（${msg}）`,
      delayMs: cap(15_000, 60_000),
      useThumb: true,
    };
  }
  if (isNotFound) {
    // 缩略图也 404（或没有缩略图）：改用长退避，避免无效重试
    const delayMs = cap(
      Math.min(
        60 * 60 * 1000,
        10 * 60 * 1000 * 2 ** Math.min(attemptsUsed, 3),
      ),
      60 * 60 * 1000,
    );
    return {
      retryable: true,
      friendlyError: `资源不存在（404），稍后自动重试（${msg}）`,
      delayMs,
      useThumb: false,
    };
  }

  const isPawchiveRateLimit =
    task.source === 'pawchive' &&
    /aborted|403|429|too many|forbidden|rate limit|cloudflare|bot/i.test(low);
  if (isPawchiveRateLimit) {
    // pawchive 明确限流：10 分钟起步、指数退避、最高 2 小时；同时设置全局冷却
    const base = 10 * 60 * 1000;
    const delayMs = cap(
      Math.min(MAX_PAWCHIVE_COOLDOWN_MS, base * 2 ** Math.min(attemptsUsed, 6)),
      MAX_PAWCHIVE_COOLDOWN_MS,
    );
    return {
      retryable: true,
      friendlyError: `pawchive 限流/反爬（${msg}），已加入自动重试队列`,
      delayMs,
      useThumb: false,
    };
  }

  const isRateLimit =
    /403|429|too many|forbidden|rate limit|cloudflare|aborted/i.test(low);
  if (isRateLimit) {
    const delayMs = cap(
      Math.min(60 * 60 * 1000, 2 * 60 * 1000 * 2 ** Math.min(attemptsUsed, 5)),
      60 * 60 * 1000,
    );
    return {
      retryable: true,
      friendlyError: `请求被限流（${msg}），已加入自动重试队列`,
      delayMs,
      useThumb: false,
    };
  }

  const delayMs = cap(
    Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.min(attemptsUsed, 7)),
    60 * 60 * 1000,
  );
  return {
    retryable: true,
    friendlyError: msg,
    delayMs,
    useThumb: false,
  };
}

/** 处理失败任务：可重试则安排后台自动重试并持久化，否则进入永久错误并通知 */
async function handleTaskFailure(
  task: DownloadTask,
  rawError: string,
  errorCode?: number,
): Promise<void> {
  if (task.isMega) return;
  const failureKey = task.gid;
  if (handlingFailureGids.has(failureKey)) return;
  // 任务已被删除或被新的重试 GID 替换：忽略过期事件，避免误通知
  const current = useDownloadStore
    .getState()
    .downloadTasks.find((t) => t.gid === failureKey);
  if (!current) return;
  // 同一次失败可能同时来自 aria2 事件与轮询/提交后的即时检查：已安排过重试则忽略
  if (
    current.status === AriaStatus.Error &&
    !current.retryingAt &&
    (current.autoRetryDisabled || (current.nextRetryAt ?? 0) > 0)
  ) {
    return;
  }
  handlingFailureGids.add(failureKey);
  try {
    await handleTaskFailureInternal(task, rawError, errorCode);
  } finally {
    handlingFailureGids.delete(failureKey);
  }
}

async function handleTaskFailureInternal(
  task: DownloadTask,
  rawError: string,
  errorCode?: number,
): Promise<void> {
  const plan = planTaskFailure(task, rawError, errorCode);
  const now = Date.now();
  const remainingBefore = task.ariaRetryCountRemains ?? 0;
  const store = useDownloadStore.getState();
  if (plan.retryable && remainingBefore > 0) {
    const isPawchiveRateLimit =
      task.source === 'pawchive' &&
      /aborted|403|429|too many|forbidden|rate limit|cloudflare|bot/i.test(
        rawError || '',
      );
    if (isPawchiveRateLimit) {
      // 记录全局冷却（下一次请求/重试都要等到冷却结束）
      pawchiveCooldownUntil = Math.max(
        pawchiveCooldownUntil,
        now + plan.delayMs,
      );
    }
    const nextRetryAt = Math.max(
      now + plan.delayMs,
      task.source === 'pawchive' ? pawchiveCooldownUntil : 0,
    );
    const updated: DownloadTask = {
      ...task,
      status: AriaStatus.Error,
      completeSize: 0,
      totalSize: 0,
      downloadSpeed: 0,
      error: plan.friendlyError,
      ariaErrorCode: errorCode,
      downloadUrl: plan.useThumb ? task.media.thumbUrl! : task.downloadUrl,
      // 重试次数在真正提交重试时扣减；这里只安排下一次重试
      ariaRetryCountRemains: remainingBefore,
      nextRetryAt,
      autoRetryDisabled: false,
      retryingAt: undefined,
      updatedAt: now,
    };
    store.updateDownloadTask(updated, now);
    log().warn('Task download failed, scheduled auto retry', {
      gid: task.gid,
      source: task.source,
      retryRemains: updated.ariaRetryCountRemains,
      nextRetryAt: new Date(nextRetryAt).toISOString(),
      rawError,
    });
    return;
  }
  const stoppedError = plan.retryable
    ? `${plan.friendlyError.replace('，已加入自动重试队列', '')}（已达到自动重试上限，可稍后手动重新下载）`
    : plan.friendlyError;
  const updated: DownloadTask = {
    ...task,
    status: AriaStatus.Error,
    completeSize: 0,
    totalSize: 0,
    downloadSpeed: 0,
    error: stoppedError,
    ariaErrorCode: errorCode,
    downloadUrl: plan.useThumb ? task.media.thumbUrl! : task.downloadUrl,
    ariaRetryCountRemains: 0,
    nextRetryAt: undefined,
    autoRetryDisabled: true,
    retryingAt: undefined,
    updatedAt: now,
  };
  store.updateDownloadTask(updated, now);
  const msg = '任务下载失败';
  const desc = `${updated.fileName}\n${updated.error || '未知原因'}`;
  log().error('Task download failed (auto retry stopped)', updated);
  antNotification.error({ message: msg, description: desc });
  notification.sendNotification({ title: msg, body: desc });
}

/** 重新提交一个失败任务（自动重试 / 手动重下共用） */
async function retryFailedTask(
  gid: string,
  opts: { resetRetries?: boolean; manual?: boolean } = {},
): Promise<void> {
  if (!aria2.ready) throw new Error('Aria2 尚未就绪');
  if (retryingTaskGids.has(gid)) return;
  const current = useDownloadStore
    .getState()
    .downloadTasks.find((t) => t.gid === gid);
  if (!current || current.isMega) return;
  retryingTaskGids.add(gid);
  try {
    const now = Date.now();
    const remaining = opts.resetRetries
      ? AUTO_RETRY_MAX
      : (current.ariaRetryCountRemains ?? 0);
    // 自动重试在提交时扣减一次；手动重新下载则重置为完整次数
    const remainingOnDispatch = opts.resetRetries
      ? AUTO_RETRY_MAX
      : Math.max(0, remaining - 1);
    if (current.source === 'pawchive' && Date.now() < pawchiveCooldownUntil) {
      const waiting: DownloadTask = {
        ...current,
        status: AriaStatus.Error,
        error: current.error || 'pawchive 限流冷却中，等待自动重试',
        nextRetryAt: pawchiveCooldownUntil,
        ariaRetryCountRemains: remaining,
        autoRetryDisabled: false,
        retryingAt: undefined,
        updatedAt: now,
      };
      useDownloadStore.getState().replaceDownloadTask(gid, waiting);
      return;
    }
    const baseTask: DownloadTask = {
      ...current,
      error: current.error || '',
      ariaRetryCountRemains: remainingOnDispatch,
      autoRetryDisabled: false,
      nextRetryAt: undefined,
      retryingAt: now,
      completeSize: 0,
      totalSize: Infinity,
      downloadSpeed: 0,
      updatedAt: now,
    };
    // 先切到「正在重试」状态，UI 可见；也用于取消/停止重试时中止提交
    useDownloadStore.getState().replaceDownloadTask(gid, baseTask);
    const url =
      baseTask.downloadUrl || baseTask.media.downloadUrl || baseTask.media.url;
    if (!url) throw new Error('媒体没有下载链接');
    const submit = () => withDownloadWrite(async () => {
      const t = useDownloadStore
        .getState()
        .downloadTasks.find((x) => x.gid === gid);
      if (!t || t.autoRetryDisabled) {
        return null;
      }
      baseTask.dir = await routedDownloadDir(
        useSettingsStore.getState().download.saveDirBase,
        baseTask.dir, baseTask.source, baseTask.post.creator,
      );
      const newGid = await aria2.invoke(
        'aria2.addUri',
        [url],
        aria2DownloadOptions(baseTask),
      );
      const status = await aria2.tellStatus(newGid).catch(() => null);
      return { newGid, status };
    });
    const result =
      baseTask.source === 'pawchive'
        ? await withPawchiveSlot(submit, { skipIfCooling: true })
        : await submit();
    if (!result) {
      const cur = useDownloadStore
        .getState()
        .downloadTasks.find((t) => t.gid === gid);
      if (cur?.retryingAt) {
        if (cur.source === 'pawchive' && pawchiveCooldownUntil > Date.now()) {
          // 排队期间其他任务触发限流冷却：退回等待列表，不在队列里干等
          useDownloadStore.getState().replaceDownloadTask(gid, {
            ...cur,
            retryingAt: undefined,
            status: AriaStatus.Error,
            error: 'pawchive 限流冷却中，等待自动重试',
            nextRetryAt: pawchiveCooldownUntil,
            ariaRetryCountRemains: remaining,
            autoRetryDisabled: false,
            updatedAt: Date.now(),
          });
        } else {
          // 已停止重试 / 被移除：仅清理重试中标记
          useDownloadStore.getState().replaceDownloadTask(gid, {
            ...cur,
            retryingAt: undefined,
            updatedAt: Date.now(),
          });
        }
      }
      return;
    }
    const { newGid, status } = result;
    const afterSubmit = useDownloadStore
      .getState()
      .downloadTasks.find((t) => t.gid === gid);
    if (!afterSubmit || afterSubmit.autoRetryDisabled) {
      aria2.invoke('aria2.remove', newGid).catch(() => undefined);
      if (afterSubmit?.retryingAt) {
        useDownloadStore.getState().replaceDownloadTask(gid, {
          ...afterSubmit,
          retryingAt: undefined,
          updatedAt: Date.now(),
        });
      }
      return;
    }
    const updated: DownloadTask = {
      ...baseTask,
      gid: newGid,
      downloadUrl: url,
      status: status?.status || AriaStatus.Active,
      completeSize: status ? Number(status.completedLength) : 0,
      totalSize: status ? Number(status.totalLength) : Infinity,
      downloadSpeed: status ? Number(status.downloadSpeed) || 0 : 0,
      error: status?.errorMessage || '',
      ariaErrorCode:
        status?.errorCode != null ? Number(status.errorCode) : undefined,
      nextRetryAt: undefined,
      autoRetryDisabled: false,
      retryingAt: undefined,
      updatedAt: Date.now(),
    };
    useDownloadStore.getState().replaceDownloadTask(gid, updated);
    log().info('Failed task retried', {
      oldGid: gid,
      newGid,
      source: updated.source,
    });
    if (updated.status === AriaStatus.Error) {
      await handleTaskFailure(
        updated,
        updated.error || '未知原因',
        updated.ariaErrorCode,
      );
    }
  } catch (err) {
    const cur = useDownloadStore
      .getState()
      .downloadTasks.find((t) => t.gid === gid);
    if (cur) {
      const msg = getErrorMessage(err) || String(err);
      log().warn('Retry submit failed', { gid, err });
      await handleTaskFailure(
        { ...cur, error: msg, updatedAt: Date.now() },
        msg,
        undefined,
      );
    }
  } finally {
    retryingTaskGids.delete(gid);
  }
}

/** pawchive 新任务：放进限速队列提交，冷却期间自动转为失败列表等待重试 */
function enqueueNewPawchiveTask(pendingGid: string, task: DownloadTask): void {
  void (async () => {
    try {
      const url = task.downloadUrl;
      const newGid = await withPawchiveSlot(
        () => withDownloadWrite(async () => {
          if (
            !useDownloadStore
              .getState()
              .downloadTasks.some((t) => t.gid === pendingGid)
          ) {
            return null;
          }
          task.dir = await routedDownloadDir(
            useSettingsStore.getState().download.saveDirBase,
            task.dir, task.source, task.post.creator,
          );
          return await aria2.invoke(
            'aria2.addUri',
            [url],
            aria2DownloadOptions(task),
          );
        }),
        { skipIfCooling: true },
      );
      if (!newGid) {
        const current = useDownloadStore
          .getState()
          .downloadTasks.find((t) => t.gid === pendingGid);
        if (current && pawchiveCooldownUntil > Date.now()) {
          const converted: DownloadTask = {
            ...current,
            gid: `failed-${nanoid()}`,
            status: AriaStatus.Error,
            error: 'pawchive 限流冷却中，等待自动重试',
            nextRetryAt: pawchiveCooldownUntil,
            autoRetryDisabled: false,
            ariaRetryCountRemains: current.ariaRetryCountRemains ?? AUTO_RETRY_MAX,
            completeSize: 0,
            totalSize: 0,
            downloadSpeed: 0,
            updatedAt: Date.now(),
          };
          useDownloadStore.getState().replaceDownloadTask(pendingGid, converted);
          log().warn('pawchive cooling, task queued for auto retry', {
            fileName: current.fileName,
            nextRetryAt: new Date(pawchiveCooldownUntil).toISOString(),
          });
        }
        return;
      }
      const status = await aria2.tellStatus(newGid).catch(() => null);
      const current = useDownloadStore
        .getState()
        .downloadTasks.find((t) => t.gid === pendingGid);
      if (!current) {
        aria2.invoke('aria2.remove', newGid).catch(() => undefined);
        return;
      }
      const updated: DownloadTask = {
        ...current,
        gid: newGid,
        status: status?.status || AriaStatus.Active,
        completeSize: status ? Number(status.completedLength) : 0,
        totalSize: status ? Number(status.totalLength) : Infinity,
        downloadSpeed: status ? Number(status.downloadSpeed) || 0 : 0,
        error: status?.errorMessage || '',
        ariaErrorCode:
          status?.errorCode != null ? Number(status.errorCode) : undefined,
        nextRetryAt: undefined,
        updatedAt: Date.now(),
      };
      useDownloadStore.getState().replaceDownloadTask(pendingGid, updated);
      if (updated.status === AriaStatus.Error) {
        await handleTaskFailure(
          updated,
          updated.error || '未知原因',
          updated.ariaErrorCode,
        );
      }
    } catch (err) {
      const current = useDownloadStore
        .getState()
        .downloadTasks.find((t) => t.gid === pendingGid);
      if (current) {
        const msg = getErrorMessage(err) || String(err);
        log().warn('pawchive addUri failed', { pendingGid, err });
        const failedGid = `failed-${nanoid()}`;
        const failedTask: DownloadTask = {
          ...current,
          gid: failedGid,
          error: msg,
          updatedAt: Date.now(),
        };
        useDownloadStore.getState().replaceDownloadTask(pendingGid, failedTask);
        await handleTaskFailure(failedTask, msg, undefined);
      }
    }
  })();
}

export interface DownloadStore {
  currentTab: string;
  setCurrentTab: (tab: string) => void;

  downloadTasks: DownloadTask[];
  autoSyncTaskIds: string[];
  setAutoSyncTaskIds: (ids: string[]) => void;
  createDownloadTask: (params: CreateDownloadTaskParams) => Promise<void>;
  batchCreateDownloadTask: (
    paramsList: CreateDownloadTaskParams[],
  ) => Promise<number>;
  pauseDownloadTask: (gid: string) => Promise<void>;
  pauseAllDownloadTask: () => Promise<void>;
  unpauseDownloadTask: (gid: string) => Promise<void>;
  unpauseAllDownloadTask: () => Promise<void>;
  removeDownloadTask: (gid: string) => Promise<void>;
  batchRemoveDownloadTasks: (gids: string[]) => Promise<void>;
  syncDownloadTaskStatus: (gid: string) => Promise<void>;
  updateDownloadTask: (task: DownloadTask, now?: number) => void;
  /** 按旧 gid 替换任务（失败任务重试获得新 gid / pending 任务提交后替换） */
  replaceDownloadTask: (oldGid: string, task: DownloadTask) => void;
  batchUpdateDownloadTasks: (tasks: DownloadTask[]) => void;
  /** 加入一个非 aria2（MEGA）下载任务，直接进下载管理列表 */
  addExternalDownloadTask: (task: DownloadTask) => void;
  redownloadTask: (gid: string) => Promise<void>;
  batchRedownloadTask: (gid: string[]) => Promise<void>;
  /** 停止某个失败任务的自动重试（保留在错误列表，可手动重新下载） */
  stopAutoRetryTask: (gid: string) => void;

  creationTasks: CreationTask[];
  createCreationTask: (
    source: PlatformSource,
    creator: PlatformCreator,
    filter: DownloadFilter,
  ) => void;
  removeCreationTask: (id: string) => void;
  updateCreationTask: (task: CreationTask) => void;
}

export const useDownloadStore = create<DownloadStore>((set, get) => ({
  currentTab: '',
  setCurrentTab: (tab) => set({ currentTab: tab }),

  autoSyncTaskIds: [],
  setAutoSyncTaskIds: (ids) => set({ autoSyncTaskIds: ids }),

  downloadTasks: [],
  createDownloadTask: (params) => withDownloadWrite(async () => {
    const task = await prepareDownloadTask(params);

    if (task.source === 'pawchive') {
      if (pawchiveCooldownUntil > Date.now()) {
        task.gid = `failed-${nanoid()}`;
        task.status = AriaStatus.Error;
        task.error = 'pawchive 限流冷却中，等待自动重试';
        task.nextRetryAt = pawchiveCooldownUntil;
        task.autoRetryDisabled = false;
        set({ downloadTasks: get().downloadTasks.concat(task) });
        return;
      }
      const pendingGid = `${PENDING_GID_PREFIX}${nanoid()}`;
      task.gid = pendingGid;
      task.status = AriaStatus.Waiting;
      set({ downloadTasks: get().downloadTasks.concat(task) });
      enqueueNewPawchiveTask(pendingGid, task);
      return;
    }

    const gid = await aria2.invoke(
      'aria2.addUri',
      [task.downloadUrl],
      aria2DownloadOptions(task),
    );
    task.gid = gid;

    const status = await aria2.tellStatus(task.gid);
    task.status = status.status;
    if (status.status === AriaStatus.Error) {
      task.error = status.errorMessage || '未知原因';
      task.ariaErrorCode =
        status.errorCode != null ? Number(status.errorCode) : undefined;
    }

    set({
      downloadTasks: get().downloadTasks.concat(task),
    });
    if (task.status === AriaStatus.Error) {
      await handleTaskFailure(
        task,
        task.error || '未知原因',
        task.ariaErrorCode,
      );
    }
  }),
  updateDownloadTask: (task, now = Date.now()) => {
    const oldTasks = get().downloadTasks;
    const oldTaskIndex = get().downloadTasks.findIndex(
      (t) => t.gid === task.gid,
    );
    if (oldTaskIndex === -1) return;
    const oldTask = oldTasks[oldTaskIndex];
    if (oldTask.updatedAt > now) return;
    const newTasks = R.adjust(oldTaskIndex, R.always(task))(oldTasks);
    set({
      downloadTasks: newTasks,
    });
  },
  replaceDownloadTask: (oldGid, task) => {
    const oldTasks = get().downloadTasks;
    const idx = oldTasks.findIndex((t) => t.gid === oldGid);
    if (idx === -1) return;
    const newTasks = oldTasks.slice();
    newTasks[idx] = task;
    set({ downloadTasks: newTasks });
  },
  batchUpdateDownloadTasks: (tasks) => {
    const { downloadTasks: oldTasks } = get();
    const newTaskMap = R.pipe<
      [DownloadTask[]],
      [DownloadTask['gid'], DownloadTask][],
      Record<string, DownloadTask>
    >(
      R.map((t: DownloadTask) => [t.gid, t]),
      R.fromPairs,
    )(tasks);

    const newTasks = oldTasks.map((oldTask) => {
      const newTask = newTaskMap[oldTask.gid];
      if (!newTask) return oldTask;
      if (newTask.updatedAt < oldTask.updatedAt) {
        return oldTask;
      }
      return newTask;
    });

    set({
      downloadTasks: newTasks,
    });
  },
  addExternalDownloadTask: (task) => {
    set({ downloadTasks: get().downloadTasks.concat(task) });
  },
  batchCreateDownloadTask: (paramsList) => withDownloadWrite(async () => {
    const tasks: DownloadTask[] = [];
    const settings = useSettingsStore.getState();

    for (const params of paramsList) {
      const task = await prepareDownloadTask(params);
      // 跳过本地已存在的同名文件（sameFileSkip 设置开启时），避免重复下载
      if (settings.download.sameFileSkip) {
        const filePath = await path.join(task.dir, task.fileName);
        if (await fs.exists(filePath)) {
          let size = 1;
          try {
            size = await invoke<number>('file_size', { path: filePath });
          } catch {
            size = 1;
          }
          // 0 字节（下载失败/中断）视为缺失 → 重新下载
          if (size > 0) {
            log().info('Skip because sameFileSkip', task.fileName);
            continue;
          }
          log().info('Re-download empty file', task.fileName);
        }
      }
      tasks.push(task);
    }

    if (tasks.length === 0) {
      return 0;
    }

    const normalTasks = tasks.filter((t) => t.source !== 'pawchive');
    const pawTasks = tasks.filter((t) => t.source === 'pawchive');

    if (normalTasks.length > 0) {
      const gids: string[] = (
        await aria2.batchInvoke(
          normalTasks.map((task) => ({
            methodName: 'aria2.addUri',
            params: [[task.downloadUrl], aria2DownloadOptions(task)],
          })),
        )
      ).flat();
      const statusMap = await aria2.tellStatus(gids);
      normalTasks.forEach((task, index) => {
        task.gid = gids[index];
        const st = statusMap[task.gid];
        task.status = st?.status || AriaStatus.Active;
        if (task.status === AriaStatus.Error) {
          task.error = st?.errorMessage || '未知原因';
          task.ariaErrorCode =
            st?.errorCode != null ? Number(st.errorCode) : undefined;
        }
      });
    }

    // pawchive：不要一次性提交，按 ≥1.2s 间隔串行入队；若正处于限流冷却则直接进失败重试列表
    for (const task of pawTasks) {
      if (pawchiveCooldownUntil > Date.now()) {
        task.gid = `failed-${nanoid()}`;
        task.status = AriaStatus.Error;
        task.error = 'pawchive 限流冷却中，等待自动重试';
        task.nextRetryAt = pawchiveCooldownUntil;
        task.autoRetryDisabled = false;
      } else {
        task.gid = `${PENDING_GID_PREFIX}${nanoid()}`;
        task.status = AriaStatus.Waiting;
      }
    }

    const newTasks = get().downloadTasks.concat(normalTasks, pawTasks);
    set({
      downloadTasks: newTasks,
    });
    for (const task of normalTasks) {
      if (task.status === AriaStatus.Error) {
        await handleTaskFailure(
          task,
          task.error || '未知原因',
          task.ariaErrorCode,
        );
      }
    }
    for (const task of pawTasks) {
      if (task.gid.startsWith(PENDING_GID_PREFIX)) {
        enqueueNewPawchiveTask(task.gid, task);
      }
    }
    return tasks.length;
  }),
  pauseDownloadTask: async (gid) => {
    const task = get().downloadTasks.find((t) => t.gid === gid);
    if (
      !task ||
      task.isMega ||
      task.status === AriaStatus.Error ||
      gid.startsWith(PENDING_GID_PREFIX)
    ) {
      return;
    }
    await aria2.invoke('aria2.pause', gid);
  },
  pauseAllDownloadTask: async () => {
    await aria2.invoke('aria2.pauseAll');
  },
  unpauseDownloadTask: async (gid) => {
    const task = get().downloadTasks.find((t) => t.gid === gid);
    if (task?.isMega) return;
    await aria2.invoke('aria2.unpause', gid);
  },
  unpauseAllDownloadTask: async () => {
    await aria2.invoke('aria2.unpauseAll');
  },
  removeDownloadTask: async (gid) => {
    const task = get().downloadTasks.find((t) => t.gid === gid);
    if (
      task &&
      !task.isMega &&
      task.status !== AriaStatus.Error &&
      !gid.startsWith(PENDING_GID_PREFIX) &&
      aria2.ready
    ) {
      aria2.invoke('aria2.remove', gid).catch((err) => {
        log().warn('Remove aria2 task failed', { gid, err });
      });
    }
    const state = get();
    set({
      downloadTasks: R.filter((v: DownloadTask) => v.gid !== gid)(
        state.downloadTasks,
      ),
      autoSyncTaskIds: R.filter((v: string) => v !== gid)(
        state.autoSyncTaskIds,
      ),
    });
  },
  batchRemoveDownloadTasks: async (gids) => {
    const tasks = get().downloadTasks;
    const liveGids = gids.filter((gid) => {
      const t = tasks.find((x) => x.gid === gid);
      return (
        t &&
        !t.isMega &&
        t.status !== AriaStatus.Error &&
        !gid.startsWith(PENDING_GID_PREFIX)
      );
    });
    if (liveGids.length > 0 && aria2.ready) {
      aria2
        .batchInvoke(
          liveGids.map((gid) => ({
            methodName: 'aria2.remove',
            params: [gid],
          })),
        )
        .catch((err) => {
          log().error({ gids: liveGids, err });
        });
    }
    set({
      downloadTasks: R.filter((v: DownloadTask) => !gids.includes(v.gid))(
        get().downloadTasks,
      ),
      autoSyncTaskIds: R.filter((v: string) => !gids.includes(v))(
        get().autoSyncTaskIds,
      ),
    });
  },
  redownloadTask: async (gid) => {
    const store = get();
    const oldTask = store.downloadTasks.find((t) => t.gid === gid);
    if (!oldTask) {
      throw new Error('找不到旧的下载任务');
    }
    // MEGA 任务：移除后重新入队（后台下载，跳过已存在文件）
    if (oldTask.isMega) {
      await store.removeDownloadTask(oldTask.gid);
      const { downloadMegaLink } = await import('../services/mega');
      void downloadMegaLink(oldTask.downloadUrl, oldTask.post, oldTask.dir);
      return;
    }
    // 失败任务（含重启后恢复的失败任务）：走重试队列，保留/重置重试次数
    if (
      oldTask.status === AriaStatus.Error ||
      oldTask.gid.startsWith('failed-') ||
      oldTask.nextRetryAt !== undefined ||
      oldTask.autoRetryDisabled
    ) {
      await retryFailedTask(oldTask.gid, { manual: true, resetRetries: true });
      return;
    }
    await store.removeDownloadTask(oldTask.gid);
    await store.createDownloadTask({
      source: oldTask.source,
      post: oldTask.post,
      media: oldTask.media,
    });
  },
  batchRedownloadTask: async (gids) => {
    const store = get();
    const oldTasks = store.downloadTasks.filter((t) => gids.includes(t.gid));
    if (oldTasks.length === 0) {
      throw new Error('找不到旧的下载任务');
    }
    for (const t of oldTasks) {
      await get().redownloadTask(t.gid);
    }
  },
  stopAutoRetryTask: (gid) => {
    const task = get().downloadTasks.find((t) => t.gid === gid);
    if (!task || task.isMega) return;
    const now = Date.now();
    get().updateDownloadTask(
      {
        ...task,
        status: AriaStatus.Error,
        autoRetryDisabled: true,
        nextRetryAt: undefined,
        retryingAt: undefined,
        ariaRetryCountRemains: 0,
        error: task.error || '已手动停止自动重试',
        updatedAt: now,
      },
      now,
    );
  },
  syncDownloadTaskStatus: async (gid) => {
    const { downloadTasks, updateDownloadTask } = get();
    const index = downloadTasks.findIndex((v) => v.gid === gid);
    if (index === -1) {
      return;
    }
    const task = downloadTasks[index];
    const now = Date.now();
    const status = await aria2.tellStatus(gid);

    if (status.status === 'error') {
      const rawError = status.errorMessage || '未知原因';
      const code =
        status.errorCode != null ? Number(status.errorCode) : undefined;
      log().warn('Task download failed, checking auto retry', {
        gid,
        source: task.source,
        errorCode: code,
        errorMessage: rawError,
      });
      await handleTaskFailure(
        {
          ...task,
          gid: status.gid || task.gid,
          error: rawError,
          ariaErrorCode: code,
          updatedAt: now,
        },
        rawError,
        code,
      );
    } else {
      const newTask = await mergeAriaStatusToDownloadTask(status, task);
      updateDownloadTask(newTask, now);

      // 任务首次完成时触发，供订阅统计与下载历史记录使用
      if (status.status === 'complete' && task.status !== 'complete') {
        // 源文件为空（0 字节，站点本身损坏的图）→ 当失败处理，删掉空文件，避免留一堆 0 字节
        const fp = await path.join(newTask.dir, newTask.fileName);
        const sz = await invoke<number>('file_size', { path: fp }).catch(
          () => 0,
        );
        if (sz === 0) {
          await fs.removeFile(fp).catch(() => undefined);
          await handleTaskFailure(
            {
              ...newTask,
              status: AriaStatus.Error,
              completeSize: 0,
              error: '源文件为空（0 字节，站点图已损坏）',
              updatedAt: Date.now(),
            },
            '源文件为空（0 字节，站点图已损坏）',
            undefined,
          );
          return;
        }
        // GIF：下载即转成真实 .gif（需系统 ffmpeg + 设置开启），并替换 mp4
        if (
          useSettingsStore.getState().download.gifToRealGif &&
          newTask.media.type === MediaType.Gif &&
          /\.mp4$/i.test(newTask.fileName)
        ) {
          try {
            const src = await path.join(newTask.dir, newTask.fileName);
            const gifName = newTask.fileName.replace(/\.mp4$/i, '.gif');
            const dst = await path.join(newTask.dir, gifName);
            await invoke('convert_video_to_gif', { src, dst });
            await fs.removeFile(src);
            newTask.fileName = gifName;
            updateDownloadTask(newTask, Date.now());
            log().info('GIF 已转真 gif', dst);
          } catch (err) {
            log().warn('GIF 转换失败，保留 mp4', err);
          }
        }
        onTaskCompleted.emit(newTask);
      }
    }
  },

  creationTasks: [],
  createCreationTask: (source, creator, filter) => {
    const id = nanoid();
    const abortController = new AbortController();
    creationTaskAbortControllerMap.set(id, abortController);
    set({
      creationTasks: [
        ...get().creationTasks,
        {
          id,
          source,
          creator,
          filter,
          status: 'waiting',
          completeCount: 0,
          skipCount: 0,
        },
      ],
    });
  },
  removeCreationTask: (id) => {
    const abortController = creationTaskAbortControllerMap.get(id);
    if (!abortController) {
      return;
    }
    abortController.abort();
    creationTaskAbortControllerMap.delete(id);
    set({
      creationTasks: get().creationTasks.filter((v) => v.id !== id),
    });
  },
  updateCreationTask: (task) => {
    set({
      creationTasks: get().creationTasks.map((oldTask) => {
        if (oldTask.id === task.id) return task;
        return oldTask;
      }),
    });
  },
}));

async function runCreationTask(task: CreationTask, abortSignal: AbortSignal) {
  log().info('Run creation task', task);
  const { filter, creator, source } = task;

  const { batchCreateDownloadTask, updateCreationTask } =
    useDownloadStore.getState();
  const settings = useSettingsStore.getState();

  let completeCount = 0;
  let skipCount = 0;

  let now = dayjs();
  const since = filter.dateRange?.[0] || dayjs.unix(0);
  const until = filter.dateRange?.[1] || now.clone();
  let nextCursor: string | undefined | null = undefined;

  // 按平台分发「拉一页」：twitter 走原始 api（转 Platform 模型），归档站走适配器
  const fetchPage = async (
    cursor?: string,
  ): Promise<{ posts: PlatformPost[]; cursor: string | null }> => {
    if (source === 'twitter') {
      const getListFn =
        filter.source === 'medias' ? getUserMedias : getUserTweets;
      const { twitterPosts, cursor: next } = await getListFn(
        creator.id,
        cursor,
      );
      return { posts: twitterPosts.map(toPlatformPost), cursor: next };
    }
    const adapter = getAdapter(source);
    return adapter.fetchPosts(creator.id, cursor, 50, {
      workTypes: filter.workTypes,
    });
  };

  const getMediaCounts = R.reduce((acc: number, elem: PlatformPost) => {
    return acc + (elem.medias?.length || 0);
  }, 0);

  // 限流（429）时等待恢复后重试同一页，而不是让整个任务失败
  const fetchPageWithRetry = async (
    cursor?: string,
  ): Promise<{ posts: PlatformPost[]; cursor: string | null }> => {
    for (;;) {
      try {
        const r = await fetchPage(cursor);
        if (task.note) {
          task.note = undefined;
          updateCreationTask({ ...task, completeCount, skipCount });
        }
        return r;
      } catch (err: unknown) {
        const reset = (err as { rateLimitReset?: number })?.rateLimitReset;
        if (reset) {
          const waitMs = Math.min(
            20 * 60 * 1000,
            Math.max(5000, reset - Date.now() + 3000),
          );
          log().warn(
            `X 限流，等待 ${Math.round(waitMs / 1000)} 秒后继续（cursor=${cursor ?? ''}）`,
          );
          const note = `X 限流，约 ${Math.max(
            1,
            Math.round(waitMs / 60000),
          )} 分钟后自动继续`;
          updateCreationTask({ ...task, completeCount, skipCount, note });
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw err;
      }
    }
  };

  while (nextCursor !== null && now.isAfter(since)) {
    if (abortSignal.aborted) {
      return;
    }

    log().info('CreationTask fetching', nextCursor);
    const { posts, cursor } = await fetchPageWithRetry(nextCursor);
    if (abortSignal.aborted) break;
    nextCursor = cursor;
    // 本页最早帖时间作为推进基线；若本页全无发布时间则视为到底，避免死循环
    const lastPub = R.last(posts)?.publishedAt;
    now = lastPub || dayjs.unix(0);
    log().info('Now', now.format('YYYY-MM-DD'), 'next cursor', nextCursor);
    // fetchPosts 返回的帖子 creator 无 name，填充已解析的 creator（目录命名用创作者名）
    const enrichedPosts = withCreator(posts, task.creator);
    const filteredPosts = enrichedPosts.filter(
      R.allPass([
        (post) => (post.medias ? post.medias.length >= 0 : false),
        (post) => {
          if (!post.publishedAt) return true;
          return until ? post.publishedAt.isBefore(until) : true;
        },
        (post) => {
          if (!post.publishedAt) return true;
          return since ? post.publishedAt.isAfter(since) : true;
        },
      ]),
    );

    const filteredCount = getMediaCounts(posts) - getMediaCounts(filteredPosts);
    skipCount += filteredCount;
    log().info('FilteredPosts', filteredPosts);

    if (filteredPosts.length === 0) {
      updateCreationTask({
        ...task,
        completeCount,
        skipCount,
      });
      continue;
    }

    // 归档站帖内含 MEGA 网盘链接：后台串行下载到帖子目录的 mega/ 子夹
    // 动态 import：mega 服务依赖本模块（prepareArchiverPostDir），避免静态环形依赖
    if (source === 'pawchive') {
      const { enqueueMegaDownloads } = await import('../services/mega');
      enqueueMegaDownloads(filteredPosts);
    }

    const paramsList: CreateDownloadTaskParams[] = [];
    // pixiv ugoira 动图：不能走 aria2 直链，单独收集后走「zip→转码」支路
    const ugoiraItems: { post: PlatformPost; media: PlatformMedia }[] = [];

    for (const post of filteredPosts) {
      const filteredMedias = (post.medias || []).filter(
        R.allPass([
          (media) => {
            if (!filter.mediaTypes) return false;
            return filter.mediaTypes.includes(media.type);
          },
        ]),
      );

      log().info('FilteredMedias', filteredMedias);
      for (const media of filteredMedias) {
        if (media.ugoira) {
          ugoiraItems.push({ post, media });
          continue;
        }
        const prepared = await prepareDownloadTask({
          source,
          post,
          media,
        });
        log().info('Prepared download task', prepared);
        const filePath = await path.join(prepared.dir, prepared.fileName);
        log().info('Resolved file path', filePath);
        if (settings.download.sameFileSkip && (await fs.exists(filePath))) {
          skipCount++;
          log().info('Skip because sameFileSkip', media);
          continue;
        }
        paramsList.push({
          source,
          media,
          post,
        });
      }
    }

    log().info('Params', paramsList);

    if (paramsList.length === 0 && ugoiraItems.length === 0) {
      updateCreationTask({
        ...task,
        completeCount,
        skipCount,
      });
      continue;
    }

    if (paramsList.length > 0) {
      await batchCreateDownloadTask(paramsList);
      completeCount += paramsList.length;
    }

    if (ugoiraItems.length > 0) {
      // 动态 import：pixiv-download 依赖本模块，避免静态环形依赖
      const { downloadUgoiraFromMedia } = await import(
        '../services/pixiv-download'
      );
      for (const it of ugoiraItems) {
        if (abortSignal.aborted) break;
        try {
          completeCount += await downloadUgoiraFromMedia(it.post, it.media);
        } catch (err) {
          log().error('ugoira download failed', { id: it.post.id, err });
        }
      }
    }

    updateCreationTask({
      ...task,
      completeCount,
      skipCount,
    });

    if (abortSignal.aborted) break;
    // 轻微间隔，降低连续请求触发限流的概率
    await new Promise((r) => setTimeout(r, 300));
  }
}

// Schedules creation tasks
async function scheduleCreationTasks() {
  const { creationTasks, removeCreationTask, updateCreationTask } =
    useDownloadStore.getState();

  if (R.isEmpty(creationTasks)) {
    requestIdleCallback(scheduleCreationTasks);
    return;
  }

  // Check if there was a creation task running
  if (creationTasks.find((task) => task.status === 'active')) {
    requestIdleCallback(scheduleCreationTasks);
    return;
  }

  // Pick one waiting task from head
  const task = R.head(creationTasks) as CreationTask;
  const abortController = creationTaskAbortControllerMap.get(
    task.id,
  ) as AbortController;

  if (abortController.signal.aborted) {
    log().info('Aborted creation task, remove it', task);
    removeCreationTask(task.id);
    requestIdleCallback(scheduleCreationTasks);
    return;
  }

  task.status = 'active';
  updateCreationTask(task);

  try {
    await runCreationTask(task, abortController.signal);
    log().info('Completed creation task, remove it', task);
    removeCreationTask(task.id);
  } catch (err: unknown) {
    log().error('runCreationTaskError', err);
    removeCreationTask(task.id);
    const reason =
      typeof err === 'string' ? err : getErrorMessage(err) || '未知原因';
    notification.sendNotification({
      title: '爬虫任务运行失败',
      body: reason,
    });
    antNotification.error({
      message: `爬虫任务运行失败：${reason}`,
    });
  }

  requestIdleCallback(scheduleCreationTasks);
}

scheduleCreationTasks();

const INTERVAL = 500;
// Auto sync tasks
async function scheduleAutoSyncTasks() {
  const snapshot = useDownloadStore.getState();
  const existingGids = new Set(snapshot.downloadTasks.map((t) => t.gid));
  const ids = snapshot.autoSyncTaskIds.filter(
    (id) => !id.startsWith(PENDING_GID_PREFIX) && existingGids.has(id),
  );
  if (ids.length !== snapshot.autoSyncTaskIds.length) {
    // 清理已删除 / 已替换 GID 的轮询项，避免空转
    snapshot.setAutoSyncTaskIds(ids);
  }
  if (ids.length === 0) {
    setTimeout(scheduleAutoSyncTasks, INTERVAL);
    return;
  }
  if (!aria2.ready) {
    setTimeout(scheduleAutoSyncTasks, INTERVAL);
    return;
  }

  try {
    const now = Date.now();
    const resultMap = await aria2.tellStatus(ids);

    // aria2 里已不存在的 GID（应用崩溃 / 内核重启后）：停止轮询并标记失效。
    // 否则会以 500ms 一次的频率永远查「GID not found」，日志和 CPU 都白烧。
    const missing = ids.filter((id) => !resultMap[id]);
    if (missing.length > 0) {
      const missingSet = new Set(missing);
      const store = useDownloadStore.getState();
      const missingTasks = store.downloadTasks.filter((t) =>
        missingSet.has(t.gid),
      );
      store.setAutoSyncTaskIds(ids.filter((id) => !missingSet.has(id)));
      log().warn('清理失效的下载任务 GID', { removed: missing.length });
      for (const t of missingTasks) {
        await handleTaskFailure(
          {
            ...t,
            status: AriaStatus.Error,
            error: '任务已在 aria2 中失效，将自动重新提交',
            updatedAt: now,
          },
          '任务已在 aria2 中失效，将自动重新提交',
          undefined,
        );
      }
    }

    const { downloadTasks, batchUpdateDownloadTasks } =
      useDownloadStore.getState();
    const failedFromPoll: {
      task: DownloadTask;
      rawError: string;
      code?: number;
    }[] = [];
    const newTasks = await Promise.all(
      downloadTasks.map<Promise<DownloadTask>>(async (oldTask) => {
        // Do not update status after someone updated it during query
        if (oldTask.updatedAt > now) return oldTask;
        const st = resultMap[oldTask.gid];
        if (!st) return oldTask;
        // 已进入失败重试队列的任务不要被轮询覆盖重试计划
        if (oldTask.status === AriaStatus.Error) return oldTask;
        if (st.status === AriaStatus.Error) {
          const rawError = st.errorMessage || '未知原因';
          const code =
            st.errorCode != null ? Number(st.errorCode) : undefined;
          failedFromPoll.push({
            task: {
              ...oldTask,
              error: rawError,
              ariaErrorCode: code,
              updatedAt: now,
            },
            rawError,
            code,
          });
          return oldTask;
        }
        return mergeAriaStatusToDownloadTask(st, oldTask, now);
      }),
    );

    batchUpdateDownloadTasks(newTasks);
    for (const f of failedFromPoll) {
      await handleTaskFailure(f.task, f.rawError, f.code);
    }
  } catch (err) {
    log().warn('Auto sync failed task statuses', err);
  }

  setTimeout(scheduleAutoSyncTasks, INTERVAL);
}

scheduleAutoSyncTasks();

/** 自动重试后台循环：每 3 秒检查一次到期的失败任务 */
function startFailedRetryLoop() {
  if (failedRetryLoopStarted) return;
  failedRetryLoopStarted = true;
  const tick = async () => {
    try {
      if (
        failedTasksLoaded &&
        aria2.ready &&
        useSettingsStore.getState().download.autoRetryFailed !== false
      ) {
        const now = Date.now();
        const candidates = useDownloadStore
          .getState()
          .downloadTasks.filter(
            (t) =>
              t.status === AriaStatus.Error &&
              !t.isMega &&
              !t.autoRetryDisabled &&
              (t.ariaRetryCountRemains ?? 0) > 0 &&
              (t.nextRetryAt ?? 0) <= now &&
              !retryingTaskGids.has(t.gid),
          )
          .sort((a, b) => (a.nextRetryAt || 0) - (b.nextRetryAt || 0));
        let pawTried = 0;
        let otherTried = 0;
        for (const t of candidates) {
          if (t.source === 'pawchive') {
            if (pawTried >= 1 || Date.now() < pawchiveCooldownUntil) continue;
            pawTried++;
          } else {
            if (otherTried >= 2) continue;
            otherTried++;
          }
          void retryFailedTask(t.gid).catch((err) =>
            log().warn('Auto retry failed', { gid: t.gid, err }),
          );
        }
      }
    } catch (err) {
      log().warn('Failed retry loop tick error', err);
    }
    window.setTimeout(tick, 3000);
  };
  window.setTimeout(tick, 5000);
}

/** 启动时调用：恢复上次的失败下载任务并开启后台自动重试 */
export async function loadPersistedFailedTasks(): Promise<void> {
  if (failedTasksLoaded) return;
  const loaded = await loadFailedDownloadTasks();
  const existing = useDownloadStore.getState().downloadTasks;
  const have = new Set(existing.map((t) => t.gid));
  const extra = loaded.filter((t) => !have.has(t.gid));
  // 恢复 pawchive 全局限流冷却：避免重启后后台新任务或重试立刻撞限流
  const loadedNow = Date.now();
  const restoredCooldown = extra
    .filter(
      (t) =>
        t.source === 'pawchive' &&
        /限流|反爬|冷却/.test(t.error || '') &&
        (t.nextRetryAt ?? 0) > loadedNow,
    )
    .reduce((max, t) => Math.max(max, t.nextRetryAt ?? 0), 0);
  if (restoredCooldown > 0) {
    pawchiveCooldownUntil = Math.max(pawchiveCooldownUntil, restoredCooldown);
  }
  if (extra.length > 0) {
    // 启动时积压的 pawchive 失败任务错峰重试，避免重启后一拥而上再次触发限流
    const now = Date.now();
    let pawOrder = 0;
    const staggered = extra.map((t) => {
      if (
        t.source === 'pawchive' &&
        t.status === AriaStatus.Error &&
        !t.autoRetryDisabled &&
        (t.ariaRetryCountRemains ?? 0) > 0 &&
        (t.nextRetryAt ?? 0) <= now
      ) {
        const nextRetryAt = now + 5000 + pawOrder * 2000;
        pawOrder++;
        return { ...t, nextRetryAt };
      }
      return t;
    });
    useDownloadStore.setState({ downloadTasks: existing.concat(staggered) });
  }
  failedTasksLoaded = true;
  // 初始化持久化 key（内容与磁盘一致时不会重复写）
  schedulePersistFailedTasks(useDownloadStore.getState().downloadTasks, false);
  startFailedRetryLoop();
}

useDownloadStore.subscribe((state, prev) => {
  if (!failedTasksLoaded) return;
  if (state.downloadTasks !== prev.downloadTasks) {
    schedulePersistFailedTasks(state.downloadTasks);
  }
});

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    void flushFailedDownloadTasks();
  });
}
