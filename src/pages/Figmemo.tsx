import { getErrorMessage } from '../utils/error';
import {
  ArrowLeftOutlined,
  CheckOutlined,
  DownloadOutlined,
  ExportOutlined,
  EyeOutlined,
  HeartFilled,
  HeartOutlined,
  LeftOutlined,
  LinkOutlined,
  LoadingOutlined,
  PlusOutlined,
  ReloadOutlined,
  RightOutlined,
  SettingOutlined,
  TagOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import {
  App,
  Button,
  Dropdown,
  Empty,
  Image,
  Input,
  MenuProps,
  Modal,
  Pagination,
  Progress,
  Segmented,
  Select,
  Spin,
  Tag,
} from 'antd';
import dayjs from 'dayjs';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { invoke } from '@tauri-apps/api';
import {
  visionCatChipActiveStyle,
  visionCatChipStyle,
} from '../utils/tag-color';
import { CategorySidebar } from '../components/figmemo/CategorySidebar';
import { autoMatchHpoi } from '../services/hpoi-automatch';
import { PageHeader } from '../components/PageHeader';
import { PlatformMedia } from '../platforms';
import {
  FigmemoListItem,
  fetchPostDetail,
  fetchPostImages,
  loadCachedSitePosts,
  refreshSitePosts,
  saveFigmemoMedia,
  saveFigmemoPost,
  setArticleTags,
  setHpoiMatch,
  onFigmemoHpoiChanged,
  readFigmemoHpoiState,
  upsertMetaImageCount,
} from '../services/figmemo';
import { useFigmemoFavoritesStore } from '../stores/figmemo-favorites';
import { useFigmemoTagsStore } from '../stores/figmemo-tags';
import {
  effectiveItems,
  readVisualTags,
  setVisualOverride,
  VisualRecord,
} from '../services/figmemo-visual';
import { useVisionStore } from '../stores/vision';
import { useRouteStore } from '../stores/route';
import { useSiteCacheStore } from '../stores/site-cache';
import { ROUTES } from '../constants/routes';
import {
  DEFAULT_LIBRARY_FILTER,
  LibraryFilter,
  NON_COUNTING_TAG_ROOTS,
  TagCounts,
  buildTagIndex,
  computeTagCounts,
  folderManualTagIds,
  matchesFilter,
  normalizeRel,
  scanDirectory,
  tagCoveredSet,
} from '../utils/library';
import { openUrl } from '../utils/shell';
import { ensureMediaProxy, mediaProxyUrl } from '../utils/media-proxy';
import { onTaskCompleted } from '../stores/download';
import { handleImageMenuKey, imageMenuItems } from '../utils/image-menu';
import { useTextSelectionMenu } from '../hooks/useTextSelectionMenu';
import { LocalThumb } from '../components/library/LocalThumb';
import hpoiIcon from '../assets/platform-icons/hpoi.png';
import { HpoiMatchPanel } from '../components/figmemo/HpoiMatchPanel';
import { HpoiAgentReview } from '../components/figmemo/HpoiAgentReview';
import { useAgentSnapshotContext } from '../hooks/useAgentSnapshotContext';
import { registerAgentFigmemoTarget } from '../services/agent-figmemo';
import type { FigmemoHpoiState } from '../services/figmemo';
import { MakerOption, MakerPicker } from '../components/figmemo/MakerPicker';
import { HpoiMatch, HPOI_MATCH_CATEGORY_IDS, parseFigmemoFields } from '../services/hpoi';

interface PostDetail {
  title: string;
  contentHtml: string;
  link: string;
}

/** 文章级标签分组（可后续扩充；可选值之外还能自定义） */
const TAG_GROUPS: { key: string; options: string[] }[] = [
  { key: '姿势', options: ['站姿', '蹲姿', '坐姿'] },
  { key: '发型', options: ['长发', '短发', '特殊发型'] },
  { key: '体型', options: ['幼女', '成女', '熟女'] },
];

// 提前启动本地流式代理：fig-memo 站点直连很慢，远程图统一经应用代理取
ensureMediaProxy();

const FIGMEMO_IMG_REFERER = 'https://fig-memo-r18.site/';
const FIGMEMO_IMG_HEADERS = { Referer: FIGMEMO_IMG_REFERER };

/** 远程图走本地流式代理（缩略图、大图预览同等处理） */
function remoteFigImage(url?: string): string | undefined {
  if (!url || !/^https?:/i.test(url)) return url;
  return mediaProxyUrl(url, FIGMEMO_IMG_REFERER);
}

// 会话级内存缓存：切走再切回 fig-memo 时直接用内存列表，避免重复「读缓存→构建→同步标签→渲染」
const ITEMS_TTL = 3 * 60 * 1000;
const REFRESH_INTERVAL = 5 * 60 * 1000;
let itemsCache: FigmemoListItem[] | null = null;
let itemsCacheAt = 0;
/** 该缓存对应的「站点缓存版本」；时间流刷新站点后版本 +1，使这里失效 */
let itemsCacheVersion = -1;
let lastRefreshAt = 0;

/** 列表分页每页条数 */
const PAGE_SIZE = 60;

type FigmemoSort = 'date-desc' | 'date-asc' | 'rating-desc' | 'rating-asc';

/** 会话级列表 UI 状态：切页 / 切标签页回来时保持原样（筛选、页码、滚动位置） */
interface FigmemoListUi {
  filter: LibraryFilter;
  /** 顶部下拉：分类/厂商/年份 标签 id（null=全部） */
  catId: string | null;
  makerId: string | null;
  yearId: string | null;
  /** 标签面板是否展开（默认折叠） */
  sidebarOpen: boolean;
  keyword: string;
  sort: FigmemoSort;
  page: number;
  scrollTop: number;
}
const listUiCache: FigmemoListUi = {
  filter: DEFAULT_LIBRARY_FILTER,
  catId: null,
  makerId: null,
  yearId: null,
  sidebarOpen: false,
  keyword: '',
  sort: 'date-desc',
  page: 1,
  scrollTop: 0,
};

/** 会话级「正在看的文章」缓存：切标签页回来直接恢复（不重拉详情） */
interface OpenArticleCache {
  item: FigmemoListItem;
  detail: PostDetail | null;
  images: PlatformMedia[];
  localImages: { path: string; name: string }[];
  navList: FigmemoListItem[];
}
let openArticleCache: OpenArticleCache | null = null;

/** fig-memo：标签树筛选 + 本地文章列表 + 网页式详情 */
export const FigmemoPage: React.FC = () => {
  const { message } = App.useApp();
  const tags = useFigmemoTagsStore((s) => s.tags);
  const index = useMemo(() => buildTagIndex(tags), [tags]);
  const favoriteIds = useFigmemoFavoritesStore((s) => s.ids);
  const favSet = useMemo(() => new Set(favoriteIds), [favoriteIds]);
  // 导航历史栈长度（>0 = 当前文章由“跳转”进入，右下角显示圆形「返回列表」）
  const historyLen = useRouteStore((s) => s.history.length);

  // 可标注的分类（大类）及其候选小类：取自标签树中「非自动根」的根标签 + 其子标签；
  // 预设组（姿势/发型/体型）始终展示，历史自定义值（如 跪姿）自动纳入。
  const annotatableGroups = useMemo(() => {
    const nonCount = new Set(NON_COUNTING_TAG_ROOTS);
    const childrenByParent = new Map<string, string[]>();
    for (const t of tags) {
      const pid = t.parentId ?? null;
      if (!pid) continue;
      const arr = childrenByParent.get(pid);
      if (arr) arr.push(t.name);
      else childrenByParent.set(pid, [t.name]);
    }
    const rootsByName = new Map<string, string>();
    for (const t of tags) {
      if ((t.parentId ?? null) !== null) continue;
      if (nonCount.has(t.name)) continue;
      if (!rootsByName.has(t.name)) rootsByName.set(t.name, t.id);
    }
    for (const g of TAG_GROUPS) {
      if (!rootsByName.has(g.key)) rootsByName.set(g.key, '');
    }
    const names = [...rootsByName.keys()].sort((a, b) => {
      const ia = TAG_GROUPS.findIndex((g) => g.key === a);
      const ib = TAG_GROUPS.findIndex((g) => g.key === b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    return names.map((name) => {
      const rootId = rootsByName.get(name) || '';
      const preset = TAG_GROUPS.find((g) => g.key === name)?.options || [];
      const kids = rootId ? childrenByParent.get(rootId) || [] : [];
      return { name, options: Array.from(new Set([...preset, ...kids])) };
    });
  }, [tags]);

  const [filter, setFilter] = useState<LibraryFilter>(listUiCache.filter);
  const [catId, setCatId] = useState<string | null>(listUiCache.catId);
  const [makerId, setMakerId] = useState<string | null>(listUiCache.makerId);
  const [yearId, setYearId] = useState<string | null>(listUiCache.yearId);
  const [sidebarOpen, setSidebarOpen] = useState(listUiCache.sidebarOpen);
  const [items, setItems] = useState<FigmemoListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [keyword, setKeyword] = useState(listUiCache.keyword);
  const [sort, setSort] = useState<FigmemoSort>(listUiCache.sort);
  const [page, setPage] = useState(listUiCache.page);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const listUiMountedRef = useRef(false);

  // 持久化列表 UI 状态（切页/切标签页回来保持原样）
  useEffect(() => {
    listUiCache.filter = filter;
    listUiCache.catId = catId;
    listUiCache.makerId = makerId;
    listUiCache.yearId = yearId;
    listUiCache.sidebarOpen = sidebarOpen;
    listUiCache.keyword = keyword;
    listUiCache.sort = sort;
    listUiCache.page = page;
  }, [filter, catId, makerId, yearId, sidebarOpen, keyword, sort, page]);

  // 新文章加载后：后台自动匹配 Hpoi（仅白名单分类、未关联的文章）
  useEffect(() => {
    if (items.length === 0) return;
    let cancelled = false;
    autoMatchHpoi(items, (postId, hpoi) => {
      if (cancelled) return;
      setItems((prev) =>
        prev.map((it) => (it.postId === postId ? { ...it, hpoi } : it)),
      );
    })
      .then((n) => {
        if (!cancelled && n > 0) {
          message.success(`已后台自动匹配 ${n} 篇 Hpoi`);
        }
      })
      .catch(() => {
        // 忽略
      });
    return () => {
      cancelled = true;
    };
  }, [items.length]);

  // 筛选 / 搜索 / 排序变化 → 回到第 1 页（首次挂载不重置，保留缓存页码）
  useEffect(() => {
    if (!listUiMountedRef.current) {
      listUiMountedRef.current = true;
      return;
    }
    setPage(1);
    listUiCache.scrollTop = 0;
  }, [filter, keyword, sort]);

  // 列表变化时同步到会话缓存，供切回时秒开（仅在有内容时记录，避免把初始空列表当成缓存）
  useEffect(() => {
    if (items.length > 0) {
      itemsCache = items;
      itemsCacheAt = Date.now();
      itemsCacheVersion = useSiteCacheStore.getState().version;
    }
  }, [items]);

  const [selected, setSelected] = useState<FigmemoListItem | null>(null);
  // 进入详情时快照当时的筛选列表顺序，供「上一篇/下一篇」按用户筛选结果跳转
  const [navList, setNavList] = useState<FigmemoListItem[]>([]);
  const detailScrollRef = useRef<HTMLDivElement>(null);
  const [detail, setDetail] = useState<PostDetail | null>(null);
  const [images, setImages] = useState<PlatformMedia[]>([]);
  const [localImages, setLocalImages] = useState<
    { path: string; name: string }[]
  >([]);
  const [detailLoading, setDetailLoading] = useState(false);
  useAgentSnapshotContext('figmemo', 'article', {
    view: selected ? 'detail' : 'list',
    loading: detailLoading,
    selected: selected ? {
      id: selected.postId,
      title: selected.title,
      url: selected.link,
      hpoi: selected.hpoi ? { id: selected.hpoi.itemId, name: selected.hpoi.nameCN } : undefined,
    } : undefined,
  });
  const [saving, setSaving] = useState(false);
  const { openTextMenu, textMenu } = useTextSelectionMenu();

  const [panelOpen, setPanelOpen] = useState(false);
  const [newGroup, setNewGroup] = useState('');
  const [tagSaving, setTagSaving] = useState(false);

  const relOf = (item: FigmemoListItem) => `fig-memo/${item.folderName}`;

  const selectedRef = useRef<FigmemoListItem | null>(null);
  useLayoutEffect(() => {
    selectedRef.current = selected;
  }, [selected]);

  const matchRevision = useRef(0);
  const syncHpoiMatch = useCallback((postId: string, match: FigmemoHpoiState) => {
    const update = (item: FigmemoListItem) =>
      item.postId === postId ? { ...item, ...match } : item;
    if (selectedRef.current?.postId === postId) {
      selectedRef.current = update(selectedRef.current);
    }
    if (openArticleCache) {
      openArticleCache.item = update(openArticleCache.item);
      openArticleCache.navList = openArticleCache.navList.map(update);
    }
    setSelected((item) => item ? update(item) : item);
    setItems((prev) => prev.map(update));
    setNavList((prev) => prev.map(update));
  }, []);
  useLayoutEffect(() => onFigmemoHpoiChanged.listen(({ postId, match }) => {
    if (selectedRef.current?.postId === postId) matchRevision.current += 1;
    syncHpoiMatch(postId, match);
  }), [syncHpoiMatch]);

  const selectedPostId = selected?.postId;
  useEffect(() => {
    if (!selectedPostId) return;
    let disposed = false;
    const revision = matchRevision.current;
    void readFigmemoHpoiState(selectedPostId).then((match) => {
      if (!disposed && revision === matchRevision.current) syncHpoiMatch(selectedPostId, match);
    }).catch((error) => log.warn('读取 fig-memo 关联失败', error));
    return () => { disposed = true; };
  }, [selectedPostId, syncHpoiMatch]);

  /** 扫描文章目录里的有效图片（过滤 0 字节的损坏文件，避免裂图） */
  const scanLocalImages = useCallback(async (folderPath: string) => {
    try {
      const content = await scanDirectory(folderPath);
      const imgs = content.files.filter((f) => f.kind === 'image');
      const sized = await Promise.all(
        imgs.map(async (f) => ({
          ...f,
          size: await invoke<number>('file_size', { path: f.path }).catch(
            () => 0,
          ),
        })),
      );
      return sized
        .filter((f) => f.size > 0)
        .map((f) => ({ path: f.path, name: f.name }));
    } catch {
      return [];
    }
  }, []);

  /** 下载完成 / 已下载时把当前文章切换为本地图展示 */
  const syncLocalImages = useCallback(
    async (item: FigmemoListItem) => {
      const local = await scanLocalImages(item.folderPath);
      if (local.length > 0 && openArticleCache?.item.postId === item.postId) {
        openArticleCache.localImages = local;
      }
      if (selectedRef.current?.postId !== item.postId || local.length === 0) {
        return;
      }
      setLocalImages(local);
      const count = local.length;
      setSelected((s) =>
        s && s.postId === item.postId
          ? { ...s, exists: true, imageCount: count }
          : s,
      );
      setItems((prev) =>
        prev.map((it) =>
          it.postId === item.postId
            ? { ...it, exists: true, imageCount: count }
            : it,
        ),
      );
    },
    [scanLocalImages],
  );

  // 下载队列里的 fig-memo 任务完成后，立刻把详情切到本地图（图片下载很快，不必等重开）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unlisten = onTaskCompleted.listen((task) => {
      const cur = selectedRef.current;
      if (!cur || task.source !== 'figmemo' || task.post?.id !== cur.postId) {
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void syncLocalImages(cur);
      }, 600);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unlisten();
    };
  }, [syncLocalImages]);

  const load = useCallback(
    async (force = false) => {
      // 快速路径：最近构建过就直接用内存列表（切回不卡），仅按间隔后台静默刷新。
      // force=true（点「刷新」）时跳过，强制联网刷新。
      if (
        !force &&
        itemsCache &&
        itemsCache.length > 0 &&
        Date.now() - itemsCacheAt < ITEMS_TTL &&
        itemsCacheVersion === useSiteCacheStore.getState().version
      ) {
        setItems(itemsCache);
        setLoading(false);
        if (Date.now() - lastRefreshAt > REFRESH_INTERVAL) {
          refreshSitePosts()
            .then((next) => {
              lastRefreshAt = Date.now();
              setItems(next);
            })
            .catch(() => undefined);
        }
        return;
      }
      setLoading(true);
      let shown = false;
      // 列表显示与「订阅分类」解耦：始终展示站点全部文章；
      // 订阅（enabledCategories）只决定后台追新时要自动下载哪些分类的新文章。
      // 1) 本地缓存秒开
      try {
        const cached = await loadCachedSitePosts();
        if (cached) {
          setItems(cached);
          setLoading(false);
          shown = true;
        }
      } catch (err) {
        log.error(err);
      }
      // 2) 后台联网刷新
      try {
        setItems(await refreshSitePosts());
        lastRefreshAt = Date.now();
      } catch (err: unknown) {
        log.error(err);
        if (!shown) message.error(getErrorMessage(err) || '读取文章列表失败');
      } finally {
        setLoading(false);
      }
    },
    [message],
  );

  useEffect(() => {
    load();
  }, [load]);

  const openPost = async (item: FigmemoListItem, list?: FigmemoListItem[]) => {
    if (list) setNavList(list);
    openArticleCache = {
      item,
      detail: null,
      images: [],
      localImages: [],
      navList: list || openArticleCache?.navList || [],
    };
    setSelected(item);
    setDetail(null);
    setImages([]);
    setLocalImages([]);
    setDetailLoading(true);
    try {
      // 本地优先：目录里有图片就直接读本地（走缩略图缓存），不再拉站点媒体。
      // 不看 item.exists——下载完成到列表刷新之间 exists 可能还是旧的。
      const local = await scanLocalImages(item.folderPath);
      if (local.length > 0) {
        setLocalImages(local);
        const d = await fetchPostDetail(item.postId);
        setDetail(d);
        if (openArticleCache?.item.postId === item.postId) {
          openArticleCache.localImages = local;
          openArticleCache.detail = d;
        }
        // 已下载文章的图片数若与记录不符，顺手修正（自愈旧的 imageCount=0 记录）
        if (item.imageCount !== local.length) {
          const count = local.length;
          setItems((prev) =>
            prev.map((it) =>
              it.postId === item.postId ? { ...it, imageCount: count } : it,
            ),
          );
          upsertMetaImageCount(
            {
              postId: item.postId,
              title: item.title,
              date: item.date,
              link: item.link,
              categories: item.categories,
            },
            count,
          ).catch(() => undefined);
        }
      } else {
        const [d, imgs] = await Promise.all([
          fetchPostDetail(item.postId),
          fetchPostImages(item.postId).catch(() => [] as PlatformMedia[]),
        ]);
        setDetail(d);
        setImages(imgs);
        if (openArticleCache?.item.postId === item.postId) {
          openArticleCache.detail = d;
          openArticleCache.images = imgs;
        }
        // 未下载文章：顺手把站点图片数落库，列表卡片就能显示真实数量
        if (item.imageCount !== imgs.length) {
          const count = imgs.length;
          setItems((prev) =>
            prev.map((it) =>
              it.postId === item.postId ? { ...it, imageCount: count } : it,
            ),
          );
          upsertMetaImageCount(
            {
              postId: item.postId,
              title: item.title,
              date: item.date,
              link: item.link,
              categories: item.categories,
            },
            count,
          ).catch(() => undefined);
        }
      }
    } catch (err: unknown) {
      log.error(err);
      message.error(getErrorMessage(err) || '读取文章详情失败');
    } finally {
      setDetailLoading(false);
    }
  };

  const savePost = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      const { added, total } = await saveFigmemoPost(selected);
      if (total === 0) {
        message.info('该文章没有可下载的图片');
      } else if (added > 0) {
        message.success(`已加入下载队列（新增 ${added} 张 / 共 ${total} 张）`);
      } else {
        message.info(
          `图片已在本地（共 ${total} 张，未新增）；若仍裂图，可能是源图损坏`,
        );
      }
      // 下载后顺带刷新：重抓远端图并更新详情展示与计数
      // （旧记录可能只存了封面 1 张，按「下载」时一并修正）
      const postId = selected.postId;
      const imgs = await fetchPostImages(postId).catch(
        () => [] as PlatformMedia[],
      );
      setImages(imgs);
      setSelected((s) =>
        s
          ? { ...s, imageCount: imgs.length, exists: added > 0 || s.exists }
          : s,
      );
      setItems((prev) =>
        prev.map((it) =>
          it.postId === postId
            ? { ...it, imageCount: imgs.length, exists: added > 0 || it.exists }
            : it,
        ),
      );
      await load();
      // 已经全部在本地的（added=0）立刻切本地；新任务的完成事件会通过监听器再同步
      void syncLocalImages(selected);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const applyArticleTags = async (next: Record<string, string[]>) => {
    if (!selected) return;
    const clean: Record<string, string[]> = {};
    for (const [g, vs] of Object.entries(next)) {
      const arr = (vs || []).filter(Boolean);
      if (arr.length) clean[g] = arr;
    }
    setSelected({ ...selected, articleTags: clean });
    setItems((prev) =>
      prev.map((it) =>
        it.postId === selected.postId ? { ...it, articleTags: clean } : it,
      ),
    );
    setNavList((prev) =>
      prev.map((it) =>
        it.postId === selected.postId ? { ...it, articleTags: clean } : it,
      ),
    );
    setTagSaving(true);
    try {
      await setArticleTags(selected, clean);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '标签保存失败');
    } finally {
      setTagSaving(false);
    }
  };

  const setGroupTags = (group: string, values: string[]) => {
    if (!selected) return;
    const cur = selected.articleTags || {};
    const next = { ...cur };
    const arr = Array.from(
      new Set(values.map((v) => v.trim()).filter(Boolean)),
    );
    if (arr.length) next[group] = arr;
    else delete next[group];
    applyArticleTags(next);
  };

  // 点一下即打/取消某分类下的一个标签值（快捷标签墙）
  const toggleGroupTag = (group: string, value: string) => {
    if (!selected) return;
    const cur = selected.articleTags?.[group] || [];
    setGroupTags(
      group,
      cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value],
    );
  };

  const addGroupTag = (group: string, value: string) => {
    if (!selected) return;
    const cur = selected.articleTags?.[group] || [];
    if (cur.includes(value)) return;
    setGroupTags(group, [...cur, value]);
  };

  const addGroup = () => {
    const name = newGroup.trim();
    if (!name) return;
    if (NON_COUNTING_TAG_ROOTS.includes(name)) {
      message.warning('该名称被系统保留，请换一个');
      return;
    }
    if (annotatableGroups.some((g) => g.name === name)) {
      message.info('该分类已存在');
      setNewGroup('');
      return;
    }
    useFigmemoTagsStore
      .getState()
      .addTagsBatch([{ name, parentId: null }], 'user');
    setNewGroup('');
    setPanelOpen(true);
  };

  // 关联/解除 hpoi 词条（同步详情、列表与导航快照，并落盘）
  const applyHpoiMatch = async (
    hpoi: HpoiMatch | null,
    expectedItemId?: number | null,
    canWrite?: () => boolean,
  ) => {
    if (!selected || selectedRef.current?.postId !== selected.postId) return false;
    try {
      const isCurrent = () => selectedRef.current?.postId === selected.postId && (canWrite?.() ?? true);
      return await setHpoiMatch(selected, hpoi, { expectedItemId, canWrite: isCurrent });
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || 'hpoi 关联保存失败');
      return false;
    }
  };

  useLayoutEffect(() => {
    if (!selected || !selected.categories?.some(({ id }) => HPOI_MATCH_CATEGORY_IDS.includes(id))) return;
    return registerAgentFigmemoTarget({
      postId: selected.postId,
      title: selected.title,
      url: selected.link,
      product: parseFigmemoFields(selected.title, detail?.contentHtml),
      readMatch: async () => (await readFigmemoHpoiState(selected.postId)).hpoi,
      saveMatch: async (match, expectedItemId, canWrite) => {
        const saved = await applyHpoiMatch(match, expectedItemId, canWrite);
        if (saved) message.success(`智能体已更新 HPOI 关联：${match.nameCN}`);
        return saved;
      },
    });
  }, [selected, detail?.contentHtml, applyHpoiMatch, message]);

  const tagTotal = selected
    ? Object.values(selected.articleTags || {}).reduce(
        (n, vs) => n + (vs?.length || 0),
        0,
      )
    : 0;
  const selectedIsFav = selected ? favSet.has(String(selected.postId)) : false;

  // 始终计算并缓存（不随“进入/退出详情”重算）——否则返回列表时会全量重算导致卡顿
  const counts = useMemo<TagCounts>(
    () => computeTagCounts(index, items.map(relOf)),
    [index, items],
  );

  // 顶部下拉：分类/厂商/年份 候选
  const categoryOptions = useMemo(() => {
    const root = index.roots.find((r) => r.name === 'fig-memo');
    if (!root) return [] as { label: string; value: string }[];
    return root.children.map((c) => ({ label: c.name, value: c.id }));
  }, [index]);
  const makerOptions = useMemo(() => {
    const root = index.roots.find((r) => r.name === '厂商');
    if (!root) return [] as MakerOption[];
    return root.children.map((c) => ({
      name: c.name,
      id: c.id,
      count: counts.byId[c.id] ?? 0,
    }));
  }, [index, counts]);
  const yearOptions = useMemo(() => {
    const root = index.roots.find((r) => r.name === '年份');
    if (!root) return [] as { label: string; value: string }[];
    return root.children
      .map((c) => ({ label: c.name, value: c.id }))
      .sort((a, b) => b.label.localeCompare(a.label));
  }, [index]);
  const dropdownTagIds = useMemo(
    () => [catId, makerId, yearId].filter((x): x is string => !!x),
    [catId, makerId, yearId],
  );

  // ---- WD14 视觉标签（自用） ----
  const [visualMap, setVisualMap] = useState<Map<string, VisualRecord>>(
    new Map(),
  );
  const visionRunning = useVisionStore((s) => s.running);
  const visionProgress = useVisionStore((s) => s.progress);
  const visionVersion = useVisionStore((s) => s.version);
  const [visionPanelOpen, setVisionPanelOpen] = useState(false);
  const [visualSelected, setVisualSelected] = useState<string[]>([]);
  const [visualRule, setVisualRule] = useState<'or' | 'and'>('or');
  useEffect(() => {
    readVisualTags()
      .then(setVisualMap)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    readVisualTags()
      .then(setVisualMap)
      .catch(() => undefined);
  }, [visionVersion]);
  const visualPostTags = useMemo(() => {
    const postTags = new Map<string, Set<string>>();
    const meta = new Map<string, { cat: string; zh: string }>();
    for (const [postId, rec] of visualMap) {
      const set = new Set<string>();
      for (const it of effectiveItems(rec)) {
        const key = `${it.cat}|${it.zh}`;
        set.add(key);
        if (!meta.has(key)) meta.set(key, { cat: it.cat, zh: it.zh });
      }
      if (set.size) postTags.set(postId, set);
    }
    return { postTags, meta };
  }, [visualMap]);

  const toggleVisual = (key: string) =>
    setVisualSelected((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );

  // ---- 文章内：视觉标签编辑（手动覆盖层，重扫不覆盖） ----
  const [visionEditOpen, setVisionEditOpen] = useState(false);
  const [visionAddCat, setVisionAddCat] = useState('服装');
  const [visionAddText, setVisionAddText] = useState('');
  const curVisionRec = selected
    ? visualMap.get(String(selected.postId))
    : undefined;
  const curVisionItems = curVisionRec ? effectiveItems(curVisionRec) : [];
  const applyVisionEdit = async (
    add?: { cat: string; zh: string },
    removeKey?: string,
  ) => {
    if (!selected) return;
    const postId = String(selected.postId);
    const added = [...(curVisionRec?.added || [])];
    let removed = [...(curVisionRec?.removed || [])];
    if (removeKey) {
      const ai = added.findIndex((a) => `${a.cat}|${a.zh}` === removeKey);
      if (ai >= 0) added.splice(ai, 1);
      if (!removed.includes(removeKey)) removed.push(removeKey);
    }
    if (add) {
      const key = `${add.cat}|${add.zh}`;
      if (!added.some((a) => `${a.cat}|${a.zh}` === key)) {
        added.push({ ...add, raws: [] });
      }
      removed = removed.filter((k) => k !== key);
    }
    const rec = await setVisualOverride(postId, added, removed);
    setVisualMap((m) => {
      const n = new Map(m);
      n.set(postId, rec);
      return n;
    });
  };

  const preVisualList = useMemo(() => {
    let list = items;
    if (filter.tagIds.length) {
      list = list.filter((it) =>
        matchesFilter(index, filter.tagIds, filter.rule, relOf(it)),
      );
    }
    if (dropdownTagIds.length) {
      const sets = dropdownTagIds.map((id) => tagCoveredSet(index, id));
      list = list.filter((it) => {
        const np = normalizeRel(relOf(it));
        return sets.every((s) => s.has(np));
      });
    }
    if (filter.unclassifiedOnly) {
      list = list.filter(
        (it) => folderManualTagIds(index, relOf(it)).length === 0,
      );
    }
    if (filter.favoritesOnly) {
      list = list.filter((it) => favSet.has(String(it.postId)));
    }
    const kw = keyword.trim().toLowerCase();
    if (kw) list = list.filter((it) => it.title.toLowerCase().includes(kw));

    const cmpDate = (x: FigmemoListItem, y: FigmemoListItem) =>
      x.date < y.date ? -1 : x.date > y.date ? 1 : 0;
    const arr = [...list];
    arr.sort((a, b) => {
      if (sort === 'rating-desc' || sort === 'rating-asc') {
        const ra = a.hpoi?.rating;
        const rb = b.hpoi?.rating;
        if (ra == null && rb == null) return cmpDate(b, a);
        if (ra == null) return 1;
        if (rb == null) return -1;
        if (ra !== rb) return sort === 'rating-desc' ? rb - ra : ra - rb;
      } else if (sort === 'date-asc') {
        return cmpDate(a, b);
      }
      return cmpDate(b, a);
    });
    return arr;
  }, [items, filter, index, keyword, favSet, sort, dropdownTagIds]);

  const filtered = useMemo(() => {
    if (!visualSelected.length) return preVisualList;
    return preVisualList.filter((it) => {
      const set = visualPostTags.postTags.get(String(it.postId));
      if (!set) return false;
      return visualRule === 'and'
        ? visualSelected.every((k) => set.has(k))
        : visualSelected.some((k) => set.has(k));
    });
  }, [preVisualList, visualSelected, visualRule, visualPostTags]);

  // 分面计数：视觉标签数量基于「当前筛选」（不含视觉筛选本身）
  const visualTagCounts = useMemo(() => {
    const counts = new Map<
      string,
      { cat: string; zh: string; count: number }
    >();
    for (const it of preVisualList) {
      const set = visualPostTags.postTags.get(String(it.postId));
      if (!set) continue;
      for (const key of set) {
        const meta = visualPostTags.meta.get(key);
        if (!meta) continue;
        const c = counts.get(key) || { cat: meta.cat, zh: meta.zh, count: 0 };
        c.count += 1;
        counts.set(key, c);
      }
    }
    return counts;
  }, [preVisualList, visualPostTags]);

  const visualTagGroups = useMemo(() => {
    const order = [
      '体型',
      '服装',
      '发型',
      '姿势',
      '构图',
      '元素',
      '道具',
      '配饰',
      '内容',
      '图类',
      'R18',
    ];
    const byCat = new Map<
      string,
      { cat: string; zh: string; count: number }[]
    >();
    for (const v of visualTagCounts.values()) {
      const arr = byCat.get(v.cat) || [];
      arr.push(v);
      byCat.set(v.cat, arr);
    }
    const rank = (c: string) => {
      const i = order.indexOf(c);
      return i < 0 ? 99 : i;
    };
    return [...byCat.entries()]
      .sort((a, b) => rank(a[0]) - rank(b[0]))
      .map(
        ([cat, arr]) =>
          [cat, arr.sort((x, y) => y.count - x.count)] as [string, typeof arr],
      );
  }, [visualTagCounts]);

  // ---- WD14 视觉标签：识别队列 ----
  const startVision = () => {
    if (visionRunning) return;
    const total = filtered.length;
    if (total === 0) {
      message.info('当前没有文章');
      return;
    }
    Modal.confirm({
      title: 'WD14 视觉识别',
      content: `将识别当前筛选的 ${total} 篇（已识别的自动跳过）。识别在后台进行，可继续切标签/其它操作。`,
      okText: '开始',
      cancelText: '取消',
      onOk: () => {
        useVisionStore.getState().start(filtered);
      },
    });
  };

  // 响应时间流「查看正文」跳转：从 pendingArticle 打开指定文章
  const pendingArticle = useRouteStore((s) => s.pendingArticle);
  useEffect(() => {
    if (!pendingArticle || pendingArticle.page !== 'figmemo') return;
    if (items.length === 0) return;
    const it = items.find((x) => x.postId === pendingArticle.postId);
    if (it) {
      useRouteStore.getState().clearPendingArticle();
      openPost(it, filtered);
    }
  }, [pendingArticle, items, filtered]);

  // 切标签页回来：恢复上次「正在看的文章」（时间流跳转优先）
  useEffect(() => {
    if (useRouteStore.getState().pendingArticle) return;
    const c = openArticleCache;
    if (!c) return;
    setSelected(c.item);
    setDetail(c.detail);
    setImages(c.images);
    setLocalImages(c.localImages);
    if (c.navList.length) setNavList(c.navList);
    setDetailLoading(false);
  }, []);

  // 保持缓存的 item 与当前 selected 同步（打标/收藏后回到文章仍是最新）
  useEffect(() => {
    if (openArticleCache && selected?.postId === openArticleCache.item.postId) openArticleCache.item = selected;
  }, [selected]);

  // 分页
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pagedItems = useMemo(
    () => filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [filtered, page],
  );
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  const changePage = (p: number) => {
    listUiCache.scrollTop = 0;
    setPage(p);
  };

  // 从详情返回 / 重新进入列表时，恢复上次滚动位置（等列表渲染出来再恢复）
  useEffect(() => {
    if (selected) return;
    const el = listScrollRef.current;
    if (el) el.scrollTop = listUiCache.scrollTop;
  }, [selected, items.length, page]);

  const postUrl = selected?.link;

  // 当前文章在快照列表中的位置（用于「上一篇/下一篇」与进度显示）
  const navIndex = useMemo(
    () =>
      selected ? navList.findIndex((it) => it.postId === selected.postId) : -1,
    [selected, navList],
  );
  const navPrev = navIndex > 0 ? navList[navIndex - 1] : null;
  const navNext =
    navIndex >= 0 && navIndex < navList.length - 1
      ? navList[navIndex + 1]
      : null;

  // 切换文章时回到详情顶部
  useEffect(() => {
    detailScrollRef.current?.scrollTo({ top: 0 });
  }, [selected?.postId]);

  // 空格键 = 下一篇（在输入框/可编辑元素内不触发，避免打字或误触按钮）
  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const el = document.activeElement as HTMLElement | null;
      const tagName = el?.tagName;
      if (
        tagName === 'INPUT' ||
        tagName === 'TEXTAREA' ||
        tagName === 'SELECT' ||
        tagName === 'BUTTON' ||
        el?.isContentEditable
      ) {
        return;
      }
      if (!navNext) return;
      e.preventDefault();
      openPost(navNext);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selected, navNext, openPost]);

  const imageMenu = (media: PlatformMedia): MenuProps => ({
    items: [
      ...imageMenuItems({ remoteUrl: media.url, postUrl, headers: FIGMEMO_IMG_HEADERS }),
      ...(media.url
        ? [
            {
              key: 'saveLocal',
              label: '保存到本地',
              icon: <DownloadOutlined />,
            },
          ]
        : []),
      { type: 'divider' },
      { key: 'copyLink', label: '复制图片链接', icon: <LinkOutlined /> },
      { key: 'openImg', label: '在浏览器打开原图', icon: <ExportOutlined /> },
    ],
    onClick: async ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (
        await handleImageMenuKey(
          key,
          { remoteUrl: media.url, postUrl, headers: FIGMEMO_IMG_HEADERS },
          message,
        )
      ) {
        return;
      }
      try {
        if (key === 'saveLocal' && media.url && selected) {
          await saveFigmemoMedia(selected, media);
          message.success('已添加到下载队列');
        } else if (key === 'copyLink' && media.url) {
          await navigator.clipboard.writeText(media.url);
          message.success('图片链接已复制');
        } else if (key === 'openImg' && media.url) {
          await openUrl(media.url);
        }
      } catch (err: unknown) {
        message.error(getErrorMessage(err) || '操作失败');
      }
    },
  });

  const localImageMenu = (file: { path: string; name: string }): MenuProps => ({
    items: imageMenuItems({ localPath: file.path, postUrl }),
    onClick: async ({ key, domEvent }) => {
      domEvent.stopPropagation();
      await handleImageMenuKey(key, { localPath: file.path, postUrl }, message);
    },
  });

  const backToList = () => {
    openArticleCache = null;
    setSelected(null);
    setDetail(null);
    setImages([]);
    useRouteStore.getState().clearHistory();
  };
  // 「← 返回」：历史栈非空回上一处；空栈回列表
  const goBack = () => {
    const prev = useRouteStore.getState().popHistory();
    if (prev) {
      if (prev.postId) {
        if (prev.page === 'figmemo') {
          const it = items.find((x) => x.postId === prev.postId);
          if (it) {
            openPost(it, filtered);
            return;
          }
        }
        useRouteStore.getState().openArticle(prev.page, prev.postId, null);
        return;
      }
      const r = ROUTES.find((x) => x.id === prev.page);
      if (r) useRouteStore.getState().setRoute(r);
      return;
    }
    backToList();
  };

  // 详情视图
  if (selected) {
    return (
      <div className="flex flex-col h-screen">
        <PageHeader />
        <div
          data-guide="figmemo-detail-toolbar"
          className="flex items-center gap-2 pb-3"
        >
          <Button icon={<ArrowLeftOutlined />} onClick={goBack}>
            返回
          </Button>
          <Button
            icon={<LeftOutlined />}
            disabled={!navPrev}
            onClick={() => {
              if (navPrev) {
                useRouteStore.getState().clearHistory();
                openPost(navPrev);
              }
            }}
          >
            上一篇
          </Button>
          <Button
            icon={<RightOutlined />}
            disabled={!navNext}
            title="下一篇（空格键）"
            onClick={() => {
              if (navNext) {
                useRouteStore.getState().clearHistory();
                openPost(navNext);
              }
            }}
          >
            下一篇
          </Button>
          {navIndex >= 0 && (
            <span className="text-sm text-app-text-5">
              {navIndex + 1} / {navList.length}
            </span>
          )}
          <a
            href={selected.link}
            target="_blank"
            rel="noreferrer"
            className="text-sm text-ant-color-link"
          >
            在原站打开
          </a>
        </div>
        <div className="flex-1 overflow-y-auto pb-10" ref={detailScrollRef}>
          <article
            className="select-text bg-app-surface rounded-md border-[1px] border-app-border-2 max-w-4xl mx-auto p-6"
            onContextMenu={(e) => openTextMenu(e)}
          >
            <h1 className="text-2xl font-bold leading-snug">
              {selected.title}
            </h1>
            <div className="text-sm text-app-text-5 mt-2 flex items-center flex-wrap gap-2">
              <span>{dayjs(selected.date).format('YYYY-MM-DD HH:mm')}</span>
              {selected.categories.map((c) => (
                <Tag key={c.id}>{c.name}</Tag>
              ))}
              {Object.entries(selected.articleTags || {}).flatMap(([g, vs]) =>
                (vs || []).map((v) => (
                  <Tag key={`${g}:${v}`} color="blue">
                    {g}·{v}
                  </Tag>
                )),
              )}
              <span>
                · {localImages.length || images.length || selected.imageCount}{' '}
                张图 · {selected.exists ? '已下载' : '未下载'}
              </span>
            </div>
            <hr className="my-4 border-app-border-1" />

            {detailLoading ? (
              <div className="flex justify-center py-16">
                <Spin size="large" />
              </div>
            ) : (
              <>
                {/* 图片在上，正文在下；有本地文件优先用本地（缩略图缓存，秒开） */}
                {localImages.length > 0 ? (
                  <Image.PreviewGroup>
                    <ul className="mb-5 grid grid-cols-[repeat(auto-fill,minmax(8rem,9rem))] gap-2">
                      {localImages.map((f) => (
                        <Dropdown
                          key={f.path}
                          trigger={['contextMenu']}
                          menu={localImageMenu(f)}
                        >
                          <li className="lib-card-cv relative aspect-square bg-app-surface rounded-md overflow-hidden border-[1px] border-app-border-1 group">
                            <LocalThumb
                              filePath={f.path}
                              alt={f.name}
                              className="object-cover w-full h-full"
                              wrapperClassName="w-full h-full"
                              preview
                            />
                          </li>
                        </Dropdown>
                      ))}
                    </ul>
                  </Image.PreviewGroup>
                ) : images.length > 0 ? (
                  <Image.PreviewGroup>
                    <ul className="mb-5 grid grid-cols-[repeat(auto-fill,minmax(8rem,9rem))] gap-2">
                      {images.map((m, i) => (
                        <Dropdown
                          key={`${m.id || m.url}-${i}`}
                          trigger={['contextMenu']}
                          menu={imageMenu(m)}
                        >
                          <li className="lib-card-cv relative aspect-square bg-app-surface rounded-md overflow-hidden border-[1px] border-app-border-1 group">
                            <Image
                              src={remoteFigImage(m.thumbUrl || m.url)}
                              alt={m.fileName || ''}
                              loading="lazy"
                              className="object-cover w-full h-full"
                              wrapperClassName="w-full h-full"
                              preview={{ src: remoteFigImage(m.url) }}
                            />
                          </li>
                        </Dropdown>
                      ))}
                    </ul>
                  </Image.PreviewGroup>
                ) : null}
                {detail && detail.contentHtml.trim() && (
                  <div
                    className="figmemo-article"
                    // 正文来自 fig-memo 原站（可信）；已清洗 script/style/figure/a/img
                    dangerouslySetInnerHTML={{ __html: detail.contentHtml }}
                  />
                )}
                {!detail && images.length === 0 && (
                  <Empty description="正文加载失败" />
                )}
              </>
            )}
          </article>
        </div>

        {/* 右上角：Hpoi 候选关联（仅白名单分类） */}
        {selected.categories?.some((c) =>
          HPOI_MATCH_CATEGORY_IDS.includes(c.id),
        ) && (
          <HpoiMatchPanel
            key={selected.postId}
            item={selected}
            contentHtml={detail?.contentHtml}
            onConfirm={applyHpoiMatch}
            onClear={() => applyHpoiMatch(null)}
            agentReview={
              <HpoiAgentReview article={selected} contentHtml={detail?.contentHtml} onApply={applyHpoiMatch} />
            }
          />
        )}

        {/* 右下角：现代化浮动操作（标签浮窗 + 标签/收藏按钮） */}
        {/* 选中文字的右键菜单 */}
        {textMenu}

        <div
          data-guide="figmemo-floating-actions"
          className="fixed right-6 bottom-6 z-50"
        >
          <div className="relative flex flex-col items-end gap-3">
            {/* 标签浮窗：绝对定位于按钮上方，不占位；带进/出场动画 */}
            <div
              className={`absolute bottom-full right-0 mb-3 w-72 origin-bottom-right rounded-2xl bg-app-white/95 backdrop-blur shadow-2xl ring-1 ring-app-text-1/5 p-3 max-h-[70vh] overflow-y-auto transition-all duration-200 ease-out ${
                panelOpen
                  ? 'opacity-100 translate-y-0 scale-100'
                  : 'pointer-events-none opacity-0 translate-y-3 scale-95'
              }`}
            >
              <div className="text-sm font-medium mb-2 flex items-center">
                文章标签
                {tagSaving && <Spin size="small" className="ml-2" />}
                <button
                  className="ml-auto text-xs text-app-text-5 hover:text-app-text-2 transition-colors"
                  onClick={() => setPanelOpen(false)}
                >
                  收起
                </button>
              </div>
              {annotatableGroups.map((g) => {
                const sel = (selected.articleTags || {})[g.name] || [];
                const selSet = new Set(sel);
                // 已选但还不在候选项里的值（如刚自定义输入、标签树尚未刷新）也一并展示
                const options = [
                  ...g.options,
                  ...sel.filter((v) => !g.options.includes(v)),
                ];
                return (
                  <div key={g.name} className="mb-3">
                    <div className="text-xs text-app-text-4 mb-1">
                      {g.name}
                      {sel.length > 0 && (
                        <span className="ml-1 text-sky-500">{sel.length}</span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {options.map((v) => {
                        const on = selSet.has(v);
                        return (
                          <button
                            key={v}
                            type="button"
                            onClick={(e) => {
                              e.currentTarget.blur();
                              toggleGroupTag(g.name, v);
                            }}
                            className={`rounded-full border px-2 py-0.5 text-xs leading-5 transition-colors ${
                              on
                                ? 'border-sky-500 bg-sky-500 text-white'
                                : 'border-app-border-2 bg-app-surface text-app-text-3 hover:border-sky-400 hover:text-sky-600'
                            }`}
                          >
                            {v}
                          </button>
                        );
                      })}
                      <input
                        type="text"
                        placeholder="＋自定义"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            const v = e.currentTarget.value.trim();
                            if (v) {
                              addGroupTag(g.name, v);
                              e.currentTarget.value = '';
                            }
                          }
                        }}
                        onBlur={(e) => {
                          e.currentTarget.value = '';
                        }}
                        className="w-20 rounded-full border border-dashed border-app-border-3 bg-transparent px-2 py-0.5 text-xs leading-5 outline-none transition-all focus:w-28 focus:border-sky-400"
                      />
                    </div>
                  </div>
                );
              })}
              <div className="flex items-center gap-1 border-t-[1px] border-app-border-1 pt-2">
                <Input
                  size="small"
                  placeholder="新建分类"
                  value={newGroup}
                  onChange={(e) => setNewGroup(e.target.value)}
                  onPressEnter={addGroup}
                />
                <Button
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={addGroup}
                />
              </div>
            </div>

            {/* 视觉标签编辑浮窗 */}
            <div
              className={`absolute bottom-full right-0 mb-3 w-72 origin-bottom-right rounded-2xl bg-app-white/95 backdrop-blur shadow-2xl ring-1 ring-app-text-1/5 p-3 max-h-[70vh] overflow-y-auto transition-all duration-200 ease-out ${
                visionEditOpen
                  ? 'opacity-100 translate-y-0 scale-100'
                  : 'pointer-events-none opacity-0 translate-y-3 scale-95'
              }`}
            >
              <div className="mb-2 flex items-center text-sm font-medium">
                视觉标签（模型识别 · 可增删）
                <button
                  className="ml-auto text-xs text-app-text-5 transition-colors hover:text-app-text-2"
                  onClick={() => setVisionEditOpen(false)}
                >
                  收起
                </button>
              </div>
              {curVisionItems.length === 0 ? (
                <div className="text-xs text-app-text-5">
                  无（先点右下角 ⚡ 识别，或下面手动添加）
                </div>
              ) : (
                <div className="mb-2 flex flex-wrap gap-1">
                  {curVisionItems.map((it) => {
                    const key = `${it.cat}|${it.zh}`;
                    return (
                      <span
                        key={key}
                        className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs leading-5"
                        style={visionCatChipStyle(it.cat)}
                      >
                        <span className="opacity-60">{it.cat}</span>
                        {it.zh}
                        <button
                          type="button"
                          title="删除该标签"
                          className="opacity-60 transition-colors hover:text-rose-500"
                          onClick={() => applyVisionEdit(undefined, key)}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}
              <div className="flex items-center gap-1 border-t-[1px] border-app-border-1 pt-2">
                <Select
                  size="small"
                  style={{ width: 76 }}
                  value={visionAddCat}
                  onChange={setVisionAddCat}
                  options={[
                    '体型',
                    '服装',
                    '姿势',
                    '元素',
                    '道具',
                    '发型',
                    '配饰',
                  ].map((c) => ({ label: c, value: c }))}
                />
                <Input
                  size="small"
                  placeholder="添加标签"
                  value={visionAddText}
                  onChange={(e) => setVisionAddText(e.target.value)}
                  onPressEnter={() => {
                    const v = visionAddText.trim();
                    if (v) {
                      applyVisionEdit({ cat: visionAddCat, zh: v });
                      setVisionAddText('');
                    }
                  }}
                />
                <Button
                  size="small"
                  icon={<PlusOutlined />}
                  onClick={() => {
                    const v = visionAddText.trim();
                    if (v) {
                      applyVisionEdit({ cat: visionAddCat, zh: v });
                      setVisionAddText('');
                    }
                  }}
                />
              </div>
            </div>

            {/* 标签按钮 */}
            <button
              type="button"
              title="文章标签"
              onClick={() => {
                setPanelOpen((v) => !v);
                setVisionEditOpen(false);
              }}
              className={`group relative flex h-12 w-12 items-center justify-center rounded-full text-white shadow-lg ring-1 ring-app-text-1/5 bg-gradient-to-br from-sky-400 to-blue-600 transition-all duration-200 ease-out hover:scale-110 hover:shadow-xl active:scale-95 ${
                panelOpen ? 'ring-2 ring-sky-300' : ''
              }`}
            >
              <TagOutlined className="text-lg transition-transform duration-300 group-hover:rotate-12" />
              {tagTotal > 0 && (
                <span
                  key={tagTotal}
                  className="figmemo-pop absolute -right-1 -top-1 flex h-[1.15rem] min-w-[1.15rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-medium text-white shadow"
                >
                  {tagTotal}
                </span>
              )}
            </button>

            {/* 视觉标签按钮（模型识别，可增删） */}
            <button
              type="button"
              title="视觉标签（可增删）"
              onClick={() => {
                setVisionEditOpen((v) => !v);
                setPanelOpen(false);
              }}
              className={`group relative flex h-12 w-12 items-center justify-center rounded-full text-white shadow-lg ring-1 ring-app-text-1/5 bg-gradient-to-br from-sky-400 to-cyan-500 transition-all duration-200 ease-out hover:scale-110 hover:shadow-xl active:scale-95 ${
                visionEditOpen ? 'ring-2 ring-sky-300' : ''
              }`}
            >
              <EyeOutlined className="text-lg transition-transform duration-300 group-hover:scale-110" />
              {curVisionItems.length > 0 && (
                <span className="figmemo-pop absolute -right-1 -top-1 flex h-[1.15rem] min-w-[1.15rem] items-center justify-center rounded-full bg-sky-600 px-1 text-[10px] font-medium text-white shadow">
                  {curVisionItems.length}
                </span>
              )}
            </button>

            {/* 收藏按钮 */}
            <button
              type="button"
              title={selectedIsFav ? '取消收藏' : '收藏'}
              onClick={() =>
                useFigmemoFavoritesStore.getState().toggle(selected.postId)
              }
              className={`group flex h-12 w-12 items-center justify-center rounded-full shadow-lg ring-1 ring-app-text-1/5 transition-all duration-200 ease-out hover:scale-110 hover:shadow-xl active:scale-95 ${
                selectedIsFav
                  ? 'bg-gradient-to-br from-pink-400 to-rose-500 text-white'
                  : 'bg-app-surface text-app-text-4 hover:text-rose-500'
              }`}
            >
              {selectedIsFav ? (
                <HeartFilled key="on" className="figmemo-pop text-lg" />
              ) : (
                <HeartOutlined
                  key="off"
                  className="text-lg transition-transform duration-300 group-hover:scale-110"
                />
              )}
            </button>
            {/* 返回列表（仅“跳转进来的文章”显示） */}
            {historyLen > 0 && (
              <button
                type="button"
                title="返回列表"
                onClick={backToList}
                className="group flex h-11 w-11 items-center justify-center rounded-full bg-app-surface text-app-text-4 shadow-lg ring-1 ring-app-text-1/5 transition-all duration-200 ease-out hover:scale-110 hover:text-ant-color-primary hover:shadow-xl active:scale-95"
              >
                <ArrowLeftOutlined className="text-lg" />
              </button>
            )}
            {/* 保存按钮（圆形，缩小） */}
            <button
              type="button"
              title="保存该文章"
              disabled={saving}
              onClick={savePost}
              className="group flex h-11 w-11 items-center justify-center rounded-full bg-app-surface text-app-text-4 shadow-lg ring-1 ring-app-text-1/5 transition-all duration-200 ease-out hover:scale-110 hover:text-ant-color-primary hover:shadow-xl active:scale-95 disabled:opacity-60"
            >
              {saving ? (
                <LoadingOutlined className="text-lg" />
              ) : (
                <DownloadOutlined className="text-lg transition-transform duration-300 group-hover:scale-110" />
              )}
            </button>
            {/* 已在 app 内打开 hpoi 词条（关联了词条时显示） */}
            {selected.hpoi?.itemId && (
              <button
                type="button"
                title="在 app 内打开 hpoi 词条"
                onClick={() =>
                  useRouteStore
                    .getState()
                    .openArticle('intel', String(selected.hpoi!.itemId))
                }
                className="group flex h-11 w-11 items-center justify-center rounded-full bg-app-surface shadow-lg ring-1 ring-app-text-1/5 transition-all duration-200 ease-out hover:scale-110 hover:shadow-xl active:scale-95"
              >
                <img
                  src={hpoiIcon as string}
                  alt="hpoi"
                  className="h-6 w-6 object-contain transition-transform duration-300 group-hover:scale-110"
                />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 列表视图
  return (
    <div className="flex flex-col h-screen">
      <PageHeader />
      <div className="flex-1 min-h-0 flex gap-4 pb-4">
        <div className="shrink-0 flex">
          <button
            type="button"
            data-guide="figmemo-sidebar-toggle"
            title={sidebarOpen ? '收起标签' : '展开标签'}
            onClick={() => setSidebarOpen((v) => !v)}
            className="self-center flex h-20 w-4 items-center justify-center rounded-md border-[1px] border-app-border-2 bg-app-surface text-app-text-4 shadow-sm transition-colors hover:bg-app-hover hover:text-ant-color-primary"
          >
            {sidebarOpen ? <LeftOutlined /> : <RightOutlined />}
          </button>
          {sidebarOpen && (
            <CategorySidebar
              filter={filter}
              counts={counts}
              onChange={setFilter}
              hideRoots={['fig-memo', '厂商', '年份']}
            />
          )}
        </div>
        <section className="flex-1 min-w-0 flex flex-col" aria-label="文章列表">
          <div
            data-guide="figmemo-toolbar"
            className="flex items-center flex-wrap gap-2 pb-3"
          >
            <Select
              placeholder="分类：全部"
              allowClear
              style={{ width: 150 }}
              value={catId ?? undefined}
              onChange={(v) => {
                setCatId((v as string) ?? null);
                setPage(1);
              }}
              options={categoryOptions}
            />
            <MakerPicker
              value={makerId}
              options={makerOptions}
              onChange={(id) => {
                setMakerId(id == null ? null : String(id));
                setPage(1);
              }}
            />
            <Select
              placeholder="年份：全部"
              allowClear
              style={{ width: 120 }}
              value={yearId ?? undefined}
              onChange={(v) => {
                setYearId((v as string) ?? null);
                setPage(1);
              }}
              options={yearOptions}
            />
            <Button
              type={filter.favoritesOnly ? 'primary' : 'default'}
              icon={<HeartOutlined />}
              title="只看收藏"
              onClick={() => {
                setFilter({ ...filter, favoritesOnly: !filter.favoritesOnly });
                setPage(1);
              }}
            />
            <Input
              allowClear
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜索标题"
              className="w-52"
            />
            <span className="text-sm text-app-text-5">
              {filtered.length} 篇
            </span>
            {visualSelected.length > 0 && (
              <Tag
                color="blue"
                closable
                onClose={() => setVisualSelected([])}
                className="!m-0"
              >
                视觉筛选 {visualSelected.length}
              </Tag>
            )}
            <Select
              size="small"
              value={sort}
              onChange={(v) => setSort(v)}
              className="w-36"
              options={[
                { label: '日期 新→旧', value: 'date-desc' },
                { label: '日期 旧→新', value: 'date-asc' },
                { label: 'Hpoi 评分 高→低', value: 'rating-desc' },
                { label: 'Hpoi 评分 低→高', value: 'rating-asc' },
              ]}
            />
            <Button
              className="ml-auto"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => load(true)}
            >
              刷新
            </Button>
          </div>
          {visionPanelOpen && (
            <div className="mb-3 rounded-md border border-app-border-1 bg-app-surface-2/70 p-3 text-sm">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="font-medium">视觉标签</span>
                <Segmented
                  size="small"
                  value={visualRule}
                  onChange={(v) => setVisualRule(v as 'or' | 'and')}
                  options={[
                    { label: '任一（并集）', value: 'or' },
                    { label: '同时（交集）', value: 'and' },
                  ]}
                />
                {visualSelected.length > 0 && (
                  <Button size="small" onClick={() => setVisualSelected([])}>
                    清空（{visualSelected.length}）
                  </Button>
                )}
                <span className="text-xs text-app-text-5">
                  已识别 {visualMap.size} 篇
                </span>
                <button
                  type="button"
                  className="ml-auto text-xs text-app-text-5 transition-colors hover:text-app-text-2"
                  onClick={() => setVisionPanelOpen(false)}
                >
                  收起 ▲
                </button>
              </div>
              {visualTagGroups.length === 0 ? (
                <div className="text-xs text-app-text-5">
                  还没有识别结果，先点右下角 ⚡ 识别
                </div>
              ) : (
                <div className="space-y-1.5">
                  {visualTagGroups.map(([cat, tags]) => (
                    <div key={cat} className="flex items-start gap-2">
                      <span className="w-10 shrink-0 pt-0.5 text-xs text-app-text-5">
                        {cat}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {tags.map((t) => {
                          const key = `${t.cat}|${t.zh}`;
                          const on = visualSelected.includes(key);
                          return (
                            <button
                              key={key}
                              type="button"
                              onClick={() => toggleVisual(key)}
                              className="rounded-full border px-2 py-0.5 text-xs transition-colors"
                              style={
                                on
                                  ? visionCatChipActiveStyle(t.cat)
                                  : visionCatChipStyle(t.cat)
                              }
                            >
                              {t.zh}
                              <span className="ml-1 opacity-70">{t.count}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div
            className="flex-1 overflow-y-auto pb-6"
            ref={listScrollRef}
            onScroll={(e) => {
              listUiCache.scrollTop = e.currentTarget.scrollTop;
            }}
          >
            {loading && items.length === 0 ? (
              <div className="flex justify-center py-20">
                <Spin size="large" />
              </div>
            ) : filtered.length === 0 ? (
              <Empty className="mt-16" description="暂无文章" />
            ) : (
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(9rem,10rem))] gap-3">
                {pagedItems.map((item) => {
                  const ctx = {
                    localPath: item.coverPath,
                    remoteUrl: item.coverUrl,
                    postUrl: item.link,
                    headers: FIGMEMO_IMG_HEADERS,
                  };
                  const menu: MenuProps = {
                    items: [
                      ...imageMenuItems(ctx),
                      { type: 'divider' },
                      { key: 'openArticle', label: '打开文章' },
                    ],
                    onClick: async ({ key, domEvent }) => {
                      domEvent.stopPropagation();
                      if (await handleImageMenuKey(key, ctx, message)) return;
                      if (key === 'openArticle') openPost(item, filtered);
                    },
                  };
                  return (
                    <Dropdown
                      key={item.postId}
                      trigger={['contextMenu']}
                      menu={menu}
                    >
                      <li
                        data-guide="figmemo-article-card"
                        className="lib-card-cv bg-app-surface rounded-md border-[1px] border-app-border-1 overflow-hidden group cursor-pointer"
                        onClick={() => openPost(item, filtered)}
                      >
                        <div className="relative h-[9rem] bg-app-surface-2">
                          {item.coverPath ? (
                            <LocalThumb
                              filePath={item.coverPath}
                              alt={item.title}
                              className="w-full h-full object-cover transition-transform group-hover:scale-105"
                              wrapperClassName="w-full h-full"
                            />
                          ) : item.coverUrl ? (
                            <img
                              src={remoteFigImage(item.coverUrl)}
                              alt={item.title}
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              onError={(e) => {
                                (e.target as HTMLImageElement).style.display =
                                  'none';
                              }}
                              className="w-full h-full object-cover transition-transform group-hover:scale-105"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-app-text-5 text-sm">
                              无封面
                            </div>
                          )}
                          <div className="absolute right-1 bottom-1 z-10 flex items-center gap-0.5">
                            {item.exists && (
                              <span
                                title="已下载"
                                className="flex items-center justify-center w-4 h-4 rounded-full bg-sky-500 text-white shadow"
                              >
                                <CheckOutlined className="text-[10px] leading-none" />
                              </span>
                            )}
                            {favSet.has(String(item.postId)) && (
                              <span
                                title="已收藏"
                                className="flex items-center justify-center w-4 h-4 rounded-full bg-rose-500 text-white shadow"
                              >
                                <HeartFilled className="text-[10px] leading-none" />
                              </span>
                            )}
                            {Object.keys(item.articleTags || {}).length > 0 && (
                              <span
                                title="已打标签"
                                className="flex items-center justify-center w-4 h-4 rounded-full bg-slate-400 text-white shadow"
                              >
                                <TagOutlined className="text-[10px] leading-none" />
                              </span>
                            )}
                            {visualMap.has(String(item.postId)) && (
                              <span
                                title="已视觉识别"
                                className="flex items-center justify-center w-4 h-4 rounded-full bg-violet-500 text-white shadow"
                              >
                                <EyeOutlined className="text-[10px] leading-none" />
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="px-2 py-2">
                          <p
                            className="text-sm leading-snug line-clamp-2"
                            title={item.title}
                          >
                            {item.title}
                          </p>
                          <div className="text-xs text-app-text-5 mt-1 flex items-center gap-1 flex-wrap">
                            <span>{dayjs(item.date).format('YYYY-MM-DD')}</span>
                            {item.categories[0] && (
                              <Tag className="!m-0 !text-xs">
                                {item.categories[0].name}
                              </Tag>
                            )}
                            {item.hpoi?.rating != null && (
                              <span className="text-amber-500">
                                ★{item.hpoi.rating}
                              </span>
                            )}
                            {item.imageCount > 0 && (
                              <span>· {item.imageCount} 图</span>
                            )}
                          </div>
                        </div>
                      </li>
                    </Dropdown>
                  );
                })}
              </ul>
            )}
          </div>
          {!loading && filtered.length > PAGE_SIZE && (
            <div className="pt-3 flex justify-center">
              <Pagination
                current={page}
                pageSize={PAGE_SIZE}
                total={filtered.length}
                showSizeChanger={false}
                showQuickJumper
                onChange={changePage}
              />
            </div>
          )}
        </section>
      </div>

      {/* WD14 视觉识别：右下角两枚悬浮圆钮 + 进度 */}
      <div
        data-guide="figmemo-vision-tools"
        className="fixed right-5 bottom-6 z-30 flex items-center gap-3"
      >
        {visionProgress && (
          <div className="flex items-center gap-3 rounded-full border border-app-border-1 bg-app-white/95 px-3 py-2 shadow-lg">
            <Progress
              type="circle"
              size={34}
              percent={
                visionProgress.total
                  ? Math.round(
                      (visionProgress.done / visionProgress.total) * 100,
                    )
                  : 0
              }
              format={() => `${visionProgress.done}`}
            />
            <div className="text-xs leading-tight">
              <div className="font-medium">
                识别中 {visionProgress.index}/{visionProgress.total}
              </div>
              <div className="max-w-[160px] truncate text-app-text-5">
                {visionProgress.currentTitle}
              </div>
            </div>
            <Button
              size="small"
              danger
              onClick={() => useVisionStore.getState().stop()}
            >
              停止
            </Button>
          </div>
        )}
        <button
          type="button"
          title={`WD14 识别当前筛选（${filtered.length} 篇）`}
          onClick={startVision}
          disabled={visionRunning}
          className="flex h-12 w-12 items-center justify-center rounded-full bg-[#1677ff] text-white shadow-lg transition-transform hover:scale-105 disabled:opacity-60"
        >
          {visionRunning ? <LoadingOutlined /> : <ThunderboltOutlined />}
        </button>
        <button
          type="button"
          title="视觉标签筛选"
          onClick={() => setVisionPanelOpen((v) => !v)}
          className={
            'relative flex h-12 w-12 items-center justify-center rounded-full shadow-lg transition-transform hover:scale-105 ' +
            (visionPanelOpen || visualSelected.length > 0
              ? 'bg-[#1677ff] text-white'
              : 'border border-app-border-1 bg-app-surface text-app-text-3')
          }
        >
          <SettingOutlined />
          {visualSelected.length > 0 && (
            <span className="figmemo-pop absolute -right-1 -top-1 flex h-[1.15rem] min-w-[1.15rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-medium text-white shadow">
              {visualSelected.length}
            </span>
          )}
        </button>
      </div>
    </div>
  );
};
