import dayjs, { Dayjs } from 'dayjs';
import * as R from 'ramda';
import { Response } from '../interfaces/Response';
import { TwitterAccountInfo } from '../interfaces/TwitterAccountInfo';
import {
  TwitterMedia,
  TwitterMediaBase,
  TwitterMediaGif,
  TwitterMediaPhoto,
  TwitterMediaVideo,
} from '../interfaces/TwitterMedia';
import { TwitterPost } from '../interfaces/TwitterPost';
import { TwitterUser } from '../interfaces/TwitterUser';
import { request } from '../ipc/network';
import { useAppStateStore } from '../stores/app-state';
import { parseCookie } from '../utils/cookie';
import MediaType from '../enums/MediaType';

const HOST = 'x.com';

function getCommonHeaders(withCredentials = true): Record<string, string> {
  const cookies = useAppStateStore.getState().cookieString;
  return {
    'User-Agent': navigator.userAgent,
    Referer: `https://${HOST}`,
    ...(withCredentials
      ? {
          Authorization:
            'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
          Cookie: cookies,
          'X-Csrf-Token': parseCookie(cookies)['ct0'],
        }
      : {}),
  };
}

function ensureResponse(response: Response) {
  if (response.status === 429) {
    // X 限流：把恢复时间（x-rate-limit-reset，epoch 秒）带给调用方，便于等待后重试
    const resetHeader = response.headers?.['x-rate-limit-reset']?.[0];
    const resetMs = resetHeader
      ? Number(resetHeader) * 1000
      : Date.now() + 15 * 60 * 1000;
    log.warn('X rate limited, reset at', new Date(resetMs).toISOString());
    const err = new Error('RATE_LIMIT') as Error & {
      rateLimitReset?: number;
    };
    err.rateLimitReset = resetMs;
    throw err;
  }
  if (response.status >= 400) {
    log.error(response);
    throw new Error(`Response error: status=${response.status}`);
  }
}

export async function getAccountInfo(
  cookieStringOverride?: string,
): Promise<TwitterAccountInfo> {
  const res = await request({
    method: 'GET',
    url: `https://${HOST}`,
    responseType: 'text',
    // 单次校验只重试一次，失败由调用方按退避节奏重试（避免启动阶段卡很久）
    maxRetry: 2,
    headers: R.mergeRight(getCommonHeaders(false), {
      Cookie: cookieStringOverride,
    }),
  });
  ensureResponse(res);
  const html = (res.body as string) || '';
  const nameMatch = html.match(/"screen_name"\s*:\s*"([A-Za-z0-9_]+)"/);
  if (nameMatch === null) {
    // 常见原因：Cookie 已失效（X 返回登录/访客页），或请求没有经过可用代理（返回了重定向/拦截页）
    throw new Error(
      '未从 X 页面获取到账号信息：Cookie 可能已失效，或请求未经过可用代理（请检查代理 / 系统代理设置）',
    );
  }
  const avatarMatch = html.match(/"profile_image_url_https"\s*:\s*("(?:[^"\\]|\\.)*")/);
  let avatar = '';
  if (avatarMatch) {
    // X 页面中的 URL 是 JSON 字符串，可能带转义斜杠。
    try { avatar = JSON.parse(avatarMatch[1]); } catch { /* 再查个人资料 */ }
  }
  return { screenName: nameMatch[1], avatar };
}

/** 首页未附头像或旧图片失效时，只查询一次本人资料。 */
export async function getAccountAvatar(screenName: string): Promise<string> {
  const resp = await requestUser(screenName, 1);
  if (resp.status !== 200) return '';
  const user = resp.body?.data?.user?.result;
  const name = user?.core?.screen_name ?? user?.legacy?.screen_name;
  if (typeof name !== 'string' || name.toLowerCase() !== screenName.toLowerCase()) return '';
  return user?.avatar?.image_url || user?.legacy?.profile_image_url_https || '';
}

async function requestUser(screenName: string, maxRetry?: number) {
  return request({
    method: 'GET',
    responseType: 'json',
    url: `https://${HOST}/i/api/graphql/NimuplG1OB7Fd2btCLdBOw/UserByScreenName`,
    query: {
      features: JSON.stringify({
        hidden_profile_likes_enabled: true,
        hidden_profile_subscriptions_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        subscriptions_verification_info_is_identity_verified_enabled: true,
        subscriptions_verification_info_verified_since_enabled: true,
        highlights_tweets_tab_ui_enabled: true,
        responsive_web_twitter_article_notes_tab_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled:
          false,
        responsive_web_graphql_timeline_navigation_enabled: true,
      }),
      fieldToggles: JSON.stringify({ withAuxiliaryUserLabels: false }),
      variables: JSON.stringify({
        screen_name: screenName,
        withSafetyModeUserFields: true,
      }),
    },
    headers: getCommonHeaders(),
    maxRetry,
  });
}

export async function getUser(screenName: string): Promise<TwitterUser> {
  const resp = await requestUser(screenName);
  ensureResponse(resp);

  const data = R.path(['data', 'user', 'result', 'legacy'])(resp.body) as any;

  if (!data) {
    throw new Error('找不到该用户');
  }

  return {
    avatar: data?.profile_image_url_https,
    name: data?.name,
    screenName: data?.screen_name,
    id: R.path<string>(['data', 'user', 'result', 'rest_id'])(
      resp.body,
    ) as string,
    mediaCount: data?.media_count,
    registerTime: dayjs(data.created_at),
  };
}

export interface TwitterAccountProbe {
  state: 'present' | 'absent' | 'unknown';
  detail: string;
  username: string;
}

function unavailableReason(result: any): string | undefined {
  const reason = result?.reason;
  return result?.__typename === 'UserUnavailable' &&
    typeof reason === 'string' &&
    /^(suspended|deactivated|not[ _]?found|usernotfound)$/i.test(reason)
    ? reason
    : undefined;
}

/** Only explicit X account results are evidence. Transport and auth failures are unknown. */
export async function probeTwitterAccount(
  username: string,
  expectedId: string,
): Promise<TwitterAccountProbe> {
  const unknown = (detail: string): TwitterAccountProbe => ({
    state: 'unknown', detail, username,
  });
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) return unknown('历史用户名无效');
  if (!parseCookie(useAppStateStore.getState().cookieString).ct0)
    return unknown('X 登录未配置');
  try {
    const { status, body } = await requestUser(username, 1);
    if (status === 429) return unknown('X 限流');
    if (status === 401 || status === 403) return unknown('X 登录或访问权限异常');
    if (status !== 200) return unknown(`X 返回 HTTP ${status}`);
    const result = body?.data?.user?.result;
    if (Array.isArray(body?.errors) && body.errors.length)
      return unknown('X 返回 GraphQL 错误');
    const foundId = result?.rest_id;
    if (foundId && expectedId && foundId !== expectedId)
      return unknown('该用户名现属不同账号');
    const name = result?.core?.screen_name ?? result?.legacy?.screen_name;
    if (result?.__typename === 'User' && foundId &&
        typeof name === 'string' && name.toLowerCase() === username.toLowerCase()) {
      return { state: 'present', detail: 'X 返回对应用户及账号 ID', username };
    }
    const reason = unavailableReason(result);
    if (reason && (foundId === expectedId || /^suspended$/i.test(reason))) {
      return { state: 'absent', detail: `X 标记账号不可用（${reason}）`, username };
    }
    if (reason && /^\d+$/.test(expectedId)) {
      // A missing screen name may have been changed. Query that recorded ID
      // through the existing X account timeline entry point before deciding.
      const byId = await requestUserTweets(expectedId, undefined, 1, 1);
      if (byId.status !== 200 || byId.body?.errors?.length)
        return unknown(`X 未能核验历史账号 ID（HTTP ${byId.status}）`);
      const identity = byId.body?.data?.user?.result;
      const newName = identity?.core?.screen_name ?? identity?.legacy?.screen_name;
      if (identity?.__typename === 'User' && identity.rest_id === expectedId && typeof newName === 'string')
        return { state: 'present', detail: 'X 按历史账号 ID 返回仍存在的账号', username: newName };
      const idReason = unavailableReason(identity);
      if (idReason)
        return { state: 'absent', detail: `X 按历史账号 ID 标记不可用（${idReason}）`, username };
    }
    return unknown('X 未返回可核验的账号状态');
  } catch {
    return unknown('代理、网络或响应格式异常');
  }
}

const mapTwitterPosts = (posts: any[]) => {
  const mapTwitterMedias = (medias: any[]) => {
    const toTwitterMediaBase: (v: any) => TwitterMediaBase = (v: any) => {
      return {
        id: v?.id_str,
        url: v?.media_url_https,
        width: v?.original_info?.width,
        height: v?.original_info?.height,
      };
    };

    const toPhoto: (v: any) => TwitterMediaPhoto = (v: any) => ({
      ...toTwitterMediaBase(v),
      type: MediaType.Photo,
    });

    const toVideo: (v: any) => TwitterMediaVideo = (v: any) => ({
      ...toTwitterMediaBase(v),
      type: MediaType.Video,
      videoInfo: {
        duration: v?.video_info?.duration_millis,
        variants: v?.video_info?.variants?.map?.((item: any) => ({
          bitrate: item?.bitrate,
          contentType: item?.contentType,
          url: item?.url,
        })),
        aspectRatio: v?.aspect_ratio,
      },
    });

    const toGif: (v: any) => TwitterMediaGif = (v: any) => ({
      ...toTwitterMediaBase(v),
      type: MediaType.Gif,
      videoInfo: {
        url: v?.video_info?.variants?.[0]?.url,
        aspectRatio: v?.video_info?.aspect_ratio,
      },
    });

    return R.pipe<any[], (TwitterMedia | null)[], TwitterMedia[]>(
      R.map<any, TwitterMedia | null>(
        R.cond<any, TwitterMedia | null>([
          [R.propEq('photo', 'type'), toPhoto],
          [R.propEq('video', 'type'), toVideo],
          [R.propEq('animated_gif', 'type'), toGif],
          [R.T, R.always(null)],
        ]),
      ),
      R.filter<TwitterMedia | null, TwitterMedia>(R.isNotNil),
    )(medias);
  };
  return R.map<any, TwitterPost>((item) => {
    return {
      id: item?.rest_id,
      views: R.isNotNil(item?.views?.count)
        ? Number(item.views.count)
        : undefined,
      createdAt: item.legacy?.created_at
        ? dayjs(item.legacy?.created_at)
        : undefined,
      bookmarkCount: item?.legacy?.bookmark_count,
      bookmarked: item?.legacy?.bookmarked,
      favoriteCount: item?.legacy?.favorite_count,
      favorited: item?.legacy?.favorited,
      fullText: item?.legacy?.full_text,
      lang: item?.legacy?.lang,
      possiblySensitive: item?.legacy?.possibly_sensitive,
      replyCount: item?.legacy?.reply_count,
      retweeted: item?.legacy?.retweeted,
      retweetCount: item?.legacy?.retweet_count,
      // 视频的 video_info 常在 extended_entities 里；优先用它，回退 entities
      medias:
        item?.legacy?.extended_entities?.media || item?.legacy?.entities?.media
          ? mapTwitterMedias(
              item.legacy.extended_entities?.media ||
                item.legacy.entities.media,
            )
          : undefined,
      tags: R.pipe<any, any[], string[]>(
        R.path<any>(['legacy', 'entities', 'hashtags']),
        R.ifElse(R.isNotNil, R.map(R.prop('text')), R.always([])),
      )(item),
      user: {
        id: item?.core?.user_results?.result?.rest_id,
        avatar:
          item?.core?.user_results?.result?.legacy?.profile_image_url_https,
        mediaCount: item?.core?.user_results?.result?.legacy?.media_count,
        name: item?.core?.user_results?.result?.legacy?.name,
        screenName: item?.core?.user_results?.result?.legacy?.screen_name,
        registerTime: item?.core?.user_results?.result?.legacy?.created_at,
      },
    };
  })(posts);
};

const pathToInstructions = R.path<any>([
  'data',
  'user',
  'result',
  'timeline_v2',
  'timeline',
  'instructions',
]);

export async function getUserMedias(
  userId: string,
  cursor?: string,
  count = 20,
): Promise<{
  twitterPosts: TwitterPost[];
  cursor: string | null;
}> {
  const resp = await request({
    method: 'GET',
    url: `https://${HOST}/i/api/graphql/cEjpJXA15Ok78yO4TUQPeQ/UserMedia`,
    responseType: 'json',
    query: {
      features: JSON.stringify({
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_timeline_navigation_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled:
          false,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        tweetypie_unmention_optimization_enabled: true,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        tweet_awards_web_tipping_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled:
          true,
        rweb_video_timestamps_enabled: true,
        longform_notetweets_rich_text_read_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_media_download_video_enabled: false,
        responsive_web_enhance_cards_enabled: false,
      }),
      variables: JSON.stringify({
        userId,
        count,
        cursor,
        includePromotedContent: false,
        withClientEventToken: false,
        withBirdwatchNotes: false,
        withVoice: true,
        withV2Timeline: true,
      }),
    },
    headers: getCommonHeaders(),
  });
  ensureResponse(resp);

  const extractTwitterPosts = (
    pathToInstructions: (data: any) => any,
    data: any,
  ): TwitterPost[] | undefined => {
    const pathToTwitterPostItems = (instructions: any): any => {
      const pathToModuleItemsFirst = R.pipe(
        R.find(R.pathEq('TimelineAddEntries', ['type'])),
        R.defaultTo({}),
        R.prop('entries'),
        R.defaultTo([]),
        R.find(R.pathEq('TimelineTimelineModule', ['content', 'entryType'])),
        R.defaultTo({}),
        R.path<any>(['content', 'items']),
      );

      const pathToModuleItemsMore = R.pipe(
        R.find(R.pathEq('TimelineAddToModule', ['type'])),
        R.defaultTo({}),
        R.prop('moduleItems'),
      );

      return R.pipe(
        R.either(pathToModuleItemsFirst, pathToModuleItemsMore),
        R.defaultTo([]),
        R.map(
          R.pipe(
            R.path(['item', 'itemContent', 'tweet_results', 'result']),
            R.ifElse<any, any, any>(
              R.propEq('TweetWithVisibilityResults', '__typename'),
              R.prop('tweet'),
              R.identity,
            ),
          ),
        ),
      )(instructions);
    };
    return R.pipe(
      pathToInstructions,
      R.ifElse(
        R.isNil,
        R.always([]),
        R.pipe(pathToTwitterPostItems, R.filter(R.isNotNil), mapTwitterPosts),
      ),
    )(data);
  };

  const extractNextCursor = (
    pathToInstructions: (data: any) => any,
    data: any,
  ): string | null => {
    return R.pipe<any, any, any, any, any, string | undefined, string | null>(
      pathToInstructions,
      R.find(R.pathEq('TimelineAddEntries', ['type'])),
      R.prop('entries'),
      R.find(R.pathEq('Bottom', ['content', 'cursorType'])),
      R.path(['content', 'value']),
      R.defaultTo(null),
    )(data);
  };

  const twitterPosts = extractTwitterPosts(pathToInstructions, resp.body);

  if (!twitterPosts || twitterPosts.length === 0) {
    return {
      cursor: null,
      twitterPosts: [],
    };
  }

  log.info('twitterPosts', twitterPosts);

  const nextCursor = extractNextCursor(pathToInstructions, resp.body);

  return {
    twitterPosts,
    cursor: nextCursor,
  };
}

function requestUserTweets(
  userId: string,
  cursor: string | undefined,
  count: number,
  maxRetry?: number,
) {
  return request({
    method: 'GET',
    url: `https://${HOST}/i/api/graphql/9zyyd1hebl7oNWIPdA8HRw/UserTweets`,
    responseType: 'json',
    query: {
      features: JSON.stringify({
        rweb_tipjar_consumption_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_timeline_navigation_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled:
          false,
        communities_web_enable_tweet_community_results_fetch: true,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        articles_preview_enabled: false,
        tweetypie_unmention_optimization_enabled: true,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        tweet_awards_web_tipping_enabled: false,
        creator_subscriptions_quote_tweet_preview_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled:
          true,
        tweet_with_visibility_results_prefer_gql_media_interstitial_enabled:
          false,
        rweb_video_timestamps_enabled: true,
        longform_notetweets_rich_text_read_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_enhance_cards_enabled: false,
      }),
      variables: JSON.stringify({
        userId,
        count,
        cursor,
        includePromotedContent: true,
        withQuickPromoteEligibilityTweetFields: true,
        withVoice: true,
        withV2Timeline: true,
      }),
    },
    headers: getCommonHeaders(),
    maxRetry,
  });
}

export async function getUserTweets(
  userId: string,
  cursor?: string,
  count = 20,
): Promise<{
  twitterPosts: TwitterPost[];
  cursor: string | null;
}> {
  const resp = await requestUserTweets(userId, cursor, count);
  ensureResponse(resp);

  const extractTwitterPosts = (
    pathToInstructions: (data: any) => any,
    data: any,
  ): TwitterPost[] | undefined => {
    const pathToTwitterPostItems = (instructions: any): any => {
      // @ts-ignore
      return R.pipe(
        R.find(R.pathEq('TimelineAddEntries', ['type'])),
        R.defaultTo({}),
        R.prop('entries'),
        R.defaultTo([]),
        R.map(
          R.cond([
            [
              R.pathSatisfies(R.startsWith('tweet'), ['entryId']),
              R.path(['content', 'itemContent', 'tweet_results', 'result']),
            ],
            [
              R.pathSatisfies(R.startsWith('profile-conversation'), [
                'entryId',
              ]),
              R.pipe(
                R.path<any>(['content', 'items']),
                R.map(
                  R.path(['item', 'itemContent', 'tweet_results', 'result']),
                ),
              ),
            ],
            [R.T, R.always(undefined)],
          ]),
        ),
        R.flatten,
        R.filter(
          R.allPass<any>([
            R.isNotNil,
            // 过滤掉转推
            R.complement(R.hasPath(['legacy', 'retweeted_status_result'])),
            // 过滤掉无媒体
            R.hasPath(['legacy', 'entities', 'media']),
            R.pathSatisfies(R.pipe(R.length, R.lte(0)), [
              'legacy',
              'entities',
              'media',
            ]),
          ]),
        ),
      )(instructions);
    };
    return R.pipe(
      pathToInstructions,
      pathToTwitterPostItems,
      mapTwitterPosts,
    )(data);
  };

  const extractNextCursor = (
    pathToInstructions: (data: any) => any,
    data: any,
  ): string | null => {
    return R.pipe<any, any, any, any, any, string | undefined, string | null>(
      pathToInstructions,
      R.find(R.pathEq('TimelineAddEntries', ['type'])),
      R.prop('entries'),
      R.find(R.pathEq('Bottom', ['content', 'cursorType'])),
      R.path(['content', 'value']),
      R.defaultTo(null),
    )(data);
  };

  const twitterPosts = extractTwitterPosts(pathToInstructions, resp.body);

  const nextCursor = extractNextCursor(pathToInstructions, resp.body);
  if (!twitterPosts || twitterPosts.length === 0) {
    return {
      cursor: nextCursor,
      twitterPosts: [],
    };
  }

  log.info('twitterPosts', twitterPosts);

  return {
    twitterPosts,
    cursor: nextCursor,
  };
}

/** 一条「被转贴的原创推文」：原创内容 + 转贴时间 */
export interface TwitterRetweet {
  original: TwitterPost;
  retweetedAt?: Dayjs;
}

/**
 * 该用户时间线里的**转贴媒体**（UserTweets 接口，但保留转贴、只取带媒体的）。
 * 与 getUserTweets 的区别：不过滤 `retweeted_status_result`，从被转贴的原创推文里取媒体。
 * 仅用于「转贴进时间流」，不做下载。
 */
export async function getUserRetweets(
  userId: string,
  cursor?: string,
  count = 20,
): Promise<{ retweets: TwitterRetweet[]; cursor: string | null }> {
  const resp = await request({
    method: 'GET',
    url: `https://${HOST}/i/api/graphql/9zyyd1hebl7oNWIPdA8HRw/UserTweets`,
    responseType: 'json',
    query: {
      features: JSON.stringify({
        rweb_tipjar_consumption_enabled: true,
        responsive_web_graphql_exclude_directive_enabled: true,
        verified_phone_label_enabled: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_timeline_navigation_enabled: true,
        responsive_web_graphql_skip_user_profile_image_extensions_enabled:
          false,
        communities_web_enable_tweet_community_results_fetch: true,
        c9s_tweet_anatomy_moderator_badge_enabled: true,
        articles_preview_enabled: false,
        tweetypie_unmention_optimization_enabled: true,
        responsive_web_edit_tweet_api_enabled: true,
        graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
        view_counts_everywhere_api_enabled: true,
        longform_notetweets_consumption_enabled: true,
        responsive_web_twitter_article_tweet_consumption_enabled: true,
        tweet_awards_web_tipping_enabled: false,
        creator_subscriptions_quote_tweet_preview_enabled: false,
        freedom_of_speech_not_reach_fetch_enabled: true,
        standardized_nudges_misinfo: true,
        tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled:
          true,
        tweet_with_visibility_results_prefer_gql_media_interstitial_enabled:
          false,
        rweb_video_timestamps_enabled: true,
        longform_notetweets_rich_text_read_enabled: true,
        longform_notetweets_inline_media_enabled: true,
        responsive_web_enhance_cards_enabled: false,
      }),
      variables: JSON.stringify({
        userId,
        count,
        cursor,
        includePromotedContent: true,
        withQuickPromoteEligibilityTweetFields: true,
        withVoice: true,
        withV2Timeline: true,
      }),
    },
    headers: getCommonHeaders(),
  });
  ensureResponse(resp);

  const unwrap = (r: any): any =>
    r?.__typename === 'TweetWithVisibilityResults' ? r.tweet : r;

  const pathToTwitterPostItems = (instructions: any): any[] => {
    return R.pipe(
      R.find(R.pathEq('TimelineAddEntries', ['type'])),
      R.defaultTo({}),
      R.prop('entries'),
      R.defaultTo([]),
      R.map(
        R.cond([
          [
            R.pathSatisfies(R.startsWith('tweet'), ['entryId']),
            R.path(['content', 'itemContent', 'tweet_results', 'result']),
          ],
          [
            R.pathSatisfies(R.startsWith('profile-conversation'), ['entryId']),
            R.pipe(
              R.path<any>(['content', 'items']),
              R.map(R.path(['item', 'itemContent', 'tweet_results', 'result'])),
            ),
          ],
          [R.T, R.always(undefined)],
        ]),
      ),
      R.flatten,
      R.filter(R.isNotNil),
    )(instructions);
  };

  const entries = pathToTwitterPostItems(
    R.path([
      'data',
      'user',
      'result',
      'timeline_v2',
      'timeline',
      'instructions',
    ])(resp.body),
  );

  const retweets: TwitterRetweet[] = [];
  for (const raw of entries) {
    const outer = unwrap(raw);
    const inner = unwrap(outer?.legacy?.retweeted_status_result?.result);
    if (!inner) continue;
    const innerLegacy = inner?.legacy;
    const medias = (innerLegacy?.extended_entities?.media ||
      innerLegacy?.entities?.media) as any[] | undefined;
    if (!medias || medias.length === 0) continue;
    const original = mapTwitterPosts([inner])[0];
    if (!original?.id) continue;
    retweets.push({
      original,
      retweetedAt: outer?.legacy?.created_at
        ? dayjs(outer.legacy.created_at)
        : undefined,
    });
  }

  const nextCursor = R.pipe<
    any,
    any,
    any,
    any,
    any,
    string | undefined,
    string | null
  >(
    R.path([
      'data',
      'user',
      'result',
      'timeline_v2',
      'timeline',
      'instructions',
    ]),
    R.find(R.pathEq('TimelineAddEntries', ['type'])),
    R.prop('entries'),
    R.find(R.pathEq('Bottom', ['content', 'cursorType'])),
    R.path(['content', 'value']),
    R.defaultTo(null),
  )(resp.body);

  log.info('twitterRetweets', retweets);

  return { retweets, cursor: nextCursor };
}
