import { invoke } from '@tauri-apps/api';
import dayjs from 'dayjs';
import MediaType from '../enums/MediaType';
import { useSettingsStore } from '../stores/settings';
import { useSubscriptionStore } from '../stores/subscription';
import { useFigmemoStore } from '../stores/figmemo';
import { getRecentFeedItems } from './feed';
import type { FeedItem } from './feed';
import { diagnosticText } from './agent-snapshot';

export type Period = 'today' | 'yesterday' | 'last7' | 'last30';
export type Metric = 'views' | 'likes' | 'bookmarks';

function range(period?: Period) {
  const now = dayjs();
  const endDate = period === 'yesterday' ? now.subtract(1, 'day') : now;
  const days = period === 'last7' ? 7 : period === 'last30' ? 30 : 1;
  const start = endDate.startOf('day').subtract(days - 1, 'day');
  const end =
    period === 'yesterday' ? now.startOf('day') : now.add(1, 'millisecond');
  return {
    start: start.valueOf(),
    end: end.valueOf(),
    localDates: Array.from({ length: days }, (_, i) =>
      start.add(i, 'day').format('YYYY-MM-DD'),
    ),
  };
}

const valid = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
async function timeline(period?: Period) {
  const days = Math.min(
    30,
    Math.max(1, useSettingsStore.getState().timeline?.rangeDays ?? 7),
  );
  const window = period && range(period);
  const now = Date.now();
  const cutoff = now - days * 86400000;
  const posts = (await getRecentFeedItems(days)).filter((post) => {
    const time = Date.parse(post.time);
    return (
      time <= now && (!window || (time >= window.start && time < window.end))
    );
  });
  return {
    posts,
    scope: {
      localDates: window?.localDates ?? null,
      retentionDays: days,
      partialPeriod: !!window && window.start < cutoff,
      basis: '按发布时间，仅含订阅时间流缓存的原帖，非实时全站数据',
    },
  };
}

export async function activityStats(period: Period = 'today') {
  const { start, end, localDates } = range(period);
  const completed = await invoke('hist_activity_totals', { start, end }).catch(
    () => null,
  );
  const subscriptions = useSubscriptionStore.getState().subscriptions;
  const fig = useFigmemoStore.getState().dailyStats;
  let mediaCount = 0;
  for (const date of localDates) {
    mediaCount += fig?.[date]?.count ?? 0;
    for (const sub of subscriptions)
      mediaCount += sub.dailyStats?.[date]?.count ?? 0;
  }
  const feed = await timeline(period).catch(() => null);
  let images = 0,
    unknown = 0;
  for (const post of feed?.posts ?? []) {
    if (valid(post.imageCount)) images += post.imageCount;
    else if (post.source === 'pixiv' || !Array.isArray(post.medias)) unknown++;
    else
      images += post.medias.filter(
        (m) =>
          m?.type === MediaType.Photo &&
          (post.source !== 'pawchive' ||
            /\.(?:jpe?g|png|webp|avif|bmp|heic|heif|jfif|jxl|tiff?)(?:[?#]|$)/i.test(
              m.url,
            )),
      ).length;
  }
  return {
    localDates,
    completed,
    basis:
      '按本地下载完成时间，每个来源按文件路径去重。subscription.images 为订阅已下载静态图片，manual 为手动记录。旧版 Pixiv 订阅可能归在手动。null 表示读取失败。',
    published: feed
      ? {
          ...feed.scope,
          posts: feed.posts.length,
          knownImages: images,
          unknownImageCountPosts: unknown,
        }
      : null,
    statisticsPage: {
      mediaCount,
      basis: '统计页的订阅和 fig-memo 媒体数，含排队任务及非图片',
    },
  };
}

function describe(post: FeedItem) {
  const id = String(post.id);
  const url = /^\d{1,24}$/.test(id)
    ? post.source === 'twitter'
      ? 'https://x.com/i/status/' + id
      : post.source === 'pixiv'
        ? 'https://www.pixiv.net/artworks/' + id
        : undefined
    : undefined;
  return {
    id: id.slice(0, 64),
    platform: post.source,
    author: diagnosticText(post.username)?.slice(0, 80),
    name: diagnosticText(post.displayName)?.slice(0, 80),
    url,
    publishedAt: post.time,
    measuredAt: post.measuredAt,
    views: post.views,
    likes: post.likes,
    bookmarks: post.bookmarks,
  };
}

export async function rankTimeline(args: {
  period?: Period;
  metric?: Metric;
  query?: string;
  platform?: string;
  limit?: number;
}) {
  const { posts, scope } = await timeline(args.period);
  const query = args.query?.trim().replace(/^@/, '').toLowerCase();
  const filtered = posts.filter(
    (p) =>
      (!args.platform || p.source === args.platform) &&
      (!query ||
        [p.username, p.displayName, p.userId].some((v) =>
          v?.toLowerCase().includes(query),
        )),
  );
  const metrics: Metric[] = args.metric ? [args.metric] : ['views', 'likes'];
  return {
    ...scope,
    matchedPosts: filtered.length,
    rankings: metrics.map((metric) => {
      const measured = filtered
        .filter((p) => valid(p[metric]))
        .sort(
          (a, b) =>
            b[metric]! - a[metric]! || Date.parse(b.time) - Date.parse(a.time),
        );
      return {
        metric,
        measured: measured.length,
        missing: filtered.length - measured.length,
        tiedForFirst: measured.filter(
          (p) => p[metric] === measured[0]?.[metric],
        ).length,
        top: measured.slice(0, args.limit ?? 1).map(describe),
      };
    }),
    note: '每项单独排名，仅代表最近刷新时有数据的帖子。缺失不是零，收藏不是点赞。旧版缺失的指标在下次订阅刷新重遇帖子时补入。',
  };
}
