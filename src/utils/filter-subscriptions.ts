import type {
  Subscription,
  SubscriptionStatus,
} from '../interfaces/Subscription';
import type { PlatformSource } from '../platforms/types';

/**
 * 2.0 订阅管理页使用的纯筛选与搜索函数。
 *
 * - 只读取传入记录，不联网、不读写存储、不修改输入。
 * - 条件之间取交集；未提供的条件视为不限制。
 * - 结果保持输入顺序与重复作者记录。
 */

/** 旧版本可能缺少 source，或仍使用已迁移的 kemono。 */
export type SubscriptionSourceLike = PlatformSource | 'kemono';

/** 兼容缺失 source 的旧订阅记录；输出仍保持原记录类型。 */
export type FilterableSubscription = Omit<Subscription, 'source'> & {
  source?: SubscriptionSourceLike | null;
};

/** 按作者已保存的 observe 规则划分接收方式；不计算全局暂停与仅转贴。 */
export type SubscriptionReceiveMode = 'updates-only' | 'auto-download';

export interface SubscriptionFilter {
  /** 平台筛选；省略 / null 表示全部平台。 */
  source?: PlatformSource | null;
  /** 接收方式；省略 / null 表示全部。 */
  receiveMode?: SubscriptionReceiveMode | null;
  /** 状态筛选；省略 / null 表示全部。 */
  status?: SubscriptionStatus | 'alerts' | null;
  /** 关键词；忽略首尾空白与大小写，空串表示不限制。 */
  keyword?: string | null;
}

/** 与现有持久化迁移一致：缺失 source 归为 twitter，旧 kemono 归为 pawchive。 */
export function sourceOfSubscription(
  sub: Pick<FilterableSubscription, 'source'>,
): PlatformSource {
  if (sub.source === 'kemono') return 'pawchive';
  return sub.source || 'twitter';
}

/** observe === true 为「只看更新」，其余（false / 缺失）为「自动下载」。 */
export function receiveModeOfSubscription(
  sub: Pick<FilterableSubscription, 'observe'>,
): SubscriptionReceiveMode {
  return sub.observe === true ? 'updates-only' : 'auto-download';
}

/**
 * 实际用于筛选的状态：enabled === false 一律归为 paused；
 * 否则沿用记录已有的 status（idle 仅表示记录的 idle，不推断检查成功）。
 */
export function effectiveSubscriptionStatus(
  sub: Pick<FilterableSubscription, 'enabled' | 'status'>,
): SubscriptionStatus {
  return sub.enabled === false ? 'paused' : sub.status;
}

export function hasSubscriptionAlert(sub: FilterableSubscription): boolean {
  return effectiveSubscriptionStatus(sub) === 'error' &&
    sub.ignoredError !== (sub.errorMessage ?? '');
}

function normalizeSearchText(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * 关键词匹配 displayName、username（含平台标识）。
 * - X：允许查询以 @ 开头；记录里的 @ 前缀也能被无前缀查询命中。
 * - pixiv：username 即数字 ID，全程按字符串处理，超长数字不转 number。
 * - Pawchive：username 形如 service/数字ID，service/ID 与数字部分都可查询。
 * - 不匹配内部订阅记录 id。
 */
export function matchesSubscriptionKeyword(
  sub: Pick<FilterableSubscription, 'displayName' | 'username'>,
  keyword: string | null | undefined,
): boolean {
  const trimmed = normalizeSearchText(keyword);
  if (!trimmed) return true;
  const needle = trimmed.startsWith('@') ? trimmed.slice(1).trim() : trimmed;
  if (!needle) return true;

  return [sub.displayName, sub.username].some((field) =>
    normalizeSearchText(field).includes(needle),
  );
}

export function matchesSubscriptionFilter(
  sub: FilterableSubscription,
  filter?: SubscriptionFilter | null,
): boolean {
  if (!filter) return true;
  if (filter.source && sourceOfSubscription(sub) !== filter.source) {
    return false;
  }
  if (
    filter.receiveMode &&
    receiveModeOfSubscription(sub) !== filter.receiveMode
  ) {
    return false;
  }
  if (filter.status === 'alerts') return hasSubscriptionAlert(sub);
  if (filter.status && effectiveSubscriptionStatus(sub) !== filter.status) {
    return false;
  }
  return matchesSubscriptionKeyword(sub, filter.keyword);
}

/** 按条件筛选订阅；返回新数组，保持输入顺序和原记录引用。 */
export function filterSubscriptions<T extends FilterableSubscription>(
  subscriptions: readonly T[],
  filter?: SubscriptionFilter | null,
): T[] {
  return subscriptions.filter((sub) => matchesSubscriptionFilter(sub, filter));
}
