import { App, Button } from 'antd';
import { useEffect, useState } from 'react';
import {
  readHpoiProposal,
  sendHpoiCorrection,
  writeHpoiReview,
} from '../../services/agent-tasks';
import type {
  HpoiProposal,
  HpoiReviewStatus,
} from '../../services/agent-tasks';
import { readFigmemoHpoiState } from '../../services/figmemo';
import {
  fetchHpoiItemById,
  hpoiDetailUrl,
  parseFigmemoFields,
  searchHpoiWeb,
} from '../../services/hpoi';
import type { HpoiMatch } from '../../services/hpoi';
import { useSettingsStore } from '../../stores/settings';
import { HpoiMatchPreview } from './HpoiMatchPreview';

interface PendingReview {
  id: string;
  previousItemId: number | null;
}

function restoreReview(key: string): PendingReview | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (
      saved &&
      typeof saved.id === 'string' &&
      /^[A-Za-z0-9_-]{21}$/.test(saved.id) &&
      (saved.previousItemId === null ||
        Number.isSafeInteger(saved.previousItemId))
    )
      return saved;
  } catch {
    // Settings or local storage may be unavailable in browser previews.
  }
  return null;
}

interface Props {
  directory: string;
  article: { postId: string; title: string; link: string; hpoi?: HpoiMatch };
  contentHtml?: string;
  onApply: (
    match: HpoiMatch,
    previousItemId: number | null,
  ) => Promise<boolean>;
}

function Review({ directory, article, contentHtml, onApply }: Props) {
  const { message } = App.useApp();
  const key = `p-spider.hpoi-agent:${directory}:${article.postId}`;
  const [pending, setPending] = useState(() => restoreReview(key));
  const [proposal, setProposal] = useState<HpoiProposal>();
  const [preview, setPreview] = useState<{
    match: HpoiMatch;
    expectedItemId: number | null;
  }>();
  const [observed, setObserved] = useState<{ currentItemId: number | null }>();
  const [busy, setBusy] = useState(false);
  const shownItemId = article.hpoi?.itemId ?? null;
  const currentItemId = observed ? observed.currentItemId : shownItemId;
  const applied = proposal && proposal.itemId === currentItemId;
  const outdated = Boolean(
    pending && !applied && pending.previousItemId !== currentItemId,
  );

  const remember = (next: PendingReview | null) => {
    setPending(next);
    setProposal(undefined);
    setPreview(undefined);
    setObserved(undefined);
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      // Current review stays available for the life of the panel.
    }
  };

  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result =
          proposal ?? (await readHpoiProposal(directory, pending.id));
        if (cancelled) return;
        if (result) {
          const current =
            (await readFigmemoHpoiState(article.postId)).hpoi?.itemId ?? null;
          if (cancelled) return;
          if (!proposal) setProposal(result);
          setObserved({ currentItemId: current });
          const status: HpoiReviewStatus =
            current === result.itemId
              ? 'applied'
              : current === pending.previousItemId
                ? 'awaiting_user_review'
                : 'conflict';
          await writeHpoiReview(directory, pending.id, status, current);
          return;
        }
      } catch {
        // Keep the pending review available while the local store is temporarily busy.
      }
      if (!cancelled) timer = setTimeout(poll, 1800);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [article.postId, directory, pending, proposal, shownItemId]);

  const send = async () => {
    setBusy(true);
    try {
      const product = parseFigmemoFields(article.title, contentHtml);
      const keyword = [product.product, product.maker]
        .filter(Boolean)
        .join(' ');
      const results = keyword
        ? await searchHpoiWeb(keyword, 8).catch(() => [])
        : [];
      const { hpoi: match } = await readFigmemoHpoiState(article.postId);
      const previousItemId = match?.itemId ?? null;
      const id = await sendHpoiCorrection(directory, {
        article: {
          id: article.postId,
          title: article.title,
          url: article.link,
        },
        product,
        expectedItemId: previousItemId,
        currentMatch: match
          ? {
              itemId: match.itemId,
              name: match.nameCN,
              company: match.companyName,
            }
          : null,
        candidates: results
          .filter((item) => item.itemId !== match?.itemId)
          .map((item) => ({
            itemId: item.itemId,
            name: item.nameCN || item.name || '',
            company: item.companyName,
          })),
      });
      remember({ id, previousItemId });
      message.success('已提交 HPOI 校正任务');
    } catch {
      message.error('无法发送校正任务，请检查智能体收件目录');
    } finally {
      setBusy(false);
    }
  };

  const loadPreview = async () => {
    if (!proposal) return;
    setBusy(true);
    try {
      const match = await fetchHpoiItemById(proposal.itemId);
      const { hpoi } = await readFigmemoHpoiState(article.postId);
      const expectedItemId = hpoi?.itemId ?? null;
      setObserved({ currentItemId: expectedItemId });
      setPreview({ match, expectedItemId });
    } catch {
      message.error('无法读取建议的 HPOI 词条');
    } finally {
      setBusy(false);
    }
  };

  const receipt = async (status: HpoiReviewStatus, itemId: number | null) => {
    if (!pending) return;
    try {
      await writeHpoiReview(directory, pending.id, status, itemId);
    } catch {
      message.warning('无法同步智能体任务状态');
    }
  };

  return (
    <div className="mt-3 border-t border-app-border-1 pt-2 text-xs text-app-text-4">
      {!pending ? (
        <Button size="small" onClick={send} loading={busy}>
          请智能体找词条
        </Button>
      ) : applied ? (
        <p>当前文章已关联到建议词条 #{proposal.itemId}。</p>
      ) : !proposal ? (
        <p>已提交。可以在智能体里说「帮我校正刚发的 HPOI 词条」。</p>
      ) : (
        <>
          {preview ? (
            <HpoiMatchPreview match={preview.match} />
          ) : (
            <a
              href={hpoiDetailUrl(proposal.itemId)}
              target="_blank"
              rel="noreferrer"
            >
              建议词条 #{proposal.itemId}
            </a>
          )}
          {outdated && (
            <p className="mt-1">
              提交后关联已变化，当前为{' '}
              {currentItemId === null ? '未关联' : `#${currentItemId}`}
              。可以按当前关联重新核对建议。
            </p>
          )}
          <p className="mt-1 whitespace-pre-wrap break-words">
            {proposal.reason}
          </p>
          {preview && preview.expectedItemId === currentItemId ? (
            <Button
              type="primary"
              size="small"
              loading={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  if (await onApply(preview.match, preview.expectedItemId)) {
                    await receipt('applied', preview.match.itemId);
                    remember(null);
                    message.success(`已关联 HPOI：${preview.match.nameCN}`);
                  } else {
                    const actual =
                      (await readFigmemoHpoiState(article.postId)).hpoi
                        ?.itemId ?? null;
                    setObserved({ currentItemId: actual });
                    setPreview(undefined);
                    if (actual !== preview.expectedItemId) {
                      await receipt(
                        actual === preview.match.itemId
                          ? 'applied'
                          : 'conflict',
                        actual,
                      );
                      message.warning('当前关联已变化，请重新核对词条');
                    }
                  }
                } catch {
                  message.error('无法读取当前 HPOI 关联');
                } finally {
                  setBusy(false);
                }
              }}
            >
              确认关联
            </Button>
          ) : (
            <Button size="small" onClick={loadPreview} loading={busy}>
              {outdated ? '按当前关联核对' : '核对词条'}
            </Button>
          )}
        </>
      )}
      {pending && (
        <Button
          size="small"
          type="text"
          disabled={busy}
          onClick={async () => {
            if (!applied) await receipt('dismissed', currentItemId);
            remember(null);
          }}
        >
          关闭建议
        </Button>
      )}
    </div>
  );
}

export function HpoiAgentReview(props: Omit<Props, 'directory'>) {
  const directory = useSettingsStore((state) => state.agentSnapshot?.directory);
  if (!directory) return null;
  return (
    <Review
      key={JSON.stringify([directory, props.article.postId])}
      directory={directory}
      {...props}
    />
  );
}
