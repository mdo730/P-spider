import { path } from '@tauri-apps/api';
import * as R from 'ramda';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
} from '../constants/settings';
import { Settings } from '../interfaces/Settings';
import { createTauriFileStorage } from './persist/tauri-file-storage';

export interface SettingsStore extends Settings {
  update: (settings: Settings) => void;
  updateOne: <T>(name: string, key: string, value: T) => Promise<void>;
}

export const useSettingsStore = create(
  persist<SettingsStore>(
    (set, get) => ({
      ...DEFAULT_SETTINGS,
      update: (settings) => {
        set(settings);
      },
      updateOne: async (name, key, value) => {
        const store = get();
        const newSettings = R.assocPath([name, key], value)(store) as Settings;
        store.update(newSettings);
        log.info('UpdateSettings', `${name}.${key}`);
      },
    }),
    {
      name: 'settings',
      version: CURRENT_SETTINGS_VERSION,
      storage: createTauriFileStorage(),
      skipHydration: true,
      // 换机包只携带可移植的偏好，同版本的稀疏配置也要补齐本机默认值。
      merge: (saved, current) =>
        R.mergeDeepRight(current, (saved || {}) as Settings) as SettingsStore,
      onRehydrateStorage: () => {
        return async (state, error) => {
          if (error) return;

          // 如果没有默认保存路径，设置为系统 Downloads 文件夹所在地
          if (!state?.download.saveDirBase) {
            const dir = await path.join(await path.appDataDir(), 'downloads');
            useSettingsStore.setState({
              download: R.mergeDeepRight(state!.download, {
                saveDirBase: dir,
              }),
            });
          }
        };
      },
      migrate(state: any, version) {
        if (version === 1) {
          delete state.download.savePath;
        }
        if (version < 3) {
          state.split = { direction: 'horizontal', parts: 4 };
        }
        if (version < 4) {
          state.timeline = { maxTextLen: 200, maxImages: 6 };
        }
        if (version < 5) {
          state.sidebar = { hidden: [], order: [] };
          state.app = { ...(state.app || {}), spectator: false };
        }
        if (version < 6) {
          // pixiv 登录信息（refresh_token + 可选 cookie + 用户缓存）
          state.pixiv = { ...DEFAULT_SETTINGS.pixiv, ...(state.pixiv || {}) };
          // 侧栏「仅图标」
          state.sidebar = {
            ...DEFAULT_SETTINGS.sidebar,
            ...(state.sidebar || {}),
          };
        }
        if (version < 7) {
          // 内置代理（mihomo + Clash 订阅）
          state.builtinProxy = {
            ...DEFAULT_SETTINGS.builtinProxy,
            ...(state.builtinProxy || {}),
          };
        }
        if (version < 8) {
          // 界面主题设置（默认浅色）；补齐 app 下新增默认字段
          state.app = {
            ...DEFAULT_SETTINGS.app,
            ...(state.app || {}),
          };
        }
        if (version < 9) {
          // 新版真机启动引导：老用户不强制弹出，仅在指南里可重新观看
          state.guide = {
            ...DEFAULT_SETTINGS.guide,
            ...(state.guide || {}),
            onboardingDone: true,
          };
        }
        if (version < 10) {
          // 失败下载任务自动重试开关（默认开启）
          state.download = {
            ...DEFAULT_SETTINGS.download,
            ...(state.download || {}),
          };
        }

        return state;
      },
    },
  ),
);
