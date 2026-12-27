import type { FigmemoProductInfo, HpoiMatch } from './hpoi';

export interface AgentFigmemoTarget {
  postId: string;
  title: string;
  url: string;
  product: FigmemoProductInfo;
  readMatch: () => Promise<HpoiMatch | undefined>;
  saveMatch: (
    match: HpoiMatch,
    expectedItemId: number | null,
    canWrite: () => boolean,
  ) => Promise<boolean>;
}

let target: AgentFigmemoTarget | undefined;

/** The mounted article provides only its typed match operation. */
export function registerAgentFigmemoTarget(article: AgentFigmemoTarget) {
  target = article;
  return () => {
    if (target === article) target = undefined;
  };
}

export function getAgentFigmemoTarget(postId?: string) {
  if (!postId || target?.postId === postId) return target;
}
