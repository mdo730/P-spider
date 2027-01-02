import MediaType from '../enums/MediaType';
import { PlatformSource } from '../platforms/types';

export type SubscriptionStatus = 'idle' | 'running' | 'error' | 'paused';

/**
 * 转贴模式（转贴从头到尾都不下载，只进时间流）：
 * - off：不抓转贴
 * - include：抓转贴进时间流（原创照常下载）
 * - only：只抓转贴进时间流，**不下载任何内容**
 */
export type RetweetMode = 'off' | 'include' | 'only';

export interface Subscription {
  id: string;
  /** 平台源：twitter / pawchive（旧数据 migrate 时补为 twitter，kemono 迁移为 pawchive） */
  source: PlatformSource;
  /** 用户 ID（screenName），Pawchive 为 service/数字ID 形式 */
  username: string;
  /** 用户昵称，用于展示（可空，轮询时刷新） */
  displayName?: string;
  /** 头像地址（可空，轮询时刷新） */
  avatar?: string;
  /** 刷新间隔（分钟） */
  intervalMin: number;
  /** 是否启用 */
  enabled: boolean;
  /** 媒体类型过滤（X / Pawchive 用；pixiv 用 workTypes） */
  mediaTypes: MediaType[];
  /** pixiv 作品类型：插画 / 漫画 / 动图；默认 ['illust','ugoira'] */
  workTypes?: ('illust' | 'manga' | 'ugoira')[];
  /** pixiv 漫画基线 id（插画+动图共用一个列表，基线复用 lastTweetId） */
  lastMangaId?: string;
  /** 转贴模式（见 RetweetMode；默认 off）。读取请用 retweetModeOf() 兼容旧数据 */
  retweetMode?: RetweetMode;
  /** 观察模式：只进时间流，**不进行任何自动下载**（默认 false） */
  observe?: boolean;
  /** @deprecated 旧字段（v6 及以前），由 retweetMode 取代；仅用于数据迁移 */
  includeRetweets?: boolean;
  /** 上次检查到的最后一条推文 id，用于增量去重 */
  lastTweetId?: string;
  /** 调度用时间。旧记录中可能是成功、失败或限流冷却，不能当作成功时间。 */
  lastCheckedAt?: number;
  /** 最近一次完成所需站点内容检查的时间。 */
  lastCheckSucceededAt?: number;
  /** 最近一次内容检查实际失败的时间，保留到下一次失败。 */
  lastCheckFailedAt?: number;
  /** 最近一次确认有符合订阅规则的新作的时间。 */
  lastNewWorkAt?: number;
  /** X / Pawchive 已记时的新作 ID，下载入队重试时避免重复记时。 */
  lastNewWorkId?: string;
  /** 累计下载数量 */
  downloadedCount: number;
  /** 每日新增下载量，key 为 YYYY-MM-DD，value 为 { 数量, 字节数 } */
  dailyStats: Record<string, { count: number; bytes: number }>;
  status: SubscriptionStatus;
  /** 最近一次错误信息 */
  errorMessage?: string;
  /** 仅忽略当前连续出现的同一错误，恢复成功或原因改变后失效。 */
  ignoredError?: string;
}
