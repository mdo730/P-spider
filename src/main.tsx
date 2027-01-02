import ReactDOM from 'react-dom/client';
import './css/preflight.css';
import './css/base.css';
import dayjs from 'dayjs';
import duration from 'dayjs/plugin/duration';
import 'dayjs/locale/zh-cn';
import './utils/log';
import { Logger } from './utils/log';
import { getCurrent } from '@tauri-apps/api/window';
import { ConfigProvider } from 'antd';
import { ANTD_THEME } from './constants/antd-theme';

dayjs.extend(duration);
dayjs.locale('zh-cn');

function bootstrapLogger() {
  window.log = new Logger();

  window.addEventListener('error', (ev) => {
    log.error('Window error', {
      error: ev.error,
      message: ev.message,
      filename: ev.filename,
    });
  });

  window.addEventListener('unhandledrejection', (ev) => {
    log.error('Unhandled rejection', {
      promise: ev.promise,
      reason: ev.reason,
    });
  });
}

/**
 * 屏蔽 WebView 原生右键菜单（桌面应用不需要「后退/刷新/另存图片」这类菜单）。
 */
function blockNativeContextMenu() {
  window.addEventListener('contextmenu', (event) => {
    const target = event.target as HTMLElement | null;
    if (
      target?.closest(
        'input, textarea, [contenteditable="true"], .ant-image-preview-img',
      )
    )
      return;
    event.preventDefault();
  });
}

/** 当前窗口 label（非 Tauri 环境返回 null） */
function currentWindowLabel(): string | null {
  try {
    return getCurrent().label;
  } catch {
    return null;
  }
}

/**
 * 桌面宠物窗（label='pet'）：**只加载宠物模块**。
 * 绝不 import 主应用/业务 store，避免第二套 store 实例和主窗口抢写同一批 JSON。
 */
function bootstrapPetWindow() {
  log.info('Bootstrap pet window');
  void import('./pet/desktop/PetDesktop').then(({ PetDesktop }) => {
    ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
      <ConfigProvider theme={ANTD_THEME} autoInsertSpaceInButton={false}>
        <div className="w-screen h-screen">
          <PetDesktop />
        </div>
      </ConfigProvider>,
    );
  });
}

/**
 * 主窗口：初始化业务副作用（后台任务 / 活跃度桥接）后再渲染主应用。
 * 全部动态 import，确保**只有主窗口**会实例化这些 store。
 */
async function renderMainApp(): Promise<void> {
  await import('./stores/download-history');
  const { useSubscriptionStore } = await import('./stores/subscription');
  const { useAppStateStore } = await import('./stores/app-state');
  await Promise.all([
    restoreProfile(useAppStateStore.persist, 'app-state'),
    restoreProfile(useSubscriptionStore.persist, 'subscriptions'),
  ]);
  await import('./stores/figmemo');
  await import('./stores/moeyo');
  await import('./pet/activity-bridge');
  // 预启动本地媒体代理：主页/预览等处的远程图片经它走应用代理（内置代理也能生效）
  const { ensureMediaProxy } = await import('./utils/media-proxy');
  ensureMediaProxy();
  const { App } = await import('./App');
  log.info('Bootstrap view');
  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <App />,
  );
}

/**
 * 资源管理器右键：`P-Spider.exe --image-search "<图片路径>"`
 */
async function handleImageSearchArg(): Promise<boolean> {
  if (!('__TAURI__' in window || '__TAURI_INTERNALS__' in window)) return false;
  const { invoke } = await import('@tauri-apps/api');
  let path: string | null = null;
  try {
    path = await invoke<string | null>('take_image_search_arg');
  } catch {
    return false;
  }
  if (!path) return false;
  try {
    const { reverseSearch, bestOpenUrl } = await import(
      './services/image-search'
    );
    const { useSettingsStore } = await import('./stores/settings');
    const { openUrlForeground } = await import('./utils/shell');
    const engine =
      useSettingsStore.getState().imageSearch?.engine || 'google_lens';
    const r = await reverseSearch(path, engine);
    const url = bestOpenUrl(r);
    if (url) await openUrlForeground(url);
  } catch (err) {
    log.error('以图搜图（右键）失败', err);
  }
  try {
    await invoke('quit_app');
  } catch {
    // ignore
  }
  return true;
}

/** 启动时按设置同步资源管理器右键注册（仅主窗口） */
async function ensureExplorerMenu(): Promise<void> {
  if (!('__TAURI__' in window || '__TAURI_INTERNALS__' in window)) return;
  const { invoke } = await import('@tauri-apps/api');
  const { useSettingsStore } = await import('./stores/settings');
  const enabled =
    useSettingsStore.getState().imageSearch?.explorerMenu !== false;
  try {
    await invoke('set_image_search_explorer_menu', { enabled });
  } catch (err) {
    log.warn('同步资源管理器右键失败', err);
  }
}

// 明确等待旧档案加载，避免启动阶段的代理检测、引导和订阅轮询写入默认值。
// Zustand 的 rehydrate 在读取失败时也会返回，需同时检查 hasHydrated。
async function restoreProfile(
  persist: { rehydrate: () => void | Promise<void>; hasHydrated: () => boolean },
  name: string,
) {
  await persist.rehydrate();
  if (!persist.hasHydrated() && ('__TAURI__' in window || '__TAURI_INTERNALS__' in window)) {
    throw new Error('无法加载 ' + name + '.json，请检查文件和目录权限后重启。');
  }
}

async function bootstrap() {
  bootstrapLogger();
  blockNativeContextMenu();

  if (currentWindowLabel() === 'pet') {
    bootstrapPetWindow();
    return;
  }

  log.info(`App bootstrap, version=${PACKAGE_JSON_VERSION}`);
  const { useSettingsStore } = await import('./stores/settings');
  await restoreProfile(useSettingsStore.persist, 'settings');
  await ensureExplorerMenu();
  if (await handleImageSearchArg()) return;
  await renderMainApp();

  // 日志保留：只留最近 1 天、总量封顶 300MB（超出删最旧）
  if ('__TAURI__' in window || '__TAURI_INTERNALS__' in window) {
    void import('@tauri-apps/api').then(({ invoke }) =>
      invoke('cleanup_logs', { days: 1, capMb: 300 }).catch(() => undefined),
    );
  }

  // 若已解锁且启用桌面宠物，随软件启动显示
  window.setTimeout(async () => {
    const { useAppStateStore } = await import('./stores/app-state');
    const { openPetWindow } = await import('./pet');
    const s = useAppStateStore.getState();
    if (s.petUnlocked && s.petEnabled) openPetWindow();
  }, 1500);
}

bootstrap().catch((error) => {
  log.error('Bootstrap failed', error);
  const root = document.getElementById('root');
  if (root) root.textContent = '启动失败。' + (error instanceof Error ? error.message : '请检查应用日志。');
});
