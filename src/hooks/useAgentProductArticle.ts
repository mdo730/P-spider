import { useMemo } from 'react';
import type { FigmemoProductInfo, HpoiMatch } from '../services/hpoi';
import { readAgentSnapshotContext, useAgentSnapshotContext } from './useAgentSnapshotContext';

type Source = 'figmemo' | 'moeyo';

interface Article {
  postId: string;
  title: string;
  link: string;
  hpoi?: HpoiMatch;
}

interface ArticleSelection {
  id: string;
  title: string;
  url: string;
  product: FigmemoProductInfo;
  hpoi?: { id: number; name: string };
}

// Both article pages expose only the selected product, never the HTML or library paths.
export function useAgentProductArticle(
  source: Source,
  article: Article | null,
  loading: boolean,
  html: string | undefined,
  parse: (title: string, html?: string) => FigmemoProductInfo,
) {
  const selected = useMemo<ArticleSelection | undefined>(() => {
    if (!article) return;
    const { postId, title, link, hpoi } = article;
    return {
      id: postId,
      title,
      url: link,
      product: parse(title, html),
      hpoi: hpoi ? { id: hpoi.itemId, name: hpoi.nameCN } : undefined,
    };
  }, [article, html, parse]);
  useAgentSnapshotContext(source, 'article', {
    view: selected ? 'detail' : 'list',
    loading,
    selected,
  });
}

export function readProductArticle(page?: string) {
  if (page !== 'figmemo' && page !== 'moeyo') return;
  const article = readAgentSnapshotContext(page).article;
  const selected = article?.selected as ArticleSelection | undefined;
  if (!selected) return;
  return {
    page,
    postId: selected.id,
    title: selected.title,
    product: selected.product,
    currentItemId: selected.hpoi?.id ?? null,
    loading: article.loading === true,
  };
}
