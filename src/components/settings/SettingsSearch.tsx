import { SearchOutlined } from '@ant-design/icons';
import { Input, type InputRef } from 'antd';
import clsx from 'clsx';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { searchSettings, type SETTINGS_INDEX } from '../../content/settings-search';
import { useSettingsUiStore } from '../../stores/settings-ui';

type Result = (typeof SETTINGS_INDEX)[number];

// 未开启的功能只定位前置选项，不代替用户启用服务或授予权限。
const prerequisites: Record<string, string[]> = {
  live: ['agent'],
  'library-permission': ['live', 'agent'],
  'hpoi-permission': ['live', 'agent'],
  actions: ['live', 'agent'],
  nodes: ['clash-options'],
  python: ['wd14'],
};

function locate(container: HTMLElement, entry: Result) {
  const section = container.querySelector<HTMLElement>(`[data-settings-section="${entry.section}"]`);
  if (!section) return;
  const find = (key: string) =>
    section.querySelector<HTMLElement>(`[data-setting="${key}"], [data-guide="settings-${key}"]`);
  const target = find(entry.target) ?? prerequisites[entry.target]?.map(find).find(Boolean) ?? section;
  const temporary = !target.hasAttribute('tabindex') && target.tabIndex < 0;
  if (temporary) target.tabIndex = -1;
  target.classList.add('settings-search-target');
  target.addEventListener(
    'blur',
    () => {
      target.classList.remove('settings-search-target');
      if (temporary) target.removeAttribute('tabindex');
    },
    { once: true },
  );
  target.focus({ preventScroll: true });
  // 只滚动正文。scrollIntoView 居中最后一项时还会滚动窗口外层，带走固定导航。
  const main = container.closest('main');
  if (main) {
    const rect = target.getBoundingClientRect();
    const inset = Math.max(12, (main.clientHeight - rect.height) / 2);
    main.scrollBy(0, rect.top - main.getBoundingClientRect().top - inset);
  }
}

export function SettingsSearch({ content }: { content: RefObject<HTMLDivElement> }) {
  const input = useRef<InputRef>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  const [pending, setPending] = useState<Result>();
  const tab = useSettingsUiStore((s) => s.tab);
  const { results, tips } = useMemo(() => searchSettings(query), [query]);
  const open = focused && !!query.trim();

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        !event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        event.key.toLowerCase() !== 'f'
      )
        return;
      if (document.querySelector('[aria-modal="true"]:not([aria-hidden="true"])')) return;
      event.preventDefault();
      input.current?.focus({ cursor: 'all' });
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  useLayoutEffect(() => {
    if (pending && content.current && tab === pending.group) {
      locate(content.current, pending);
      setPending(undefined);
    }
  }, [pending, tab, content]);

  useLayoutEffect(() => {
    if (!list.current) return;
    if (!active) list.current.scrollTop = 0;
    else list.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, query, open]);

  const select = (entry: Result) => {
    setQuery('');
    setActive(0);
    setPending(entry);
    useSettingsUiStore.getState().setTab(entry.group);
  };

  return (
    <div className="relative mb-3">
      <Input
        ref={input}
        prefix={<SearchOutlined className="text-app-text-4" />}
        placeholder="搜索设置"
        title="搜索设置 (Ctrl+F)"
        autoComplete="off"
        spellCheck={false}
        allowClear
        maxLength={100}
        value={query}
        role="combobox"
        aria-label="搜索设置"
        aria-keyshortcuts="Control+f"
        aria-autocomplete="list"
        aria-expanded={open && !!results.length}
        aria-controls={open && results.length ? 'settings-results' : undefined}
        aria-activedescendant={open && results[active] ? 'setting-option-' + active : undefined}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape' && query) {
            e.preventDefault();
            e.stopPropagation();
            setQuery('');
            setActive(0);
          } else if (open && results.length) {
            if (e.key === 'Enter') {
              e.preventDefault();
              select(results[active]);
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const delta = e.key === 'ArrowDown' ? 1 : -1;
              setActive((i) => (i + delta + results.length) % results.length);
            }
          }
        }}
      />
      {open && (
        <div
          ref={list}
          className="absolute left-0 top-full mt-1 max-h-[50vh] w-[23rem] max-w-[calc(100vw-17rem)] overflow-y-auto overscroll-contain rounded-lg border border-app-border-2 bg-app-surface p-1 shadow-lg"
          onMouseDown={(e) => e.preventDefault()}
        >
          <div role="status" className="space-y-1 px-2 py-1.5 text-xs leading-5 text-app-text-3">
            {tips.map((tip) => (
              <p key={tip}>{tip}</p>
            ))}
            {results.length ? (
              <p>{results.length} 项 · ↑↓ 选择 · Enter 定位 · Esc 清空</p>
            ) : (
              !tips.length && <p>未找到设置。试试「保存路径」「代理」或「备份」。</p>
            )}
          </div>
          {!!results.length && (
            <div id="settings-results" role="listbox" aria-label="匹配的设置">
              {results.map((entry, i) => (
                <div
                  key={entry.section + entry.title}
                  role="option"
                  id={'setting-option-' + i}
                  aria-selected={active === i}
                  onClick={() => select(entry)}
                  className={clsx(
                    'cursor-pointer rounded-md px-2 py-2 text-sm text-app-text-1',
                    active === i ? 'bg-ant-color-primary-bg' : 'hover:bg-app-hover',
                  )}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                    <span className="font-medium">{entry.title}</span>
                    <span className="text-xs text-app-text-4">{entry.path}</span>
                  </div>
                  <div className="mt-1 text-xs leading-4 text-app-text-3">{entry.description}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
