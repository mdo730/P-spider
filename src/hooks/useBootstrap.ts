import { getErrorMessage } from '../utils/error';
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api';
import {
  LogicalSize,
  appWindow,
  currentMonitor,
  primaryMonitor,
} from '@tauri-apps/api/window';
import { aria2 } from '../utils/aria2';
import { useAppStateStore } from '../stores/app-state';
import { useSettingsStore } from '../stores/settings';

/**
 * 按当前显示器工作区自适应窗口尺寸并居中。
 * 解决高 DPI/多屏下默认 1280x920 超出可用高度、底部被任务栏遮挡的问题。
 */
async function fitWindowToMonitor(): Promise<void> {
  const monitor = (await currentMonitor()) || (await primaryMonitor());
  if (!monitor) return;
  const scale = monitor.scaleFactor || 1;
  const workWidth = monitor.size.width / scale;
  const workHeight = monitor.size.height / scale;
  const width = Math.min(1280, Math.round(workWidth * 0.92));
  const height = Math.min(920, Math.round(workHeight * 0.85));
  await appWindow.setSize(new LogicalSize(width, height));
  await appWindow.center();
}

export function useBootstrap() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    (async () => {
      // 浏览器预览模式：非 Tauri 环境下跳过依赖 Tauri 的启动流程，方便纯前端预览 UI
      const isTauri = '__TAURI__' in window || '__TAURI_INTERNALS__' in window;
      if (!isTauri) {
        log.info('Running in browser preview mode, skip bootstrap');
        setReady(true);
        return;
      }

      interface BootConfig {
        name: string;
        fn: () => Promise<void>;
      }
      const flows: BootConfig[] = [
        {
          name: 'agent-mcp',
          async fn() {
            try {
              const { refreshInstalledAgentRuntime } = await import('../services/agent-connect');
              await refreshInstalledAgentRuntime();
            } catch (error) {
              log.warn('智能体 MCP 脚本更新失败', error);
            }
          },
        },
        {
          name: 'window',
          async fn() {
            // 窗口自适应失败不影响启动
            try {
              await fitWindowToMonitor();
            } catch (err) {
              log.warn('窗口自适应失败', err);
            }
          },
        },
        {
          name: 'aria',
          async fn() {
            try {
              await aria2.bootstrap();
            } catch (err) {
              log.error(err);
              throw new Error('启动 Aria 失败 ');
            }
          },
        },
        {
          name: 'autostart',
          async fn() {
            // 根据设置同步开机自启动注册表状态（失败不影响启动）
            try {
              const autoStart = useSettingsStore.getState().app.autoStart;
              await invoke('set_auto_start', { enabled: autoStart });
            } catch (err) {
              log.error('Sync autostart failed', err);
            }
          },
        },
        {
          name: 'hpoi-index',
          async fn() {
            // 首启释放安装包内置的 hpoi 索引（已存在/未内置则跳过，失败不影响启动）
            try {
              const n = await invoke<number>('install_bundled_hpoi_index');
              if (n) log.info(`内置 hpoi 索引已释放（${n} 个文件）`);
            } catch (err) {
              log.warn('内置 hpoi 索引未安装或释放失败', err);
            }
          },
        },
        {
          name: 'builtin-proxy',
          async fn() {
            // 若启用了内置代理（Clash 订阅），随启动拉起 mihomo 核心
            try {
              const { useClashStore } = await import('../stores/clash');
              await useClashStore.getState().apply();
            } catch (err) {
              log.warn('内置代理启动失败', err);
            }
          },
        },
        {
          name: 'system-proxy',
          async fn() {
            // 提前读取系统代理，保证 App 渲染后第一批请求（X 登录校验等）就能带上正确的代理地址，
            // 避免 systemProxyUrl 还是空串导致请求被当作走系统默认/直连而返回异常页面。
            try {
              const { getSystemProxy } = await import('../ipc/network');
              const url = await getSystemProxy();
              useAppStateStore.getState().setSystemProxyUrl(url || '');
            } catch (err) {
              log.warn('读取系统代理失败', err);
            }
          },
        },
        {
          name: 'failed-downloads',
          async fn() {
            // 恢复上次未成功的失败下载任务，并开启后台自动重试（失败不影响启动）
            try {
              const { loadPersistedFailedTasks } = await import(
                '../stores/download'
              );
              await loadPersistedFailedTasks();
            } catch (err) {
              log.warn('恢复失败下载任务失败', err);
            }
          },
        },
      ];

      for (const item of flows) {
        try {
          log.info(`Boot ${item.name}`);
          await item.fn();
        } catch (err: unknown) {
          log.error(`UI Boot error name=${item.name}`, err);
          setError(typeof err === 'string' ? err : getErrorMessage(err));
          return;
        }
      }

      setReady(true);
    })();
  }, []);

  return { ready, error };
}
