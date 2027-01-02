import { readProductArticle } from '../hooks/useAgentProductArticle';
import { useRouteStore } from '../stores/route';
import type { ActionContext, ActionResult } from './agent-live-actions';
import { assessHpoiCandidate } from './hpoi';
import { searchHpoiCatalogue } from './hpoi-catalogue';
import {
  fetchCompanyProducts,
  fetchHpoiIntelDetail,
  hpoiDetailUrl,
  resolveCompanyFilterId,
} from './hpoi-intel';
import { getHpoiProductFacts } from './hpoi-product-facts';

interface ProductArgs {
  page?: string;
  postId?: string;
  itemId?: number;
  companyId?: number;
}

const changed = (): ActionResult => ({
  status: 'conflict',
  message: '当前文章或词条关联已变化，请重新读取。',
  data: { reason: 'article_changed' },
});

function currentArticle() {
  return readProductArticle(useRouteStore.getState().route?.id);
}

async function productDetails(itemId: number) {
  const detail = await fetchHpoiIntelDetail(itemId);
  return {
    itemId, name: detail.nameCN, originalName: detail.nameJa,
    character: detail.specs['角色'], scale: detail.scale,
    url: hpoiDetailUrl(itemId),
    ...getHpoiProductFacts(detail),
  };
}

async function searchArticle(article: NonNullable<ReturnType<typeof currentArticle>>) {
  const product = article.product;
  const result = await searchHpoiCatalogue(product.product.slice(0, 200), 10);
  const candidates = result.results.map((match) => ({
    itemId: match.id, name: match.name, originalName: match.originalName,
    company: match.company, scale: match.scale, url: match.url,
    ...assessHpoiCandidate(product, {
      itemId: match.id, nameCN: match.name, name: match.originalName,
      companyName: match.company, scale: match.scale, category: match.category,
    }),
  })).sort((a,b) => b.score - a.score);
  return { status: result.status, candidates };
}

export async function articleProduct(
  args: ProductArgs,
  open: boolean,
  context: ActionContext,
  canNavigate: () => boolean,
): Promise<ActionResult> {
  const route = useRouteStore.getState().route?.id;
  const article = currentArticle();
  if ((args.page && args.page !== article?.page) ||
      (args.postId && args.postId !== article?.postId)) return changed();
  if (open && !canNavigate()) return {status:'failed',message:'HPOI 页面未启用。'};
  let itemId = args.itemId ?? article?.currentItemId;
  if (!itemId && !article)
    return {status:'failed',message:'请打开 fig-memo 或 Moeyo 文章详情，或提供 HPOI 词条 ID。'};
  if (!itemId && article?.loading)
    return {status:'failed',message:'文章详情还在加载，请稍后查询。'};
  const isCurrent = () => {
    const latest = currentArticle();
    return context.active() && route === useRouteStore.getState().route?.id &&
      latest?.postId === article?.postId && latest?.currentItemId === article?.currentItemId;
  };
  await context.progress('running');
  if (!isCurrent()) return changed();
  if (!itemId && article) {
    const search = await searchArticle(article);
    if (!isCurrent()) return changed();
    if (search.status === 'upstream_error')
      return {status:'failed',message:'HPOI 搜索服务不可用，无法确认候选。'};
    const [only] = search.candidates;
    if (search.candidates.length !== 1 || only.evidence.name !== 'exact' ||
        only.evidence.company !== 'match' || only.evidence.scale === 'different' ||
        only.evidence.edition === 'different' || only.evidence.category === 'other') {
      return {status:'done',data:{ article, ...search }};
    }
    itemId = only.itemId;
  }
  if (!itemId) return {status:'failed',message:'缺少 HPOI 词条 ID。'};
  const product = await productDetails(itemId).catch(() => null);
  if (!isCurrent()) return changed();
  if (!product) return {status:'failed',message:'读取 HPOI 词条详情失败。'};
  const data = {article, product};
  if (!open) return {status:'done',data};
  if (!canNavigate()) return {status:'failed',message:'HPOI 页面未启用。'};
  const origin = article ? {page:article.page,postId:article.postId} : undefined;
  const router = useRouteStore.getState();
  if (args.companyId !== undefined) {
    const maker = product.makers.find(m => m.id === args.companyId);
    if (!maker) return {status:'conflict',message:'词条的制作厂商与目标不符，请核对候选。',data};
    router.openHpoiCompany(maker, origin);
    return {status:'done',data:{navigation:'requested',itemId,company:maker}};
  }
  router.openArticle('intel',String(itemId),origin);
  return {status:'done',data:{navigation:'requested',itemId}};
}

export async function companyProducts(
  companyId: number,
  limit: number,
  context: ActionContext,
): Promise<ActionResult> {
  await context.progress('running');
  const denied = {status:'denied',message:'实时访问已关闭。'} as const;
  if (!context.active()) return denied;
  const filterId = await resolveCompanyFilterId(companyId,{strict:true}).catch(()=>null);
  if (!context.active()) return denied;
  if (!filterId) return {status:'failed',message:'无法核实 HPOI 厂商筛选 ID。'};
  const cards = await fetchCompanyProducts(filterId,{order:'add',page:1,pageSize:limit}).catch(()=>null);
  if (!cards) return {status:'failed',message:'读取厂商近期商品失败。'};
  const ids = [...new Set(cards.map(card=>Number(card.itemId)))].slice(0,limit);
  if (ids.some(id=>!Number.isSafeInteger(id) || id<=0))
    return {status:'failed',message:'HPOI 厂商商品 ID 无效。'};
  const products = [];
  const failedItemIds: number[] = [];
  const unverifiedItemIds: number[] = [];
  // Bound concurrent requests and stop issuing work if access is revoked.
  for (let i=0; i<ids.length; i+=2) {
    if (!context.active()) return denied;
    const batch = ids.slice(i,i+2);
    const results = await Promise.all(batch.map(id=>productDetails(id).catch(()=>null)));
    for (const [index, product] of results.entries()) {
      if (!product) failedItemIds.push(batch[index]);
      else if (product.makers.some(maker=>maker.id===companyId)) products.push(product);
      else unverifiedItemIds.push(product.itemId);
    }
  }
  if (!context.active()) return denied;
  const data = { companyId, order:'add', checked:ids.length, products, failedItemIds, unverifiedItemIds };
  if (ids.length && failedItemIds.length === ids.length)
    return {status:'failed',message:'厂商商品详情均读取失败。',data};
  return {status:'done',data};
}
