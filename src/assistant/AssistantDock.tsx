import {
  ArrowUpOutlined,
  CloseOutlined,
  DownOutlined,
  PlusOutlined,
  StopOutlined,
} from '@ant-design/icons';
import { Drawer, Dropdown } from 'antd';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import icon from './icon.png';
import { useSettingsStore } from '../stores/settings';
import { useAgentImageStore } from '../stores/agent-image';
import { clients, detectClients, type DshProfile } from './providers';
import { useAssistantSession } from './useAssistantSession';
import { CodexModels, useCodexModels } from './CodexModels';
import './dock.css';

const splitView = window.matchMedia('(min-width: 1200px)');
const operations: Record<string, string> = {
  get_mcp_runtime_info: '检查 MCP 连接',
  get_app_guide: '查阅使用指南',
  get_live_context: '读取当前页面',
  remember_note: '记下想法',
  search_memories: '查找记忆',
  forget_memory: '删除记忆',
  get_activity_stats: '统计图片和下载',
  rank_timeline_posts: '查询时间流排行',
  list_subscriptions: '查询订阅',
  list_downloads: '查询下载',
  open_page: '打开页面',
  test_proxy: '测试代理',
  diagnose_pawchive_download: '诊断下载',
  retry_download: '重试下载',
  recheck_subscription: '检查订阅',
  get_action_status: '核对操作结果',
  search_hpoi: '搜索 HPOI',
  get_hpoi_product: '核实 HPOI 商品',
  open_hpoi: '打开 HPOI 页面',
  list_hpoi_company_products: '查询厂商近期商品',
  get_figmemo_hpoi_candidates: '查找 HPOI 候选',
  set_figmemo_hpoi_match: '更正 HPOI 关联',
  list_library_author_folders: '查询本地库',
  find_library_duplicate_authors: '查找重复作者',
  plan_library_file_duplicates: '预览重复文件',
  recycle_library_duplicate_files: '回收重复文件',
  plan_library_author_merge: '预览目录合并',
  apply_library_author_merge: '合并目录',
  get_library_download_route: '查询下载目录',
  copy_library_folder: '复制目录',
  move_library_folder: '移动目录',
  trash_library_folder: '回收目录',
  list_agent_tasks: '查看任务',
  read_agent_task: '读取任务',
  propose_hpoi_match: '提交匹配建议',
  save_image_memory: '保存图片想法',
  search_image_memories: '查找图片想法',
  list_snapshots: '查找历史快照',
  read_snapshot: '读取历史快照',
};
const iconButton =
  'grid h-8 w-8 place-items-center rounded-lg text-app-text-4 hover:bg-app-hover hover:text-app-text-1';

const profileKey = 'p-spider.assistant.dsh.v1';
const profileNames = { acp: '默认 ACP', ark: '桌面 ARK' };

function readDshProfile(): DshProfile {
  try {
    if (localStorage.getItem(profileKey) === 'ark') return 'ark';
  } catch {
    // A temporary webview can disable local storage.
  }
  return 'acp';
}

export function AssistantDock() {
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(splitView.matches);
  const [menu, setMenu] = useState(false);
  const [commands, setCommands] = useState<string[] | null>();
  const [provider, setProvider] = useState(clients[0]);
  const [dshProfile, setDshProfile] = useState(readDshProfile);
  const isCodex = provider.id === 'codex';
  const reference = useAgentImageStore((s) => s.reference);
  const access = useSettingsStore((s) => s.assistantAccess);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (open) setOpened(true);
  }, [open]);
  const catalog = useCodexModels(opened && isCodex && access !== undefined);
  const { turns, draft, setDraft, busy, submit, stop, reset, tool } =
    useAssistantSession(provider, catalog.choice, dshProfile);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const chatOnly = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const resize = () => setWide(splitView.matches);
    splitView.addEventListener('change', resize);
    return () => splitView.removeEventListener('change', resize);
  }, []);

  useEffect(() => {
    if (!menu) return;
    let current = true;
    setCommands(undefined);
    void detectClients().then((result) => {
      if (current) setCommands(result);
    });
    return () => {
      current = false;
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (open && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [open, wide, turns, tool]);

  useEffect(() => {
    if (open) (input.current ?? chatOnly.current)?.focus();
  }, [open, wide, access]);

  useEffect(() => {
    if (!reference || reference !== useAgentImageStore.getState().reference)
      return;
    useAgentImageStore.setState({ reference: undefined });
    setDraft(
      (draft) =>
        (draft && !draft.endsWith('\n') ? draft + '\n' : draft) +
        reference.text +
        '\n',
    );
    setMenu(false);
    setOpen(true);
    input.current?.focus();
  }, [reference, setDraft]);

  const close = () => {
    setMenu(false);
    setOpen(false);
    trigger.current?.focus();
  };

  const focusInput = () => (input.current ?? chatOnly.current)?.focus();
  const selectProfile = (key: string) => {
    if (busy || key === dshProfile || (key !== 'acp' && key !== 'ark')) return;
    reset(true);
    setDshProfile(key);
    try {
      localStorage.setItem(profileKey, key);
    } catch {
      // Keep the selection for this window.
    }
    focusInput();
  };
  const decide = (assistantAccess: boolean) =>
    useSettingsStore.setState({ assistantAccess });
  const panel = (
    <section
      id="pspider-assistant"
      aria-label="P-Spider 助手"
      className="flex h-full flex-col bg-app-surface text-sm text-app-text-1"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          if (menu) setMenu(false);
          else close();
        }
      }}
    >
      <header className="flex h-16 shrink-0 items-center gap-1 border-b border-app-border-2 px-4">
        <img src={icon} alt="" className="bg-white mr-1 h-8 w-8 rounded-full" />
        <h2 className="grow font-semibold">助手</h2>
        {access !== undefined && (
          <button
            type="button"
            title="新对话"
            aria-label="新对话"
            className={iconButton}
            onClick={() => {
              reset();
              focusInput();
            }}
          >
            <PlusOutlined />
          </button>
        )}
        <button
          type="button"
          title="关闭助手"
          aria-label="关闭助手"
          className={iconButton}
          onClick={close}
        >
          <CloseOutlined />
        </button>
      </header>

      {access === undefined ? (
        <div
          role="dialog"
          aria-labelledby="assistant-consent"
          className="flex grow flex-col justify-center gap-4 px-6"
        >
          <h3 id="assistant-consent" className="text-lg font-semibold">
            允许助手访问 P-Spider 吗？
          </h3>
          <p className="leading-relaxed text-app-text-3">
            允许后，助手可通过 MCP
            查看订阅、下载和本地库，按现有权限执行操作。查询结果会发给所选模型。助手会在本地记下你表达的想法与偏好，供已授权的客户端查阅。
          </p>
          <p className="text-xs text-app-text-4">
            记住本次选择，可在设置 → 常规 → 智能体中更改。
          </p>
          <div className="flex gap-3">
            <button
              type="button"
              className="rounded-lg bg-ant-color-primary px-5 py-2 text-white"
              onClick={() => decide(true)}
            >
              允许
            </button>
            <button
              type="button"
              className="rounded-lg bg-app-surface-2 px-5 py-2"
              ref={chatOnly}
              onClick={() => decide(false)}
            >
              仅聊天
            </button>
          </div>
        </div>
      ) : (
        <>
          <div
            ref={log}
            role="log"
            aria-label="助手对话"
            className="min-h-0 grow overflow-y-auto px-5 py-5"
          >
            {!turns.length && (
              <div className="flex min-h-full flex-col justify-center gap-2">
                <h3 className="text-lg font-semibold">
                  和 {provider.name} 对话
                </h3>
                <p className="text-app-text-3 leading-relaxed">
                  {access
                    ? '试试问「哪些订阅最近检查失败了？」'
                    : '仅聊天，无法读取应用数据。'}
                </p>
              </div>
            )}
            {turns.map((turn, index) => (
              <div
                key={index}
                className="mb-6 space-y-3 whitespace-pre-wrap break-words leading-relaxed last:mb-0"
              >
                {turn.newContext && (
                  <p className="text-center text-xs text-app-text-4">新会话</p>
                )}
                <p className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-sm bg-app-surface-2 px-4 py-2">
                  {turn.question}
                </p>
                <div className="flex items-start gap-2">
                  <img
                    src={icon}
                    alt=""
                    className="bg-white h-6 w-6 rounded-full"
                  />
                  <div className="min-w-0 select-text">
                    {turn.answer ||
                      (!turn.notice &&
                        !(tool && index === turns.length - 1) &&
                        '等待回复…')}
                    {tool && index === turns.length - 1 && (
                      <p role="status" className="text-xs text-app-text-3">
                        {tool === 'awaiting_confirmation'
                          ? '请在 P-Spider 弹窗中确认或取消'
                          : '正在' +
                            (operations[tool] ?? '调用 P-Spider MCP') +
                            '…'}
                      </p>
                    )}
                    {turn.notice && (
                      <p className="text-app-text-4">{turn.notice}</p>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {isCodex && catalog.warning && (
            <div role="status" className="mx-5 mb-2 text-xs text-app-text-3">
              {catalog.warning}
              <button
                type="button"
                onClick={catalog.retry}
                className="ml-2 text-ant-color-primary"
              >
                重试
              </button>
            </div>
          )}
          <div className="m-4 mt-0 rounded-2xl border border-app-border-3 p-3 focus-within:border-ant-color-primary">
            <textarea
              ref={input}
              rows={2}
              aria-label="助手输入"
              placeholder="输入消息…"
              className="block w-full resize-none bg-transparent leading-relaxed outline-none placeholder:text-app-text-4"
              value={draft}
              onFocus={() => setMenu(false)}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') event.stopPropagation();
                if (
                  event.key !== 'Enter' ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                )
                  return;
                event.preventDefault();
                void submit();
              }}
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <Dropdown
                open={menu}
                onOpenChange={setMenu}
                trigger={['click']}
                placement="topLeft"
                align={{ offset: [0, -80] }}
                menu={{
                  selectable: true,
                  selectedKeys: [provider.id],
                  onClick: ({ key }) => {
                    setMenu(false);
                    if (key !== provider.id) {
                      reset(true);
                      setProvider(
                        clients.find((client) => client.id === key) ??
                          clients[0],
                      );
                    }
                    focusInput();
                  },
                  items: clients.map((client) => {
                    const detected = commands?.includes(client.id);
                    const status =
                      commands === undefined
                        ? '检测中…'
                        : commands === null
                          ? '无法检测'
                          : detected
                            ? ''
                            : '未检测到';
                    return {
                      key: client.id,
                      disabled: busy || !detected,
                      label: (
                        <span className="flex w-36 items-center justify-between">
                          {client.name}
                          <span className="text-xs text-app-text-4">
                            {status}
                          </span>
                        </span>
                      ),
                    };
                  }),
                }}
              >
                <button
                  type="button"
                  aria-label="选择助手"
                  aria-expanded={menu}
                  className="flex items-center gap-2 text-xs text-app-text-3 hover:text-ant-color-primary"
                >
                  {provider.name}
                  <DownOutlined />
                </button>
              </Dropdown>
              {isCodex ? (
                <CodexModels catalog={catalog} busy={busy} />
              ) : (
                <Dropdown
                  trigger={['click']}
                  placement="topLeft"
                  disabled={busy}
                  menu={{
                    selectable: true,
                    selectedKeys: [dshProfile],
                    items: Object.entries(profileNames).map(([key, label]) => ({
                      key,
                      label,
                    })),
                    onClick: ({ key }) => selectProfile(key),
                  }}
                >
                  <button
                    type="button"
                    aria-label="选择 DSH 配置"
                    title="切换配置会开启新对话并保留草稿"
                    disabled={busy}
                    className="flex items-center gap-1 text-xs text-app-text-3 hover:text-ant-color-primary disabled:opacity-60"
                  >
                    {profileNames[dshProfile]}
                    <DownOutlined />
                  </button>
                </Dropdown>
              )}
              <button
                type="button"
                aria-label={busy ? '停止回复' : '发送'}
                disabled={
                  !busy && (!draft.trim() || (isCodex && !catalog.choice))
                }
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-ant-color-primary text-base text-white disabled:cursor-default disabled:bg-app-surface-3 disabled:text-app-text-4"
                onClick={() => {
                  if (busy) stop();
                  else void submit();
                  focusInput();
                }}
              >
                {busy ? <StopOutlined /> : <ArrowUpOutlined />}
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );

  return (
    <>
      <button
        ref={trigger}
        type="button"
        title="助手"
        data-guide="assistant"
        aria-label="助手"
        aria-expanded={open}
        aria-controls={open ? 'pspider-assistant' : undefined}
        onClick={() => (open ? close() : setOpen(true))}
        className="fixed top-4 right-16 z-[900] flex h-9 w-9 items-center justify-center rounded-full border-[1px] border-app-border-2 bg-app-surface text-app-text-4 shadow-sm transition-colors hover:border-ant-color-primary hover:text-ant-color-primary aria-expanded:text-ant-color-primary"
      >
        <img
          src={icon}
          alt=""
          className="bg-white h-full w-full rounded-full"
        />
      </button>
      {wide ? (
        <aside
          className="pspider-assistant-dock"
          data-open={open}
          aria-hidden={!open}
          ref={(el) => {
            el?.toggleAttribute('inert', !open);
          }}
        >
          {panel}
        </aside>
      ) : (
        <Drawer
          width="min(380px, 94vw)"
          open={open}
          onClose={close}
          afterOpenChange={(visible) => {
            if (visible) focusInput();
          }}
          closable={false}
          destroyOnClose
          styles={{ body: { padding: 0 } }}
        >
          {panel}
        </Drawer>
      )}
    </>
  );
}
