import {
  assessHpoiCandidate,
  fetchHpoiItemById,
  HpoiHttpError,
  hpoiDetailUrl,
  normalizeJan,
  parseHpoiId,
  searchByKeyword,
  searchHpoiWeb,
} from './hpoi';
import type { HpoiItem } from './hpoi';
import { ensureHpoiIndexLoaded, searchHpoiIndex } from './hpoi-search';

type Source = 'detail' | 'index' | 'api' | 'web';
type SourceStatus = 'ok' | 'empty' | 'unavailable' | 'failed';

interface SearchSource {
  source: Source;
  status: SourceStatus;
  items: HpoiItem[];
  filteredCount?: number;
  httpStatus?: number;
}

async function attempt(
  source: Source,
  load: () => Promise<HpoiItem[]>,
): Promise<SearchSource> {
  try {
    const items = await load();
    return { source, status: items.length ? 'ok' : 'empty', items };
  } catch (error) {
    return {
      source,
      status: 'failed',
      items: [],
      httpStatus: error instanceof HpoiHttpError ? error.status : undefined,
    };
  }
}

async function searchIndex(
  query: string,
  limit: number,
): Promise<SearchSource> {
  try {
    if (!(await ensureHpoiIndexLoaded()))
      return { source: 'index', status: 'unavailable', items: [] };
    const hits = await searchHpoiIndex(query, limit);
    const items = hits
      .filter((hit) => hit.kind === 'hobby')
      .map(
        (hit): HpoiItem => ({
          itemId: hit.id,
          nameCN: hit.name,
          name: hit.nameJa,
          companyName: hit.companyName,
          category: hit.category,
          releaseDate: hit.releaseDate,
          cover: hit.cover,
        }),
      );
    return {
      source: 'index',
      status: hits.length ? 'ok' : 'empty',
      items,
      filteredCount: hits.length - items.length,
    };
  } catch {
    return { source: 'index', status: 'failed', items: [] };
  }
}

function result(
  item: HpoiItem,
  sources: Source[],
  match: 'item_id' | 'jan_detail' | 'jan_index' | 'keyword',
) {
  return {
    id: item.itemId,
    name: item.nameCN || item.name || String(item.itemId),
    originalName: item.name || undefined,
    company: item.companyName,
    scale: item.scale,
    releaseDate: item.releaseDate,
    category: item.category,
    cover: item.cover,
    janCodes: item.janCodes,
    url: hpoiDetailUrl(item.itemId),
    sources,
    match,
  };
}

function summarize({
  source,
  status,
  items,
  filteredCount,
  httpStatus,
}: SearchSource) {
  return { source, status, count: items.length, filteredCount, httpStatus };
}

export async function searchHpoiCatalogue(query: string, limit: number) {
  const text = query.normalize('NFKC').trim();
  const jan = normalizeJan(text);
  const id = jan ? null : parseHpoiId(text);
  if (id) {
    const detail = await attempt('detail', async () => {
      try {
        return [await fetchHpoiItemById(id)];
      } catch (error) {
        if (
          error instanceof HpoiHttpError &&
          (error.status === 404 || error.status === 410)
        )
          return [];
        throw error;
      }
    });
    return {
      mode: 'item_id',
      status:
        detail.status === 'ok'
          ? 'found'
          : detail.status === 'empty'
            ? 'no_results'
            : 'upstream_error',
      sources: [summarize(detail)],
      results: detail.items.map((item) => result(item, ['detail'], 'item_id')),
    };
  }

  if (
    !jan &&
    (/^(?:https?:\/\/|\/\/|\/?hobby\/|#|(?:hpoi\s*id|id|jan)(?:\s|[:\d]))/i.test(
      text,
    ) ||
      /^[\d\s-]+$/.test(text))
  ) {
    return {
      mode: 'lookup',
      status: 'invalid_query',
      message:
        '请使用 HPOI 词条链接、条目 ID，或校验有效的 8/13 位 JAN。店铺链接和店铺货号需用商品名检索。',
      results: [],
    };
  }

  const term = jan || text;
  const scanLimit = Math.min(50, Math.max(30, limit * 2));
  const sources = await Promise.all([
    searchIndex(term, scanLimit),
    attempt('api', () => searchByKeyword(term, scanLimit)),
    attempt('web', () => searchHpoiWeb(term, scanLimit)),
  ]);
  const merged = new Map<number, { item: HpoiItem; sources: Source[] }>();
  let filteredCount = sources.reduce(
    (count, source) => count + (source.filteredCount ?? 0),
    0,
  );
  for (const source of sources) {
    for (const item of source.items) {
      if (!Number.isSafeInteger(item.itemId) || item.itemId <= 0) {
        filteredCount++;
        continue;
      }
      const previous = merged.get(item.itemId);
      if (!previous) {
        merged.set(item.itemId, {
          item: { ...item },
          sources: [source.source],
        });
        continue;
      }
      previous.sources.push(source.source);
      previous.item = {
        ...item,
        ...previous.item,
        name: previous.item.name || item.name,
        nameCN: previous.item.nameCN || item.nameCN,
        companyName: previous.item.companyName || item.companyName,
        category: previous.item.category ?? item.category,
        scale: previous.item.scale || item.scale,
        janCodes: [
          ...new Set([
            ...(previous.item.janCodes ?? []),
            ...(item.janCodes ?? []),
          ]),
        ],
      };
    }
  }

  const ranked = [...merged.values()]
    .map((entry) => ({
      ...entry,
      ...assessHpoiCandidate({ maker: '', product: text }, entry.item),
    }))
    .filter(({ evidence }) => {
      if (evidence.category !== 'other') return true;
      filteredCount++;
      return false;
    })
    .sort((a, b) => b.score - a.score || b.sources.length - a.sources.length);

  let unverifiedCount = 0;
  const results = [];
  const toVerify = jan
    ? ranked
        .filter(
          (entry) =>
            !entry.sources.includes('index') &&
            !entry.item.janCodes?.includes(jan),
        )
        .slice(0, 3)
    : [];
  const verified = new Map<number, HpoiItem>();
  const detailChecks = await Promise.all(
    toVerify.map(({ item }) =>
      attempt('detail', async () => [await fetchHpoiItemById(item.itemId)]),
    ),
  );
  for (const check of detailChecks) {
    for (const item of check.items)
      if (item.janCodes?.includes(jan!)) verified.set(item.itemId, item);
  }
  for (const entry of ranked) {
    const detail = verified.get(entry.item.itemId);
    if (detail) {
      results.push(
        result(
          { ...entry.item, ...detail },
          [...entry.sources, 'detail'],
          'jan_detail',
        ),
      );
    } else if (!jan || entry.item.janCodes?.includes(jan)) {
      results.push(
        result(entry.item, entry.sources, jan ? 'jan_detail' : 'keyword'),
      );
    } else if (entry.sources.includes('index')) {
      results.push(result(entry.item, entry.sources, 'jan_index'));
    } else {
      // Search results can be suggestions unrelated to the barcode. Return them only with evidence.
      unverifiedCount++;
    }
  }
  const failed = [...sources, ...detailChecks].some(
    (source) => source.status === 'failed',
  );
  const status = results.length
    ? 'found'
    : sources.every(
          (source) =>
            source.status === 'failed' || source.status === 'unavailable',
        )
      ? 'upstream_error'
      : failed
        ? 'incomplete'
        : unverifiedCount
          ? 'unverified'
          : filteredCount
            ? 'filtered'
            : 'no_results';
  return {
    mode: jan ? 'jan' : 'keyword',
    status,
    sources: [...sources, ...detailChecks].map(summarize),
    filteredCount,
    unverifiedCount,
    results: results.slice(0, limit),
  };
}
