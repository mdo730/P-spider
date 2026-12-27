/* eslint-disable react/prop-types */
import { CloseCircleFilled, LoadingOutlined } from '@ant-design/icons';
import { useMount } from 'ahooks';
import {
  Button,
  Checkbox,
  ConfigProvider,
  Modal,
  App as AntApp,
  theme as antdTheme,
} from 'antd';
import zhCN from 'antd/locale/zh_CN';
import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api';
import { listen } from '@tauri-apps/api/event';
import { getCurrent } from '@tauri-apps/api/window';
import { AgentSnapshotButton } from './components/AgentSnapshotButton';
import { AgentImageDialog } from './components/AgentImageDialog';
import type { SnapshotTarget } from './services/agent-snapshot';
import { SideBar } from './components/SideBar';
import { UserGuide } from './components/UserGuide';
import { Wd14TagDialog } from './components/Wd14TagDialog';
import {
  ANTD_THEME,
  DARK_THEME_TOKENS,
  PRIMARY_COLOR_SPECTATOR,
  PRIMARY_COLOR_SPECTATOR_DARK,
} from './constants/antd-theme';
import { useBootstrap } from './hooks/useBootstrap';
import { useAgentLiveBridge } from './hooks/useAgentLiveBridge';
import { useRunBackgroundTasks } from './hooks/useRunBackgroundTasks';
import { useAppStateStore } from './stores/app-state';
import { useRouteStore } from './stores/route';
import { useSettingsStore } from './stores/settings';
import { useEffectiveTheme } from './utils/theme';

const AppInternal: React.FC = () => {
  const currentRoute = useRouteStore((state) => state.route);
  const snapshotTarget = useRef<SnapshotTarget | null>(null);
  const sidebarIconOnly = useSettingsStore((s) => s.sidebar?.iconOnly === true);
  const [closeModalVisible, setCloseModalVisible] = useState(false);
  const [rememberChoice, setRememberChoice] = useState(false);

  useMount(() => {
    log.info('Settings', useSettingsStore.getState());
    const appState = useAppStateStore.getState();
    log.info('AppStates', {
      ...appState,
      cookieString: appState.cookieString ? '******' : '[empty]',
    });
  });

  useEffect(() => {
    snapshotTarget.current = null;
  }, [currentRoute?.id]);

  // 监听窗口关闭请求（Rust 侧拦截 CloseRequested 后发来）
  useEffect(() => {
    const unlistenPromise = listen('close-requested', async () => {
      const { closeAction, rememberCloseChoice } =
        useSettingsStore.getState().app;
      // 「每次询问」或没勾「记住关闭选择」→ 一律弹询问框（可在设置里随时改回）
      if (closeAction === 'ask' || rememberCloseChoice !== true) {
        setCloseModalVisible(true);
        return;
      }
      if (closeAction === 'minimize') {
        await getCurrent().hide();
        return;
      }
      await invoke('quit_app');
    });
    return () => {
      unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  const onCloseDecision = async (action: 'minimize' | 'exit') => {
    const settings = useSettingsStore.getState();
    if (rememberChoice) {
      // 记住选择，下次直接执行
      await settings.update({
        ...settings,
        app: {
          ...settings.app,
          closeAction: action,
          rememberCloseChoice: true,
        },
      });
    }
    setCloseModalVisible(false);
    if (action === 'minimize') {
      await getCurrent().hide();
    } else {
      await invoke('quit_app');
    }
  };

  useRunBackgroundTasks();
  useAgentLiveBridge(snapshotTarget);

  return (
    <div className="bg-app-bg w-full h-full overflow-auto">
      <SideBar />
      <main
        className={`w-full overflow-auto transition-all ${
          sidebarIconOnly ? 'pl-14' : 'pl-52'
        }`}
        key={currentRoute?.id}
        aria-label={currentRoute?.name}
        onClickCapture={(event) => {
          if (!currentRoute || !(event.target instanceof Element)) return;
          const row = event.target.closest<HTMLElement>('[data-agent-snapshot-id]');
          const id = row?.dataset.agentSnapshotId;
          snapshotTarget.current = id
            ? {
                page: currentRoute.id,
                id,
                tab: row?.closest('[role="tabpanel"]')?.getAttribute('aria-label') ?? undefined,
              }
            : null;
        }}
      >
        <div className="px-10">{currentRoute?.element}</div>
      </main>

      <UserGuide />
      {currentRoute && (
        <AgentSnapshotButton
          page={{ id: currentRoute.id, name: currentRoute.name }}
          target={snapshotTarget}
        />
      )}
      <Wd14TagDialog />
      <AgentImageDialog />

      <Modal
        title="关闭 P-Spider？"
        open={closeModalVisible}
        closable={false}
        maskClosable={false}
        footer={[
          <Button
            key="minimize"
            onClick={() => onCloseDecision('minimize')}
            type="primary"
          >
            最小化到托盘
          </Button>,
          <Button key="exit" danger onClick={() => onCloseDecision('exit')}>
            退出
          </Button>,
        ]}
      >
        <p className="mb-2">选择关闭行为：</p>
        <Checkbox
          checked={rememberChoice}
          onChange={(e) => setRememberChoice(e.target.checked)}
        >
          记住我的选择
        </Checkbox>
      </Modal>
    </div>
  );
};

export const App: React.FC = () => {
  const { ready, error } = useBootstrap();
  // 超级旁观者：主色切换为 #D76998 作常驻提醒
  const spectator = useSettingsStore((s) => s.app?.spectator === true);
  const effectiveTheme = useEffectiveTheme();
  const theme = {
    ...ANTD_THEME,
    algorithm:
      effectiveTheme === 'dark'
        ? antdTheme.darkAlgorithm
        : antdTheme.defaultAlgorithm,
    token: {
      ...ANTD_THEME.token,
      ...(effectiveTheme === 'dark' ? DARK_THEME_TOKENS : {}),
      ...(spectator
        ? {
            colorPrimary:
              effectiveTheme === 'dark'
                ? PRIMARY_COLOR_SPECTATOR_DARK
                : PRIMARY_COLOR_SPECTATOR,
          }
        : {}),
    },
  };

  return (
    <ConfigProvider theme={theme} autoInsertSpaceInButton={false} locale={zhCN}>
      <AntApp>
        <div className="css-var-r0 select-none bg-app-bg text-app-text-1 relative w-screen h-screen flex flex-col overflow-hidden">
          {!ready && (
            <div className="w-screen h-screen flex flex-col items-center justify-center">
              {!error && (
                <>
                  <LoadingOutlined className="text-5xl text-ant-color-primary" />
                  <p className="mt-4 text-xl">应用启动中，请稍候...</p>
                </>
              )}
              {error && (
                <>
                  <CloseCircleFilled className="text-5xl text-ant-color-error" />
                  <p className="mt-4 text-xl">应用启动失败，请尝试重启应用</p>
                  <p className="text-app-text-3 mt-2">{error || '未知错误'}</p>
                </>
              )}
            </div>
          )}
          {ready && <AppInternal />}
        </div>
      </AntApp>
    </ConfigProvider>
  );
};
