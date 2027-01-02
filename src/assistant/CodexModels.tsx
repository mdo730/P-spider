import { DownOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api';
import { Dropdown } from 'antd';
import { useEffect, useState } from 'react';
import type { ModelChoice } from './providers';

interface Model {
  model: string;
  name: string;
  efforts: string[];
}

const key = 'p-spider.assistant.codex.v1';
const initial: ModelChoice = { model: 'gpt-6.2-sol', effort: 'low' };
const effortNames: Record<string, string> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极致',
  persistent: '持续',
};

function readChoice(): ModelChoice {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (typeof value?.model === 'string' && typeof value?.effort === 'string') {
      return { model: value.model, effort: value.effort };
    }
  } catch {
    /* Storage may be unavailable in a temporary webview. */
  }
  return initial;
}

export function useCodexModels(enabled: boolean) {
  const [selection, setSelection] = useState(readChoice);
  const [models, setModels] = useState<Model[]>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    setModels(undefined);
    setError('');
    if (!enabled) return;
    let current = true;
    void invoke<Model[]>('codex_models')
      .then((list) => {
        if (!Array.isArray(list) || !list.length) throw new Error();
        if (current) setModels(list);
      })
      .catch((err) => {
        if (!current) return;
        setError(
          typeof err === 'string' && err.startsWith('请先在本机')
            ? err
            : '无法读取 Codex 模型',
        );
      });
    return () => {
      current = false;
    };
  }, [enabled, revision]);

  const select = (next: ModelChoice) => {
    setSelection(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Keep the in-memory selection. */
    }
  };
  const selected = models?.find((item) => item.model === selection.model);
  const choice =
    enabled && selected?.efforts.includes(selection.effort)
      ? selection
      : undefined;
  const warning =
    error ||
    (models && !choice
      ? selected
        ? '请选择可用的推理强度'
        : selection.model + ' 不可用，请选择其他模型'
      : '');
  return {
    models,
    selected,
    choice,
    warning,
    select,
    retry: () => setRevision((n) => n + 1),
  };
}

const buttonClass =
  'flex min-w-0 items-center gap-1 text-xs text-app-text-3 hover:text-ant-color-primary disabled:opacity-60';

export function CodexModels({
  catalog,
  busy,
}: {
  catalog: ReturnType<typeof useCodexModels>;
  busy: boolean;
}) {
  const { models, selected, choice, select, warning } = catalog;
  if (!models)
    return (
      <span className="text-xs text-app-text-4">
        {warning ? '模型不可用' : '读取模型…'}
      </span>
    );
  return (
    <>
      <Dropdown
        trigger={['click']}
        placement="topLeft"
        disabled={busy}
        menu={{
          selectable: true,
          selectedKeys: selected ? [selected.model] : [],
          style: { maxHeight: '45vh', overflowY: 'auto' },
          items: models.map((m) => ({ key: m.model, label: m.name })),
          onClick: ({ key: model }) => {
            if (model === selected?.model) return;
            // Changing models never silently promotes the reasoning budget.
            select({ model, effort: 'low' });
          },
        }}
      >
        <button
          type="button"
          aria-label="选择模型"
          disabled={busy}
          title={selected?.model}
          className={buttonClass}
        >
          <span className="truncate">{selected?.name ?? '选择模型'}</span>
          <DownOutlined />
        </button>
      </Dropdown>
      {selected && (
        <Dropdown
          trigger={['click']}
          placement="topLeft"
          disabled={busy}
          menu={{
            selectable: true,
            selectedKeys: choice ? [choice.effort] : [],
            items: selected.efforts.map((effort) => ({
              key: effort,
              label: effortNames[effort] ?? effort,
            })),
            onClick: ({ key: effort }) =>
              select({ model: selected.model, effort }),
          }}
        >
          <button
            type="button"
            aria-label="推理强度"
            title="推理强度"
            disabled={busy}
            className={buttonClass + ' shrink-0'}
          >
            {choice ? effortNames[choice.effort] ?? choice.effort : '强度'}
            <DownOutlined />
          </button>
        </Dropdown>
      )}
    </>
  );
}
