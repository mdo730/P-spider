import { FOOTER_PAGES } from '../constants/navigation';
import { getErrorMessage } from '../utils/error';
import React, { useEffect, useState } from 'react';
import { invoke, dialog, fs } from '@tauri-apps/api';
import clsx from 'clsx';
import { PageHeader } from '../components/PageHeader';
import { Section, SettingsTabContext } from '../components/settings/Section';
import { Item } from '../components/settings/Item';
import {
  DownloadOutlined,
  FolderOutlined,
  GlobalOutlined,
  ScissorOutlined,
  ClockCircleOutlined,
  SearchOutlined,
  MenuOutlined,
  ArrowUpOutlined,
  ArrowDownOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import Joi from 'joi';
import { SavePathSelector } from '../components/settings/SavePathSelector';
import {
  App,
  Avatar,
  Button,
  Checkbox,
  DatePicker,
  Divider,
  Input,
  InputNumber,
  Modal,
  Progress,
  Radio,
  Segmented,
  Select,
  Switch,
} from 'antd';
import { useSettingsStore } from '../stores/settings';
import { useAppStateStore } from '../stores/app-state';
import { useSettingsUiStore } from '../stores/settings-ui';
import { useClashStore } from '../stores/clash';
import { FileNameTemplateInput } from '../components/settings/FileNameTemplateInput';
import { AgentConnectButtons } from '../components/settings/AgentConnectButtons';
import { openUrlForeground, showInFolder } from '../utils/shell';
import { path } from '@tauri-apps/api';
import { useSubscriptionStore } from '../stores/subscription';
import { testProxyConnection } from '../services/proxy-test';
import { clearThumbCache, getThumbCacheStats } from '../utils/thumbnail';
import { THEME_OPTIONS, normalizeThemePreference } from '../utils/theme';
import { LibraryFolderStats, formatBytes } from '../utils/library';
import { useLibraryTraceStore } from '../stores/library-trace';
import { useArchiverRenameStore } from '../stores/archiver-rename';
import { useVideoCoverCacheStore } from '../stores/library-video-cover-cache';
import { useThumbCacheStore } from '../stores/library-thumb-cache';
import { useFigmemoStore } from '../stores/figmemo';
import {
  FigmemoCategory,
  fetchCategories,
  rebuildFigmemoMakerTags,
} from '../services/figmemo';
import { useMoeyoStore } from '../stores/moeyo';
import { useHpoiIntelStore } from '../stores/hpoi-intel';
import { useHpoiAuthStore } from '../stores/hpoi-auth';
import { useLauncherStore } from '../stores/launcher';
import {
  getHpoiIndexDir,
  importHpoiIndexZip,
  readHpoiIndexMeta,
} from '../services/hpoi-search';
import { syncHpoiIncremental } from '../services/hpoi-delta';
import {
  MoeyoCategory,
  fetchCategories as fetchMoeyoCategories,
} from '../services/moeyo';
import dayjs, { Dayjs } from 'dayjs';
import { exportUserBackup, importUserBackup } from '../services/user-backup';
import {
  applyImport,
  exportAllData,
  pickAndPreviewImport,
  previewImportUndo,
  requestImportUndo,
} from '../services/full-sync';
import {
  buildPixivLoginUrl,
  exchangePixivCode,
  verifyPixivLogin,
} from '../services/pixiv';
import {
  WD14_MODELS,
  downloadModel,
  modelReady,
  releaseVision,
  setupExternal,
} from '../services/wd14';
import {
  clearStorage,
  formatStorage,
  getStorageUsage,
  StorageUsage,
  storageTotal,
} from '../services/storage';
import { useAgentSnapshotContext } from '../hooks/useAgentSnapshotContext';
import { useRemoteImageSrc } from '../hooks/useRemoteImage';
import { SIDEBAR_HIDEABLE_IDS, applySidebarOrder } from '../constants/routes';
import { SETTINGS_GROUPS } from '../content/settings-search';
import { SettingsSearch } from '../components/settings/SettingsSearch';

function formatMB(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

export const Settings: React.FC = () => {
  const { message, modal } = App.useApp();
  const content = React.useRef<HTMLDivElement>(null);
  const settingsTab = useSettingsUiStore((s) => s.tab);
  const setSettingsTab = useSettingsUiStore((s) => s.setTab);
  const assistantAccess = useSettingsStore((s) => s.assistantAccess);
  const agentDirectory = useSettingsStore((s) => s.agentSnapshot?.directory);
  const agentLiveAccess = useSettingsStore((s) => s.agentSnapshot?.allowLiveAccess === true);
  const agentDownloadActions = useSettingsStore((s) => s.agentSnapshot?.allowDownloadActions === true);
  const agentHpoiMatchActions = useSettingsStore((s) => s.agentSnapshot?.allowHpoiMatchActions === true);
  const agentLibraryPermission = useSettingsStore((s) => s.agentSnapshot?.libraryPermission ?? 'read');
  const setAgentDirectory = (directory: string) => {
    const settings = useSettingsStore.getState();
    settings.update({ ...settings, agentSnapshot: { directory } });
  };
  const setAgentLiveAccess = (enabled: boolean) => {
    const settings = useSettingsStore.getState();
    settings.update({
      ...settings,
      agentSnapshot: {
        ...settings.agentSnapshot,
        allowLiveAccess: enabled,
        allowDownloadActions: enabled && settings.agentSnapshot?.allowDownloadActions === true,
        allowHpoiMatchActions: enabled && settings.agentSnapshot?.allowHpoiMatchActions === true,
        libraryPermission: enabled ? settings.agentSnapshot?.libraryPermission : 'read',
      },
    });
  };
  const [proxyCheck, setProxyCheck] = useState<{ outcome: string; status?: number; checkedAt: string }>();
  useAgentSnapshotContext('settings', 'settings', { tab: settingsTab, proxyCheck });
  const { exportSubscriptions, importSubscriptions } = useSubscriptionStore();
  const [backupBusy, setBackupBusy] = useState(false);
  const [migrationNotice, setMigrationNotice] = useState('');
  useEffect(() => {
    if (settingsTab === 'tools') {
      invoke<string | null>('import_startup_notice')
        .then((notice) => setMigrationNotice(notice ?? ''))
        .catch(() => undefined);
    }
  }, [settingsTab]);
  const [rebuildingTags, setRebuildingTags] = useState(false);
  const [cacheStats, setCacheStats] = useState<LibraryFolderStats | null>(null);
  const trace = useLibraryTraceStore();
  const archiverRename = useArchiverRenameStore();
  const videoCover = useVideoCoverCacheStore();
  const thumbCache = useThumbCacheStore();
  const figmemo = useFigmemoStore();
  const [figmemoCategories, setFigmemoCategories] = useState<FigmemoCategory[]>(
    [],
  );
  const moeyo = useMoeyoStore();
  const [moeyoCategories, setMoeyoCategories] = useState<MoeyoCategory[]>([]);
  const intel = useHpoiIntelStore();
  const launcher = useLauncherStore();
  const hpoiAuth = useHpoiAuthStore();
  const [hpoiAccount, setHpoiAccount] = useState('');
  const [hpoiPassword, setHpoiPassword] = useState('');
  const [hpoiUseEmail, setHpoiUseEmail] = useState(false);
  const [hpoiLogging, setHpoiLogging] = useState(false);
  const doHpoiLogin = async () => {
    if (!hpoiAccount.trim() || !hpoiPassword) {
      message.warning('请输入 hpoi 账号和密码');
      return;
    }
    setHpoiLogging(true);
    try {
      await hpoiAuth.login(hpoiAccount.trim(), hpoiPassword, hpoiUseEmail);
      setHpoiPassword('');
      message.success('hpoi 登录成功');
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || 'hpoi 登录失败');
    } finally {
      setHpoiLogging(false);
    }
  };
  const [hpoiIndexMeta, setHpoiIndexMeta] = useState<{
    builtAt?: string;
    counts: Record<string, number>;
  } | null>(null);
  const [hpoiIndexImporting, setHpoiIndexImporting] = useState(false);
  const refreshHpoiIndexMeta = async () => {
    setHpoiIndexMeta(await readHpoiIndexMeta());
  };
  const doHpoiIndexImport = async () => {
    setHpoiIndexImporting(true);
    try {
      const files = await importHpoiIndexZip();
      if (!files) return;
      await refreshHpoiIndexMeta();
      message.success(`已导入 hpoi 索引（${files.length} 个文件）`);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '导入 hpoi 索引失败');
    } finally {
      setHpoiIndexImporting(false);
    }
  };
  const openHpoiIndexDir = async () => {
    const dir = await getHpoiIndexDir();
    await fs.createDir(dir, { recursive: true }).catch(() => undefined);
    await showInFolder(dir);
  };
  const [hpoiSyncing, setHpoiSyncing] = useState(false);
  const doHpoiSync = async () => {
    setHpoiSyncing(true);
    try {
      const r = await syncHpoiIncremental(true);
      if (r.skipped) {
        message.info('未安装 hpoi 离线索引，无法增量更新');
      } else {
        await refreshHpoiIndexMeta();
        message.success(
          r.added > 0
            ? `已补齐 ${r.added} 条新词条（${r.pages} 次请求）`
            : '已是最新，没有新词条',
        );
      }
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '增量更新失败');
    } finally {
      setHpoiSyncing(false);
    }
  };
  useEffect(() => {
    void refreshHpoiIndexMeta();
  }, []);
  const updateOne = useSettingsStore((s) => s.updateOne);
  const sidebarOrder = useSettingsStore((s) => s.sidebar?.order || []);
  const sidebarHidden = useSettingsStore((s) => s.sidebar?.hidden || []);
  const sidebarIconOnly = useSettingsStore((s) => s.sidebar?.iconOnly === true);
  const [sidebarModalOpen, setSidebarModalOpen] = useState(false);
  const splitCfg = useSettingsStore((s) => s.split);
  const timelineCfg = useSettingsStore((s) => s.timeline);
  const proxyCfg = useSettingsStore((s) => s.proxy);
  const appCfg = useSettingsStore((s) => s.app);
  const [proxyUrlDraft, setProxyUrlDraft] = useState(proxyCfg.url);
  const [proxyTesting, setProxyTesting] = useState(false);
  useEffect(() => {
    setProxyUrlDraft(proxyCfg.url);
  }, [proxyCfg.url]);
  const builtinCfg = useSettingsStore((s) => s.builtinProxy) || {};
  const [builtinSubDraft, setBuiltinSubDraft] = useState(
    builtinCfg.subscriptionUrl || '',
  );
  useEffect(() => {
    setBuiltinSubDraft(builtinCfg.subscriptionUrl || '');
  }, [builtinCfg.subscriptionUrl]);
  const clashRunning = useClashStore((s) => s.running);
  const clashNotice = useClashStore((s) => s.notice);
  useEffect(() => {
    if (!builtinCfg.enable || !clashRunning) return;
    const timer = window.setInterval(() => void useClashStore.getState().syncStatus(), 5000);
    return () => window.clearInterval(timer);
  }, [builtinCfg.enable, clashRunning]);
  const systemProxyUrl = useAppStateStore((s) => s.systemProxyUrl);
  const clashNodes = useClashStore((s) => s.nodes);
  const clashDelays = useClashStore((s) => s.delays);
  const clashTestDelays = useClashStore((s) => s.testDelays);
  const clashNow = useClashStore((s) => s.now);
  const clashListProxies = useClashStore((s) => s.listProxies);
  const clashSelect = useClashStore((s) => s.select);
  const clashCoreInstalled = useClashStore((s) => s.coreInstalled);
  const clashCoreVersion = useClashStore((s) => s.coreVersion);
  const clashInstalling = useClashStore((s) => s.installing);
  const clashInstallPct = useClashStore((s) => s.installPct);
  const clashTraffic = useClashStore((s) => s.traffic);
  useEffect(() => {
    void useClashStore.getState().checkCore();
  }, []);
  useEffect(() => {
    if (!clashRunning) return;
    void (async () => {
      await clashListProxies();
      await clashTestDelays();
    })();
  }, [clashRunning, clashListProxies, clashTestDelays]);
  const installCore = () =>
    void useClashStore
      .getState()
      .installCore()
      .catch((err: unknown) =>
        message.error(getErrorMessage(err) || '安装内核失败'),
      );
  const [clashBusy, setClashBusy] = useState(false);
  const [clashTesting, setClashTesting] = useState(false);
  const refreshClashNodes = async () => {
    setClashTesting(true);
    try {
      await clashListProxies();
      await clashTestDelays();
    } finally {
      setClashTesting(false);
    }
  };
  /** 手动改代理设置时，先关掉内置代理，避免它继续覆盖（否则切换系统代理不生效） */
  const takeOverFromBuiltin = async () => {
    if (!builtinCfg.enable) return;
    try {
      await useClashStore.getState().stop();
    } catch {
      // ignore
    }
    await updateOne('builtinProxy', 'enable', false);
    message.info('已关闭内置代理，改为使用手动代理设置');
  };
  /** 用当前生效的代理配置（系统 / 手动 / 内置）实际请求一次 X，验证代理是否可用 */
  const onTestProxy = async () => {
    setProxyTesting(true);
    try {
      const res = await testProxyConnection();
      setProxyCheck(res);
      if (res.status === 200) {
        message.success('代理连接正常：已能通过当前代理访问 X');
      } else {
        message.warning(`代理已连接，但 X 返回状态码 ${res.status}`);
      }
    } catch (err: unknown) {
      setProxyCheck({ outcome: 'request-failed', checkedAt: new Date().toISOString() });
      log.error('测试代理连接失败', err);
      message.error(`代理连接失败：${getErrorMessage(err) || '未知错误'}`);
    } finally {
      setProxyTesting(false);
    }
  };
  const onToggleBuiltin = async (checked: boolean) => {
    setClashBusy(true);
    try {
      if (checked) {
        const sub = (
          builtinSubDraft ||
          builtinCfg.subscriptionUrl ||
          ''
        ).trim();
        if (!sub) {
          message.error('请先填写 Clash 订阅链接');
          return;
        }
        // 备份当前代理设置，关闭内置代理时还原
        await updateOne('builtinProxy', 'savedUrl', proxyCfg.url);
        await updateOne('builtinProxy', 'savedUseSystem', proxyCfg.useSystem);
        await updateOne('builtinProxy', 'savedEnable', proxyCfg.enable);
        await updateOne('builtinProxy', 'subscriptionUrl', sub);
        await updateOne('builtinProxy', 'enable', true);
        const filteredV6 = await useClashStore
          .getState()
          .start(sub, builtinCfg.port || 7899);
        if (filteredV6 > 0) {
          message.info(`已自动隐藏 ${filteredV6} 个本机无法连接的 IPv6 节点`);
        }
        const notice = useClashStore.getState().notice;
        if (notice) message.warning(notice);
        else message.success('内置代理已启动');
      } else {
        await useClashStore.getState().stop();
        await updateOne('proxy', 'url', builtinCfg.savedUrl || proxyCfg.url);
        await updateOne(
          'proxy',
          'useSystem',
          builtinCfg.savedUseSystem ?? true,
        );
        await updateOne(
          'proxy',
          'enable',
          builtinCfg.savedEnable ?? proxyCfg.enable,
        );
        await updateOne('builtinProxy', 'enable', false);
        message.success('内置代理已停止');
      }
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '内置代理操作失败');
      if (checked) await updateOne('builtinProxy', 'enable', false);
    } finally {
      setClashBusy(false);
    }
  };
  const onRefreshBuiltin = async () => {
    const sub = (builtinSubDraft || builtinCfg.subscriptionUrl || '').trim();
    if (!sub) {
      message.error('请先填写 Clash 订阅链接');
      return;
    }
    setClashBusy(true);
    try {
      await updateOne('builtinProxy', 'subscriptionUrl', sub);
      await useClashStore.getState().start(sub, builtinCfg.port || 7899);
      const notice = useClashStore.getState().notice;
      if (notice) message.warning(notice);
      else message.success('已刷新订阅');
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '刷新失败');
    } finally {
      setClashBusy(false);
    }
  };
  const onSubBlur = async () => {
    const v = builtinSubDraft.trim();
    await updateOne('builtinProxy', 'subscriptionUrl', v);
    // 已启用时改了链接 → 直接重新应用
    if (builtinCfg.enable === true && v) void onRefreshBuiltin();
  };
  const orderedRoutes = applySidebarOrder(sidebarOrder).filter((route) => !FOOTER_PAGES.includes(route.id));
  const moveSidebarRoute = (idx: number, dir: -1 | 1) => {
    const ids = orderedRoutes.map((r) => r.id);
    const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    updateOne('sidebar', 'order', ids);
  };
  const setSidebarHidden = (id: string, show: boolean) => {
    const next = show
      ? sidebarHidden.filter((x) => x !== id)
      : [...sidebarHidden, id];
    updateOne('sidebar', 'hidden', next);
  };
  const imageSearchCfg = useSettingsStore((s) => s.imageSearch) || {};
  const setImageSearch = (key: string, value: unknown) =>
    useSettingsStore.getState().updateOne('imageSearch', key, value);
  const onToggleExplorer = async (checked: boolean) => {
    setImageSearch('explorerMenu', checked);
    try {
      await invoke('set_image_search_explorer_menu', { enabled: checked });
      message.success(
        '偏好已保存。导航测试版不会修改 Windows 右键菜单。',
      );
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '设置失败');
    }
  };
  const moeyoTimelineSetting = useSettingsStore(
    (s) => s.timeline?.moeyoCategoryIds,
  );
  // 未设置 = 全部进时间流（呈现为全选）
  const timelineCats = moeyoTimelineSetting ?? moeyoCategories.map((c) => c.id);
  const [buildYears, setBuildYears] = useState<[Dayjs, Dayjs] | null>(null);
  const [moeyoBuildYears, setMoeyoBuildYears] = useState<[Dayjs, Dayjs] | null>(
    null,
  );
  const pixivCfg = useSettingsStore((s) => s.pixiv) || {};
  const visionCfg = useSettingsStore((s) => s.vision) || {};
  const [modelDownloading, setModelDownloading] = useState(false);
  const [modelDl, setModelDl] = useState<{
    file: 'csv' | 'model';
    downloaded: number;
    total: number;
  } | null>(null);
  const [modelReadyState, setModelReadyState] = useState<boolean | null>(null);
  const refreshModelReady = (modelId?: string) => {
    const id = modelId || visionCfg.model || 'wd-swinv2-tagger-v3';
    modelReady(id)
      .then(setModelReadyState)
      .catch(() => setModelReadyState(null));
  };
  useEffect(() => {
    const id = visionCfg.model || 'wd-swinv2-tagger-v3';
    modelReady(id)
      .then(setModelReadyState)
      .catch(() => setModelReadyState(null));
  }, [visionCfg.model, visionCfg.modelDir]);
  const onDownloadModel = async () => {
    const id = visionCfg.model || 'wd-swinv2-tagger-v3';
    setModelDownloading(true);
    setModelDl({ file: 'csv', downloaded: 0, total: 0 });
    try {
      await downloadModel(id, (p) => setModelDl(p));
      await refreshModelReady(id);
      message.success('模型下载完成');
    } catch (err: unknown) {
      message.error(`下载失败：${getErrorMessage(err) || err}`);
    } finally {
      setModelDownloading(false);
      setModelDl(null);
    }
  };
  const [extSetup, setExtSetup] = useState<{
    step: number;
    total: number;
    message: string;
  } | null>(null);
  const [extSetupBusy, setExtSetupBusy] = useState(false);
  const onReleaseVision = async () => {
    try {
      await releaseVision();
      message.success('已释放模型 / 停止进程');
    } catch (err: unknown) {
      message.error(`释放失败：${getErrorMessage(err) || err}`);
    }
  };

  const [storageUsage, setStorageUsage] = useState<StorageUsage | null>(null);
  const refreshStorageUsage = () => {
    getStorageUsage()
      .then(setStorageUsage)
      .catch(() => setStorageUsage(null));
  };
  useEffect(() => {
    refreshStorageUsage();
  }, []);
  const [clearingStorage, setClearingStorage] = useState(false);
  const onClearStorage = async () => {
    setClearingStorage(true);
    try {
      const freed = await clearStorage();
      message.success(`已清理 ${formatStorage(freed)}`);
      refreshStorageUsage();
    } catch (err: unknown) {
      message.error(`清理失败：${getErrorMessage(err) || err}`);
    } finally {
      setClearingStorage(false);
    }
  };
  const onSetupExternal = async () => {
    const py = visionCfg.pythonPath || '';
    if (!py) {
      message.error('请先填 Python 路径（用于创建 venv）');
      return;
    }
    setExtSetupBusy(true);
    setExtSetup({ step: 0, total: 4, message: '准备中…' });
    try {
      const res = await setupExternal(py, (p) => setExtSetup(p));
      await updateOne('vision', 'pythonPath', res.python);
      await updateOne('vision', 'scriptPath', res.script);
      message.success('依赖安装完成');
    } catch (err: unknown) {
      message.error(`安装失败：${getErrorMessage(err) || err}`);
    } finally {
      setExtSetupBusy(false);
      setExtSetup(null);
    }
  };
  const pixivSelfAvatar = useRemoteImageSrc(
    pixivCfg.userId ? pixivCfg.userAvatar : undefined,
    { headers: { Referer: 'https://www.pixiv.net/' } },
  );
  const [pixivToken, setPixivToken] = useState(pixivCfg.refreshToken || '');
  const [pixivBusy, setPixivBusy] = useState(false);
  const [pixivCode, setPixivCode] = useState('');
  const [pixivLoginBusy, setPixivLoginBusy] = useState(false);
  const onPixivOpenLogin = async () => {
    try {
      const url = await buildPixivLoginUrl();
      // 注册 pixiv:// 协议处理，浏览器登录后自动把 code 回传给 P-Spider（零复制）
      try {
        await invoke('set_pixiv_auth_scheme', { enabled: true });
      } catch (err) {
        log.warn('注册 pixiv:// 协议失败（可改用粘贴）', err);
      }
      await openUrlForeground(url);
      message.info(
        '已打开登录页；登录完成后会自动回到 P-Spider 完成登录（若没自动回，可把地址栏整段粘到右侧）',
      );
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || '打开登录页失败');
    }
  };
  const onPixivComplete = async () => {
    if (!pixivCode.trim()) {
      message.error('请粘贴登录后的链接或 code');
      return;
    }
    setPixivLoginBusy(true);
    try {
      const u = await exchangePixivCode(pixivCode);
      setPixivToken(useSettingsStore.getState().pixiv?.refreshToken || '');
      setPixivCode('');
      message.success(`pixiv 登录成功：${u.name}（@${u.account}）`);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || 'pixiv 登录失败');
    } finally {
      setPixivLoginBusy(false);
    }
  };
  const savePixiv = async () => {
    setPixivBusy(true);
    try {
      await updateOne('pixiv', 'refreshToken', pixivToken.trim());
      const u = await verifyPixivLogin();
      message.success(`pixiv 登录成功：${u.name}（@${u.account}）`);
    } catch (err: unknown) {
      message.error(getErrorMessage(err) || 'pixiv 校验失败');
    } finally {
      setPixivBusy(false);
    }
  };
  const clearPixiv = async () => {
    for (const k of [
      'refreshToken',
      'cookie',
      'userId',
      'userName',
      'userAccount',
      'userAvatar',
    ]) {
      await updateOne('pixiv', k, '');
    }
    setPixivToken('');
    message.success('已清除 pixiv 登录信息');
  };

  useEffect(() => {
    fetchCategories()
      .then((map) => setFigmemoCategories([...map.values()]))
      .catch((err) => log.warn('读取 fig-memo 分类失败', err));
    fetchMoeyoCategories()
      .then(({ cats }) => setMoeyoCategories([...cats.values()]))
      .catch((err) => log.warn('读取 moeyo 分类失败', err));
  }, []);

  const figmemoStatusText = (() => {
    if (figmemo.running && figmemo.progress) {
      const p = figmemo.progress;
      const verb = p.phase === 'building' ? '建库中' : '检查中';
      return `${verb} ${p.done}/${p.total}…`;
    }
    if (figmemo.lastError) return `上次出错：${figmemo.lastError}`;
    if (figmemo.enabledCategories.length > 0) {
      const parts: string[] = [
        `已订阅 ${figmemo.enabledCategories.length} 个分类`,
      ];
      if (figmemo.lastCheckedAt) {
        parts.push(
          `上次检查 ${dayjs(figmemo.lastCheckedAt).format('MM-DD HH:mm')}`,
        );
      }
      parts.push(`累计下载 ${figmemo.downloadedCount}`);
      return parts.join(' · ');
    }
    if (figmemo.downloadedCount > 0) {
      return `未订阅 · 累计下载 ${figmemo.downloadedCount}`;
    }
    return '默认关闭';
  })();

  const moeyoStatusText = (() => {
    if (moeyo.running && moeyo.progress) {
      const p = moeyo.progress;
      const verb = p.phase === 'building' ? '建库中' : '检查中';
      return `${verb} ${p.done}/${p.total}…`;
    }
    if (moeyo.lastError) return `上次出错：${moeyo.lastError}`;
    if (moeyo.enabledCategories.length > 0) {
      const parts: string[] = [
        `已订阅 ${moeyo.enabledCategories.length} 个分类`,
      ];
      if (moeyo.lastCheckedAt) {
        parts.push(
          `上次检查 ${dayjs(moeyo.lastCheckedAt).format('MM-DD HH:mm')}`,
        );
      }
      parts.push(`累计下载 ${moeyo.downloadedCount}`);
      return parts.join(' · ');
    }
    if (moeyo.downloadedCount > 0) {
      return `未订阅 · 累计下载 ${moeyo.downloadedCount}`;
    }
    return '默认关闭';
  })();

  const thumbStatusText = (() => {
    if (thumbCache.error) return `失败：${thumbCache.error}`;
    if (thumbCache.phase === 'scanning') return '正在扫描文件…';
    if (thumbCache.phase === 'generating' && thumbCache.progress) {
      const p = thumbCache.progress;
      return `生成中 ${p.processedFiles}/${p.totalFiles}（新增 ${p.generated}，跳过 ${p.skipped}${
        p.failed ? `，失败 ${p.failed}` : ''
      }）`;
    }
    if (thumbCache.result) {
      const r = thumbCache.result;
      return `${r.aborted ? '已中止，' : '完成：'}共 ${r.total} 张，新增 ${r.generated}，跳过 ${r.skipped}${
        r.failed ? `，失败 ${r.failed}` : ''
      }`;
    }
    return '为现有图片预生成缩略图缓存，之后浏览不再有初次载入卡顿';
  })();

  const traceStatusText = (() => {
    if (trace.error) return `失败：${trace.error}`;
    if (trace.phase === 'scanning' && trace.progress) {
      return `扫描作者 ${trace.progress.processedAuthors}/${trace.progress.totalAuthors}…`;
    }
    if (trace.phase === 'tracing' && trace.progress) {
      return `溯源作者 ${trace.progress.processedAuthors}/${trace.progress.totalAuthors}${
        trace.progress.currentAuthor
          ? `（${trace.progress.currentAuthor}）`
          : ''
      }，已匹配 ${trace.progress.matchedFiles} 个文件`;
    }
    if (trace.result) {
      const r = trace.result;
      return `${r.aborted ? '已中止，' : '完成：'}匹配 ${r.matched} 个文件 / ${r.authors} 个作者${
        r.skipped ? `，跳过 ${r.skipped} 个` : ''
      }`;
    }
    return '将已下载的老文件按文件名回溯推文信息（仅 X，需登录；已删除的推文无法找回）';
  })();

  const archiverRenameStatusText = (() => {
    if (archiverRename.error) return `失败：${archiverRename.error}`;
    if (archiverRename.running && archiverRename.progress) {
      const p = archiverRename.progress;
      const label = p.phase === 'fetching' ? '拉取帖子' : '改名';
      return `${label} ${p.posts}/${p.totalPosts}（已改名 ${p.renamed}，跳过 ${p.skipped}，失败 ${p.failed}）${
        p.current ? ` · ${p.current}` : ''
      }`;
    }
    if (archiverRename.result) {
      const r = archiverRename.result;
      return `${r.aborted ? '已中止，' : '完成：'}改名 ${r.renamed} 个 / ${r.posts} 个帖子${
        r.skipped ? `，跳过 ${r.skipped}` : ''
      }${r.failed ? `，失败 ${r.failed}` : ''}`;
    }
    return '按「归档站文件名模板」给已下载的归档站文件改名（还原封面→附件顺序，仅 Pawchive）';
  })();

  const videoCoverStatusText = (() => {
    if (videoCover.error) return `失败：${videoCover.error}`;
    if (videoCover.phase !== 'idle' && videoCover.progress) {
      const p = videoCover.progress;
      const label = p.phase === 'scanning' ? '扫描中' : '填充封面';
      return `${label} ${p.processedFiles}/${p.totalFiles}（已写 ${p.generated}，跳过 ${p.skipped}）…`;
    }
    if (videoCover.result) {
      const r = videoCover.result;
      return `${r.aborted ? '已中止，' : '完成：'}写入 ${r.generated} 个封面 / 共 ${r.total} 个视频${
        r.failed ? `，失败 ${r.failed} 个（多无在线封面）` : ''
      }`;
    }
    return '给本地视频批量生成封面（优先 ffmpeg 取首帧；没 ffmpeg 时回退在线封面）';
  })();

  const refreshCacheStats = async () => {
    try {
      setCacheStats(await getThumbCacheStats());
    } catch (err) {
      log.warn('读取缓存占用失败', err);
      setCacheStats(null);
    }
  };

  useEffect(() => {
    refreshCacheStats();
  }, []);

  // 一键生成完成后刷新缓存占用显示
  useEffect(() => {
    if (!thumbCache.running && thumbCache.result) {
      refreshCacheStats();
    }
  }, [thumbCache.running, thumbCache.result]);

  const onExport = async () => {
    const json = exportSubscriptions();
    const filePath = await dialog.save({
      title: '导出订阅',
      defaultPath: 'p-spider-subscriptions.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!filePath) return;
    await fs.writeTextFile(filePath, json);
    message.success('订阅已导出');
  };

  const onImport = async () => {
    const filePath = await dialog.open({
      title: '导入订阅',
      multiple: false,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (!filePath) return;
    try {
      const content = await fs.readTextFile(String(filePath));
      const { added, skipped } = importSubscriptions(content);
      message.success(`导入完成：新增 ${added} 个，跳过 ${skipped} 个`);
    } catch (err: unknown) {
      message.error(`导入失败：${getErrorMessage(err) || '未知原因'}`);
    }
  };

  const onExportBackup = async () => {
    setBackupBusy(true);
    try {
      const dest = await exportUserBackup();
      if (dest) message.success('用户数据已导出');
    } catch (err: unknown) {
      message.error(`导出失败：${getErrorMessage(err) || '未知原因'}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const onExportAllData = async () => {
    setBackupBusy(true);
    try {
      const r = await exportAllData();
      if (!r) return;
      message.success(`已导出 ${r.files.length} 个数据文件`);
    } catch (err: unknown) {
      message.error(`导出失败：${getErrorMessage(err) || '未知原因'}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const onUndoImport = async () => {
    setBackupBusy(true);
    try {
      const plan = await previewImportUndo();
      if (!plan) {
        message.info('暂无可撤销的导入记录');
        return;
      }
      const blocked = plan.conflicts.length > 0;
      const content = (
        <div className="space-y-2 text-sm" data-guide="settings-undo-preview">
          <p>{dayjs(plan.stamp).format('YYYY-MM-DD HH:mm')} 导入</p>
          {blocked ? (
            <>
              <p>为保留本机的新内容，已停止撤销。请核对以下项目。</p>
              <ul className="max-h-44 overflow-auto rounded bg-app-surface-2 p-2 text-xs">
                {plan.conflicts.map((reason) => <li key={reason}>{reason}</li>)}
              </ul>
            </>
          ) : (
            <>
              <p>重启时将恢复 {plan.restore.length} 个原文件，移除 {plan.remove.length} 个新增文件，撤回 {plan.mappings} 条本地库映射。</p>
              {!!(plan.restore.length || plan.remove.length) && (
                <ul className="max-h-36 overflow-auto rounded bg-app-surface-2 p-2 text-xs">
                  {plan.restore.map((name) => <li key={name}>恢复 {name}</li>)}
                  {plan.remove.map((name) => <li key={name}>移除 {name}</li>)}
                </ul>
              )}
              <p>不会改动图片和视频。重启会中断正在进行的任务，请先等待下载完成。</p>
            </>
          )}
        </div>
      );
      if (blocked) {
        modal.warning({ title: '无法撤销上次导入', content, okText: '知道了', width: 520 });
        return;
      }
      modal.confirm({
        title: '撤销上次导入？',
        width: 520,
        content,
        okText: '撤销并重启',
        cancelText: '取消',
        onOk: async () => {
          try {
            await requestImportUndo(plan.batch);
          } catch (err) {
            message.error(getErrorMessage(err) || '撤销失败，请重新预览');
            return;
          }
          setMigrationNotice('已安排撤销，下次启动时生效。');
          await invoke('relaunch_app').catch(() => message.warning('请手动退出并重新启动客户端以完成撤销。'));
        },
      });
    } catch (err) {
      message.error(getErrorMessage(err) || '无法读取撤销记录');
    } finally {
      setBackupBusy(false);
    }
  };

  const onImportAllData = async () => {
    setBackupBusy(true);
    try {
      const picked = await pickAndPreviewImport();
      if (!picked) return;
      const { src, preview } = picked;
      const changed = preview.files.filter((f) => f.changed);
      modal.confirm({
        title: '确认导入（增量）',
        width: 560,
        content: (
          <div className="space-y-2 text-sm">
            <p>
              将新增约 <b>{preview.totalAdded}</b> 条数据，冲突以本机为准：
            </p>
            <ul className="max-h-56 overflow-auto rounded bg-app-surface-2 p-2 text-xs">
              {changed.length === 0 ? (
                <li className="text-app-text-5">没有可新增的数据</li>
              ) : (
                changed.map((f) => (
                  <li key={f.name}>
                    {f.name}: +{f.added}
                  </li>
                ))
              )}
            </ul>
            <p className="text-xs text-app-text-5">
              数据包路径：{preview.oldRoot || '(未记录)'}
              <br />
              本机路径：{preview.newRoot || '(未设置)'}
            </p>
            {!!preview.skippedLocalOnly.length && (
              <p>已跳过{preview.skippedLocalOnly.join('、')}。将保留本机登录和权限。</p>
            )}
            <p className="text-xs text-app-text-5">导入后需重启。仅最近一次有变化的导入可以撤销。</p>
          </div>
        ),
        okText: '开始导入',
        okButtonProps: { disabled: !changed.length },
        cancelText: '取消',
        onOk: async () => {
          try {
            const r = await applyImport(src);
            setMigrationNotice('');
            message.success('导入完成，新增 ' + r.totalAdded + ' 条');
          } catch (err) {
            message.error(getErrorMessage(err) || '导入失败，请重新预览');
            return;
          }
          modal.confirm({
            title: '导入完成，需重启生效',
            content: '数据已合并，是否立即重启以重建索引？',
            okText: '立即重启',
            cancelText: '稍后手动重启',
            onOk: () => invoke('relaunch_app'),
          });
        },
      });
    } catch (err: unknown) {
      message.error(`导入失败：${getErrorMessage(err) || '未知原因'}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const onImportBackup = async () => {
    setBackupBusy(true);
    try {
      const res = await importUserBackup();
      if (!res) return;
      modal.confirm({
        title: '导入完成，需重启生效',
        content: `已恢复 ${res.restored.length} 个数据文件。原数据已备份为 *.pre-import。是否立即重启？`,
        okText: '立即重启',
        cancelText: '稍后手动重启',
        onOk: () => invoke('relaunch_app'),
      });
    } catch (err: unknown) {
      message.error(`导入失败：${getErrorMessage(err) || '未知原因'}`);
    } finally {
      setBackupBusy(false);
    }
  };
  return (
    <>
      <PageHeader />
      <div className="flex items-start gap-6">
        <aside className="sticky top-4 z-10 w-36 shrink-0">
          <SettingsSearch content={content} />
          <ul className="space-y-1">
            {SETTINGS_GROUPS.map((g) => (
              <li key={g.key}>
                <button
                  type="button"
                  data-guide={`settings-tab-${g.key}`}
                  aria-current={settingsTab === g.key ? 'true' : undefined}
                  onClick={() => {
                    setSettingsTab(g.key);
                    content.current?.closest('main')?.scrollTo(0, 0);
                  }}
                  className={clsx(
                    'w-full rounded-md px-3 py-2 text-left text-sm transition-colors',
                    settingsTab === g.key
                      ? 'bg-ant-color-primary text-white'
                      : 'text-app-text-3 hover:bg-app-hover',
                  )}
                >
                  {g.label}
                </button>
              </li>
            ))}
          </ul>
        </aside>
        <div ref={content} className="min-w-0 flex-1">
          <SettingsTabContext.Provider value={settingsTab}>
            <Section
              name="download"
              titleIcon={<DownloadOutlined />}
            >
              <Item
                validator={(value) => {
                  return Joi.string()
                    .messages({
                      'string.empty': '请填写保存路径模板',
                    })
                    .validate(value).error?.message;
                }}
                label="保存路径"
                settingKey="saveDirBase"
              >
                <SavePathSelector required />
              </Item>
              <div data-guide="settings-name-template">
                <Item
                  validator={(value) => {
                    return Joi.string()
                      .pattern(
                        // eslint-disable-next-line
                        /^([^\\\/:\*\"<>\|]\\?)+$/,
                      )
                    .message(
                      '文件夹名有误，请检查文件夹名是否正确，文件夹名不能包含以下字符：? * / \\ < > : " |',
                    )
                    .$.pattern(/^\s+$/, { invert: true })
                    .message('文件夹名不能为纯空格！')
                    .allow('')
                    .validate(value).error?.message;
                }}
                label="文件夹模板"
                settingKey="dirTemplate"
                description="为空时下载的文件直接保存在上方的“保存路径”里面"
              >
                <FileNameTemplateInput />
              </Item>
              <Item
                settingKey="fileNameTemplate"
                label="文件名模板"
                validator={(value) => {
                  return Joi.string()
                    .pattern(
                      // eslint-disable-next-line
                      /^[^\\\/:\*\"<>\|]+$/,
                    )
                    .message(
                      '文件名有误，请检查文件名是否正确，文件名不能包含以下字符：? * / \\ < > : " |',
                    )
                    .$.pattern(/^\s+$/, { invert: true })
                    .message('文件名不能为纯空格！')
                    .messages({
                      'string.empty': '请填写保存文件名模板',
                    })
                    .validate(value).error?.message;
                }}
              >
                <FileNameTemplateInput />
              </Item>
              </div>
              <Item
                settingKey="pawchiveFileNameTemplate"
                label="归档站文件名模板"
                description="适用于 Pawchive 等归档站：按原帖附件顺序编号（如 %MEDIA_INDEX,w=2%_%TITLE%%EXT%）。留空则保留原始文件名。"
                validator={(value) => {
                  return Joi.string()
                    .pattern(
                      // eslint-disable-next-line
                      /^[^\\\/:\*\"<>\|]+$/,
                    )
                    .message(
                      '文件名有误，文件名不能包含以下字符：? * / \\ < > : " |',
                    )
                    .$.pattern(/^\s+$/, { invert: true })
                    .message('文件名不能为纯空格！')
                    .allow('')
                    .validate(value).error?.message;
                }}
              >
                <FileNameTemplateInput />
              </Item>
              <Item
                settingKey="sameFileSkip"
                label="跳过相同文件"
                valuePropName="checked"
                description="存在同名文件时，是否跳过下载"
              >
                <Switch />
              </Item>
              <Item
                settingKey="gifToRealGif"
                label="GIF 转真实 gif"
                valuePropName="checked"
                description="开启后，下载的动图(GIF)会用系统 ffmpeg 自动转成真实 .gif 并替换原 mp4（需系统已安装 ffmpeg 且在 PATH 中；未安装则保留 mp4）"
              >
                <Switch />
              </Item>
              <Item
                settingKey="autoRetryFailed"
                label="失败任务自动重试"
                valuePropName="checked"
                description="下载失败的任务保留在错误列表，并在后台按指数退避自动重试（pawchive 限流时冷却更久）；关闭后不自动重试，仍可手动重新下载"
              >
                <Switch />
              </Item>
            </Section>
            <Section name="sidebar" titleIcon={<MenuOutlined />}>
              <div
                data-guide="settings-sidebar"
                className="flex flex-wrap items-center gap-4"
              >
                <label className="flex items-center gap-2 text-sm">
                  <span>仅显示图标（侧栏更窄）</span>
                  <Switch
                    size="small"
                    checked={sidebarIconOnly}
                    onChange={(v) => updateOne('sidebar', 'iconOnly', v)}
                  />
                </label>
                <Button onClick={() => setSidebarModalOpen(true)}>
                  编辑侧边栏
                </Button>
              </div>
            </Section>
            <Section
              name="launcher"
              titleIcon={<AppstoreOutlined />}
            >
              <div
                className="flex flex-wrap items-center gap-2"
                data-guide="settings-launcher-enable"
              >
                <span className="text-sm">启用启动器</span>
                <Switch
                  checked={launcher.featureEnabled}
                  onChange={(v) => launcher.setFeatureEnabled(v)}
                />
                <span className="text-sm text-app-text-5">
                  {launcher.featureEnabled
                    ? `已添加 ${launcher.entries.length} 个启动项`
                    : '默认关闭，开启后可从「更多功能」进入启动器'}
                </span>
              </div>
              <p className="mt-2 text-sm text-app-text-5">
                把 exe / 快捷方式（.lnk、.url）/
                文件夹加到启动器里，按标签树分类，单击选中、双击启动。
              </p>
            </Section>
            <Section
              name="dataBackup"
              titleIcon={<FolderOutlined />}
            >
              <div
                data-guide="settings-backup"
                className="flex flex-wrap items-center gap-2"
              >
                <div data-setting="subscriptions" className="flex flex-wrap gap-2">
                  <Button type="primary" onClick={onExport}>导出订阅</Button>
                  <Button onClick={onImport}>导入订阅</Button>
                </div>
                <div data-setting="backup-zip" className="flex flex-wrap gap-2">
                  <Button loading={backupBusy} onClick={onExportBackup}>导出用户数据</Button>
                  <Button loading={backupBusy} onClick={onImportBackup}>导入用户数据</Button>
                </div>
              </div>
              <p className="text-sm text-app-text-5 mt-2">
                订阅导出为 JSON（导入为追加，已存在自动跳过）；用户数据导出为
                ZIP，包含常用偏好、订阅、标签、收藏和转贴。登录信息、代理和智能体授权保留在本机。恢复会覆盖对应的数据文件，导入后
                <span className="text-app-text-4">需重启应用生效</span>
                （原文件保留为 *.pre-import 备份）。
              </p>
            </Section>
            <Section
              name="fullSync"
              titleIcon={<FolderOutlined />}
            >
              <div
                className="flex flex-wrap items-center gap-2"
                data-guide="settings-full-sync"
              >
                <Button loading={backupBusy} onClick={onExportAllData}>
                  导出全部数据
                </Button>
                <Button loading={backupBusy} onClick={onImportAllData}>
                  导入数据（增量）
                </Button>
                <div data-setting="undo-import">
                  <Button data-guide="settings-undo-import" disabled={backupBusy} onClick={onUndoImport}>撤销上次导入</Button>
                </div>
              </div>
              {migrationNotice && <p role="status" className="mt-2 text-sm text-app-text-4">{migrationNotice}</p>}
              <p className="text-sm text-app-text-5 mt-2">
                迁移下载历史、标签、收藏、订阅和常用偏好。冲突以本机为准，记录会映射到本机下载目录。图片和视频请单独复制。
              </p>
              <p className="text-sm text-app-text-5 mt-1">
                登录、代理、密钥和智能体权限留在本机。新设备需重新登录。旧版数据包可能含敏感信息，请勿分享。
              </p>
              <p className="text-sm text-app-text-5 mt-1">
                导入后需重启。仅可撤销最近一次有变化的导入。若相关文件已有改动，将保留当前数据。原件备份为 *.bak-import-*。
              </p>
            </Section>
            <Modal
              open={sidebarModalOpen}
              title="编辑侧边栏"
              footer={null}
              onCancel={() => setSidebarModalOpen(false)}
              destroyOnClose
            >
              <p className="text-sm text-app-text-5 mb-3">
                用箭头调整探索、资讯和更多功能内的页面顺序，开关控制页面是否显示。
                订阅管理从动态右下角进入，也可固定到侧栏。下载队列从窗口底栏打开。
              </p>
              <ul data-guide="settings-sidebar-modal" className="space-y-1">
                {orderedRoutes.map((r, i) => {
                  const hideable = SIDEBAR_HIDEABLE_IDS.includes(r.id);
                  const isHidden = sidebarHidden.includes(r.id);
                  return (
                    <li key={r.id} className="flex items-center gap-2 text-sm">
                      <span className="text-ant-color-primary">{r.icon}</span>
                      <span className="w-24 shrink-0">{r.name}</span>
                      <Button
                        size="small"
                        icon={<ArrowUpOutlined />}
                        aria-label={`上移 ${r.name}`}
                        disabled={i === 0}
                        onClick={() => moveSidebarRoute(i, -1)}
                      />
                      <Button
                        size="small"
                        icon={<ArrowDownOutlined />}
                        aria-label={`下移 ${r.name}`}
                        disabled={i === orderedRoutes.length - 1}
                        onClick={() => moveSidebarRoute(i, 1)}
                      />
                      <Switch
                        size="small"
                        checked={!isHidden}
                        disabled={!hideable}
                        onChange={(checked) => setSidebarHidden(r.id, checked)}
                      />
                      <span className="text-xs text-app-text-5 w-16">
                        {hideable ? (isHidden ? '已隐藏' : '显示') : '常显'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </Modal>
            <Section
              name="library"
              titleIcon={<FolderOutlined />}
            >
              <div data-guide="settings-library">
              <div data-setting="thumbnails" className="flex items-center flex-wrap gap-3">
                <Button
                  danger
                  onClick={async () => {
                    try {
                      await clearThumbCache();
                      message.success('缩略图缓存已清除');
                      refreshCacheStats();
                    } catch (err: unknown) {
                      message.error(
                        `清除失败：${getErrorMessage(err) || '未知原因'}`,
                      );
                    }
                  }}
                >
                  清除缩略图缓存
                </Button>
                <Button
                  loading={thumbCache.running}
                  onClick={() =>
                    thumbCache.running
                      ? thumbCache.cancel()
                      : thumbCache.start()
                  }
                >
                  {thumbCache.running ? '取消生成' : '一键生成缩略图缓存'}
                </Button>
                <span className="text-sm text-app-text-4 shrink-0 whitespace-nowrap">
                  当前缓存：
                  {cacheStats
                    ? `${formatBytes(cacheStats.totalBytes)}（${cacheStats.fileCount} 个文件）`
                    : '计算中…'}
                </span>
              </div>
              <p className="text-sm text-app-text-5 mt-2">{thumbStatusText}</p>
              <p className="text-sm text-app-text-5 mt-1">
                本地库浏览时会为图片生成缩略图缓存（存于应用数据目录
                thumb-cache）。可一键为现有图片预生成，之后浏览不再有初次载入卡顿；清除后下次浏览会重新生成，不影响原始文件。
              </p>
              <div className="mt-4 pt-4 border-t-[1px] border-app-border-1">
                <div data-setting="trace" className="flex items-center gap-3">
                  <Button
                    type="primary"
                    loading={trace.running}
                    onClick={() =>
                      trace.running ? trace.cancel() : trace.start()
                    }
                  >
                    {trace.running ? '取消溯源' : '重新溯源本地库（联网）'}
                  </Button>
                  <span className="text-sm text-app-text-4">
                    {traceStatusText}
                  </span>
                </div>
                <div data-setting="rename" className="mt-3 flex items-center gap-3">
                  <Button
                    type="primary"
                    loading={archiverRename.running}
                    onClick={() =>
                      archiverRename.running
                        ? archiverRename.cancel()
                        : archiverRename.start()
                    }
                  >
                    {archiverRename.running
                      ? '取消回溯'
                      : '回溯归档站文件名（联网）'}
                  </Button>
                  <span className="text-sm text-app-text-4">
                    {archiverRenameStatusText}
                  </span>
                </div>
                <div data-setting="covers" className="mt-3 flex items-center gap-3">
                  <Button
                    loading={videoCover.running}
                    onClick={() =>
                      videoCover.running
                        ? videoCover.cancel()
                        : videoCover.start()
                    }
                  >
                    {videoCover.running ? '取消' : '批量生成视频封面'}
                  </Button>
                  <span className="text-sm text-app-text-4">
                    {videoCoverStatusText}
                  </span>
                </div>
                <p className="text-sm text-app-text-5 mt-2">
                  视频封面用系统 ffmpeg 取首帧（约 0.15 秒/个，需已安装 ffmpeg
                  并在 PATH 中）；没 ffmpeg
                  时回退在线封面。浏览时命中缓存即秒开，
                  也可用上面的按钮批量预生成。
                </p>
              </div>
              </div>
            </Section>
            <Section
              name="split"
              titleIcon={<ScissorOutlined />}
            >
              <div
                className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm"
                data-guide="settings-split"
              >
                <label className="flex items-center gap-2">
                  <span className="text-app-text-4">切割方向</span>
                  <Segmented
                    size="small"
                    value={splitCfg.direction}
                    onChange={(v) => updateOne('split', 'direction', v)}
                    options={[
                      { label: '左右切（竖条）', value: 'horizontal' },
                      { label: '上下切（横条）', value: 'vertical' },
                    ]}
                  />
                </label>
                <label
                  className="flex items-center gap-2"
                  title="本地库 / fig-memo / 时间流 右键图片「复制切割图像」时按此预设切割；结果以文件形式进剪贴板（粘贴即 N 张图）"
                >
                  <span className="text-app-text-4">切割条数</span>
                  <InputNumber
                    size="small"
                    min={2}
                    max={20}
                    value={splitCfg.parts}
                    onChange={(v) => updateOne('split', 'parts', v ?? 4)}
                  />
                </label>
                <label
                  className="flex items-center gap-2"
                  title="开启后除图片外，还会把「作者ID / 原文链接」以文本形式一并写入剪贴板"
                >
                  <span className="text-app-text-4">附带作者 / 原帖信息</span>
                  <Switch
                    size="small"
                    checked={splitCfg.appendSourceInfo === true}
                    onChange={(v) => updateOne('split', 'appendSourceInfo', v)}
                  />
                </label>
              </div>
            </Section>
            <Section
              name="timeline"
              titleIcon={<ClockCircleOutlined />}
            >
              <div
                className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm"
                data-guide="settings-timeline"
              >
                <label
                  className="flex items-center gap-2"
                  title="时间流每条正文超过此字数即折叠"
                >
                  <span className="text-app-text-4">正文最大字数</span>
                  <InputNumber
                    size="small"
                    min={20}
                    max={5000}
                    value={timelineCfg.maxTextLen}
                    onChange={(v) =>
                      updateOne('timeline', 'maxTextLen', v ?? 200)
                    }
                  />
                </label>
                <label
                  className="flex items-center gap-2"
                  title="时间流每条最多展示的图片数，超出折叠"
                >
                  <span className="text-app-text-4">单条最大图片数</span>
                  <InputNumber
                    size="small"
                    min={1}
                    max={50}
                    value={timelineCfg.maxImages}
                    onChange={(v) => updateOne('timeline', 'maxImages', v ?? 6)}
                  />
                </label>
                <label
                  className="flex items-center gap-2"
                  title="时间流展示最近多少天的内容（1~30，默认 7）"
                >
                  <span className="text-app-text-4">保留天数</span>
                  <InputNumber
                    size="small"
                    min={1}
                    max={30}
                    value={timelineCfg.rangeDays ?? 7}
                    onChange={(v) => updateOne('timeline', 'rangeDays', v ?? 7)}
                  />
                </label>
              </div>
            </Section>
            <Section
              name="imageSearch"
              titleIcon={<SearchOutlined />}
            >
              <div data-guide="settings-image-search">
                <p className="text-sm text-app-text-4 mb-3">
                  搜索引擎：<strong>Google Lens</strong>
                  （右键图片 →「以图搜图」；本地图会先上传取公开地址再打开结果）
                </p>
                <div className="flex items-center flex-wrap gap-3">
                  <span className="font-medium">资源管理器右键</span>
                  <Switch
                    checked={imageSearchCfg.explorerMenu === true}
                    onChange={onToggleExplorer}
                  />
                  <Button
                    size="small"
                    danger
                    disabled={imageSearchCfg.explorerMenu === false}
                    onClick={() => onToggleExplorer(false)}
                  >
                    去除右键菜单
                  </Button>
                  <span className="text-sm text-app-text-5">
                    导航测试版只保存偏好，不会添加或移除 Windows 右键菜单。
                  </span>
                </div>
              </div>
            </Section>
            <Section name="proxy" titleIcon={<GlobalOutlined />}>
              <div data-guide="settings-proxy">
                <div className="mb-2 flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
                  <label className="flex items-center gap-2">
                    <span>启用代理</span>
                    <Switch
                      size="small"
                      checked={proxyCfg.enable}
                      onChange={async (v) => {
                        await takeOverFromBuiltin();
                        await updateOne('proxy', 'enable', v);
                      }}
                    />
                  </label>
                  <label
                    className="flex items-center gap-2"
                    title="自动使用系统代理；若代理未生效，可能是代理软件没设置系统代理，此时请手动填代理地址"
                  >
                    <span>使用系统代理</span>
                    <Switch
                      size="small"
                      checked={proxyCfg.useSystem}
                      onChange={async (v) => {
                        await takeOverFromBuiltin();
                        await updateOne('proxy', 'useSystem', v);
                      }}
                    />
                  </label>
                </div>
                <div
                  className="mb-3 text-xs leading-relaxed"
                  data-guide="settings-proxy-status"
                >
                  {!proxyCfg.enable ? (
                    <span className="text-app-text-5">
                      当前未启用代理（Pawchive / hpoi
                      等可直连站点不受影响；访问 X / pixiv
                      等通常需要先配置代理）
                    </span>
                  ) : proxyCfg.useSystem ? (
                    systemProxyUrl ? (
                      <span className="text-green-600">
                        已检测到系统代理：{systemProxyUrl}
                        （将自动使用，无需手动填写地址）
                      </span>
                    ) : (
                      <span className="text-orange-500">
                        未检测到系统代理：请在代理软件里开启「系统代理」，或关闭「使用系统代理」后手动填写对应端口 / 改用下方内置代理
                      </span>
                    )
                  ) : (
                    <span className="text-app-text-5">
                      手动代理：端口需与代理软件的 HTTP /
                      混合端口一致（Clash 默认 7890，v2rayN 默认
                      10809；内置代理默认 7899）
                    </span>
                  )}
                </div>
              </div>
              <div
                className="flex flex-wrap items-center gap-2"
                data-guide="settings-proxy-address"
              >
                <span className="shrink-0 text-sm text-app-text-4">
                  代理地址
                </span>
                <Input
                  style={{ maxWidth: 380 }}
                  value={proxyUrlDraft}
                  disabled={proxyCfg.enable && proxyCfg.useSystem}
                  title={
                    proxyCfg.enable && proxyCfg.useSystem
                      ? '当前使用系统代理，地址自动读取；需要手动填写请先关闭「使用系统代理」'
                      : undefined
                  }
                  placeholder="http://127.0.0.1:7890"
                  onChange={(e) => setProxyUrlDraft(e.target.value)}
                  onBlur={async () => {
                    const val = proxyUrlDraft.trim();
                    if (val && !/^http:\/\/.+/i.test(val)) {
                      message.error(
                        '代理地址格式不正确，示例：http://127.0.0.1:7890',
                      );
                      setProxyUrlDraft(proxyCfg.url);
                      return;
                    }
                    await takeOverFromBuiltin();
                    await updateOne('proxy', 'url', val);
                  }}
                />
                <Button
                  size="small"
                  loading={proxyTesting}
                  onClick={onTestProxy}
                  data-guide="settings-proxy-test"
                >
                  测试代理连接
                </Button>
              </div>
              <div className="mt-4 border-t border-app-border-2 pt-3">
                <div
                  className="mb-2 flex flex-wrap items-center gap-2 text-sm"
                  data-guide="settings-builtin-proxy"
                >
                  <span className="font-medium text-app-text-2">
                    内置代理（Clash 订阅）
                  </span>
                  {clashCoreInstalled ? (
                    <>
                      <span className="text-xs text-app-text-5">
                        内核 {clashCoreVersion} 已就绪
                      </span>
                      <Button
                        size="small"
                        loading={clashInstalling}
                        onClick={installCore}
                      >
                        重装内核
                      </Button>
                    </>
                  ) : (
                    <>
                      <span className="text-xs text-app-text-5">
                        内核未安装
                      </span>
                      <Button
                        size="small"
                        type="primary"
                        loading={clashInstalling}
                        onClick={installCore}
                      >
                        安装内核
                      </Button>
                      {clashInstalling && clashInstallPct >= 0 && (
                        <span className="text-xs text-app-text-5">
                          {clashInstallPct}%
                        </span>
                      )}
                    </>
                  )}
                </div>
                <div data-setting="clash-url" className="mb-2 flex items-center gap-2">
                  <span className="shrink-0 text-sm text-app-text-4">
                    订阅链接
                  </span>
                  <Input
                    style={{ maxWidth: 480 }}
                    value={builtinSubDraft}
                    placeholder="https://example.com/subscribe?token=..."
                    onChange={(e) => setBuiltinSubDraft(e.target.value)}
                    onBlur={onSubBlur}
                  />
                </div>
                <div data-setting="clash-options" className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
                  <label
                    className="flex items-center gap-2"
                    title="启用后应用自带 mihomo 核心，用上面的 Clash 订阅节点代理所有请求（会临时覆盖上面的系统/手动代理，关闭时自动还原）"
                  >
                    <span>启用</span>
                    <Switch
                      size="small"
                      checked={builtinCfg.enable === true}
                      loading={clashBusy}
                      disabled={!clashCoreInstalled}
                      onChange={onToggleBuiltin}
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <span className="text-app-text-4">本地端口</span>
                    <InputNumber
                      size="small"
                      min={1024}
                      max={65535}
                      value={builtinCfg.port ?? 7899}
                      onChange={(v) =>
                        updateOne('builtinProxy', 'port', v ?? 7899)
                      }
                    />
                  </label>
                  <Button
                    size="small"
                    disabled={builtinCfg.enable !== true}
                    loading={clashBusy}
                    onClick={onRefreshBuiltin}
                  >
                    刷新订阅
                  </Button>
                  <span className="text-xs text-app-text-5" title={clashNotice || undefined}>
                    {clashRunning ? '运行中' : '未运行'}
                  </span>
                </div>
                {clashRunning && (
                  <div data-setting="nodes" className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                    <span className="shrink-0 text-app-text-4">节点</span>
                    <Select
                      size="small"
                      style={{ minWidth: 320 }}
                      value={clashNow || undefined}
                      placeholder="加载中…"
                      showSearch
                      options={clashNodes.map((n) => {
                        const d = clashDelays[n];
                        return {
                          label:
                            d === undefined
                              ? n
                              : d < 0
                                ? `${n} · 超时`
                                : `${n} · ${d}ms`,
                          value: n,
                        };
                      })}
                      onChange={(v) => void clashSelect(v)}
                    />
                    <Button
                      size="small"
                      loading={clashTesting}
                      onClick={() => void refreshClashNodes()}
                    >
                      刷新节点 / 测速
                    </Button>
                    <span className="text-xs text-app-text-5">
                      AUTO = 自动测速选最快并自动切换；选具体节点则固定用它
                    </span>
                  </div>
                )}
                {clashTraffic && clashTraffic.total > 0 && (
                  <div className="mt-2">
                    <div className="mb-1 text-xs text-app-text-4">
                      订阅流量：已用{' '}
                      {formatBytes(clashTraffic.upload + clashTraffic.download)}{' '}
                      / {formatBytes(clashTraffic.total)}，剩余{' '}
                      {formatBytes(
                        Math.max(
                          0,
                          clashTraffic.total -
                            clashTraffic.upload -
                            clashTraffic.download,
                        ),
                      )}
                      {clashTraffic.expire > 0
                        ? ` · 到期 ${new Date(
                            clashTraffic.expire * 1000,
                          ).toLocaleDateString()}`
                        : ''}
                    </div>
                    <Progress
                      percent={Math.min(
                        100,
                        Math.round(
                          ((clashTraffic.upload + clashTraffic.download) /
                            clashTraffic.total) *
                            100,
                        ),
                      )}
                      size="small"
                      showInfo={false}
                      strokeColor={
                        (clashTraffic.upload + clashTraffic.download) /
                          clashTraffic.total >
                        0.9
                          ? '#ff4d4f'
                          : undefined
                      }
                    />
                  </div>
                )}
                <div className="mt-1 text-xs text-app-text-5">
                  {!clashCoreInstalled
                    ? '先点「安装内核」下载核心（约 30MB，不随安装包分发），再填订阅链接、打开「启用」。'
                    : builtinCfg.enable === true
                      ? clashRunning ? '应用请求通过内置代理。' : '代理未连接，请刷新订阅。'
                      : '先填订阅链接，再打开「启用」。启用后应用所有请求走本地端口，核心拉取订阅需几秒。'}
                </div>
              </div>
            </Section>
            <Section name="app">
              <div
                className="mb-3 flex flex-wrap items-center gap-2 text-sm"
                data-guide="settings-theme"
              >
                <span className="text-app-text-4">界面主题</span>
                <Radio.Group
                  size="small"
                  value={normalizeThemePreference(appCfg.theme)}
                  onChange={(e) => updateOne('app', 'theme', e.target.value)}
                  options={THEME_OPTIONS}
                />
                <span className="text-xs text-app-text-5">
                  浅色 / 深色立即生效；跟随主题会随系统深色模式自动切换
                </span>
              </div>
              <div
                data-guide="settings-spectator"
                className="mb-3 flex items-center gap-2 text-sm"
              >
                <span>超级旁观者模式</span>
                <Switch
                  size="small"
                  checked={appCfg.spectator === true}
                  onChange={(v) => updateOne('app', 'spectator', v)}
                />
                <span className="text-xs text-app-text-5">
                  开启后不自动下载（订阅/追新只更新列表与时间流），主色变粉提醒
                </span>
              </div>
              <div
                data-guide="settings-app-extra"
                className="mb-3 flex flex-wrap items-center gap-2 text-sm"
              >
                <span className="text-app-text-4">关闭窗口时</span>
                <Radio.Group
                  size="small"
                  value={appCfg.closeAction}
                  onChange={(e) =>
                    updateOne('app', 'closeAction', e.target.value)
                  }
                  options={[
                    { label: '最小化到托盘', value: 'minimize' },
                    { label: '退出', value: 'exit' },
                    { label: '每次询问', value: 'ask' },
                  ]}
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm">
                <label
                  data-setting="startup"
                  className="flex items-center gap-2"
                  title="导航测试版只保存偏好，不改动 Windows 启动项"
                >
                  <span>开机自启动（测试版仅保存偏好）</span>
                  <Switch
                    size="small"
                    checked={appCfg.autoStart}
                    onChange={(v) => {
                      updateOne('app', 'autoStart', v);
                      invoke('set_auto_start', { enabled: v }).catch((err) =>
                        log.error('Set autostart failed', err),
                      );
                    }}
                  />
                </label>
                <label
                  data-setting="remember"
                  className="flex items-center gap-2"
                  title="开启：按「关闭窗口时」直接执行不再询问；关闭：每次点 X 都弹询问框"
                >
                  <span>记住关闭选择</span>
                  <Switch
                    size="small"
                    checked={appCfg.rememberCloseChoice}
                    onChange={(v) => updateOne('app', 'rememberCloseChoice', v)}
                  />
                </label>
                <label
                  data-setting="logs"
                  className="flex items-center gap-2"
                  title="日志体积可能较大，出问题时再开；开启后需重启"
                >
                  <span>记录日志文件</span>
                  <Switch
                    size="small"
                    checked={appCfg.writeLogs}
                    onChange={(v) => updateOne('app', 'writeLogs', v)}
                  />
                </label>
                <Button
                  size="small"
                  onClick={async () => {
                    await showInFolder(await path.appLogDir());
                  }}
                >
                  打开日志文件夹
                </Button>
              </div>
            </Section>
            <Section name="agent-snapshot">
              <div className="space-y-2" data-guide="settings-agent">
                <div className="flex flex-wrap items-center gap-2">
                  <AgentConnectButtons />
                  {assistantAccess !== undefined && (
                    <Button
                      size="small"
                      onClick={() => useSettingsStore.setState({ assistantAccess: undefined })}
                    >
                      {assistantAccess ? '撤销助手授权' : '重新询问助手权限'}
                    </Button>
                  )}
                  <Button
                    size="small"
                    onClick={async () => {
                      try {
                        const directory = await dialog.open({
                          directory: true,
                          multiple: false,
                          title: '选择智能体收件目录',
                        });
                        if (typeof directory === 'string' && directory !== agentDirectory) {
                          setAgentDirectory(directory);
                        }
                      } catch {
                        message.error('无法选择收件目录');
                      }
                    }}
                  >
                    选择收件目录
                  </Button>
                  {agentDirectory && (
                    <>
                      <span className="break-all text-sm text-app-text-4">{agentDirectory}</span>
                      <Button
                        size="small"
                        onClick={() => setAgentDirectory('')}
                      >
                        清除收件目录
                      </Button>
                    </>
                  )}
                </div>
                {agentDirectory && (
                  <div className="space-y-2 pt-2">
                    <div data-setting="live" className="flex items-start gap-3">
                      <Switch
                        aria-label="实时访问"
                        checked={agentLiveAccess}
                        onChange={setAgentLiveAccess}
                      />
                      <div>
                        <div>实时访问</div>
                        <p className="text-xs text-app-text-4">允许智能体查看当前页面、订阅和下载，切换页面、搜索 HPOI 和测试代理。请使用自己信任的本机收件目录。</p>
                      </div>
                    </div>
                    {agentLiveAccess && (
                      <div data-setting="library-permission" className="space-y-1">
                        <div>本地库权限</div>
                        <Radio.Group
                          aria-label="本地库权限"
                          size="small"
                          value={agentLibraryPermission}
                          onChange={(event) => updateOne('agentSnapshot', 'libraryPermission', event.target.value)}
                          options={[
                            { label: '只读', value: 'read' },
                            { label: '逐次确认', value: 'confirm' },
                            { label: '完全权限', value: 'full' },
                          ]}
                        />
                        <p className="text-xs text-app-text-4">只读可查询作者目录和疑似重复项。逐次确认会预览复制、移动或删除的目录。完全权限允许智能体在已配置的库根中直接操作，删除的目录进入 Windows 回收站。</p>
                      </div>
                    )}
                    {agentLiveAccess && (
                      <div data-setting="hpoi-permission" className="space-y-1">
                        <div>HPOI 更正权限</div>
                        <Radio.Group
                          aria-label="HPOI 更正权限"
                          size="small"
                          value={agentHpoiMatchActions ? 'direct' : 'confirm'}
                          onChange={(event) => updateOne('agentSnapshot', 'allowHpoiMatchActions', event.target.value === 'direct')}
                          options={[
                            { label: '逐次确认', value: 'confirm' },
                            { label: '完全权限', value: 'direct' },
                          ]}
                        />
                        <p className="text-xs text-app-text-4">逐次确认会预览待替换的词条。完全权限授权智能体直接替换当前 fig-memo 文章的 HPOI 关联。</p>
                      </div>
                    )}
                    {agentLiveAccess && (
                      <div data-setting="actions" className="flex items-start gap-3">
                        <Switch
                          aria-label="允许直接刷新订阅和重试下载"
                          checked={agentDownloadActions}
                          onChange={(enabled) => updateOne('agentSnapshot', 'allowDownloadActions', enabled)}
                        />
                        <div>
                          <div>允许直接刷新订阅和重试下载</div>
                          <p className="text-xs text-app-text-4">开启后这两项可直接执行。关闭时由 P-Spider 弹窗确认。</p>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </Section>
            <Section name="pixiv">
              <div className="space-y-3" data-guide="settings-pixiv-login">
                <div>
                  <div className="mb-1 text-sm font-bold">
                    浏览器登录（推荐）
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="primary" onClick={onPixivOpenLogin}>
                      打开 pixiv 登录页
                    </Button>
                    <Input
                      style={{ width: 420 }}
                      value={pixivCode}
                      onChange={(e) => setPixivCode(e.target.value)}
                      onPressEnter={onPixivComplete}
                      placeholder="登录后地址栏的 pixiv://account/login?code=…（整段粘贴即可）"
                      autoComplete="off"
                    />
                    <Button
                      loading={pixivLoginBusy}
                      disabled={!pixivCode}
                      onClick={onPixivComplete}
                    >
                      完成登录
                    </Button>
                  </div>
                  <p className="mt-1 text-xs text-app-text-5">
                    点「打开 pixiv 登录页」，在浏览器中完成验证。
                    <b>导航测试版不注册系统回调，浏览器可能打开其他版本。</b>
                    如获得 pixiv://account/login?code=… 地址，请尽快粘贴完整地址并点「完成登录」。
                    请勿分享该地址或令牌。
                  </p>
                </div>

                <Divider className="!my-2">高级 / 兜底</Divider>

                <div data-setting="token">
                  <div className="mb-1 text-sm font-bold">
                    refresh_token（可选，长期有效）
                  </div>
                  <Input.Password
                    value={pixivToken}
                    onChange={(e) => setPixivToken(e.target.value)}
                    placeholder="粘贴 pixiv 的 refresh_token"
                    autoComplete="off"
                  />
                </div>
                <div data-setting="logout" className="flex flex-wrap items-center gap-2">
                  <Button loading={pixivBusy} onClick={savePixiv}>
                    保存并校验 refresh_token
                  </Button>
                  <Button danger onClick={clearPixiv}>
                    清除登录
                  </Button>
                  {pixivCfg.userId ? (
                    <span className="flex items-center gap-1 text-sm text-app-text-4">
                      <Avatar size={20} src={pixivSelfAvatar} />
                      已登录：{pixivCfg.userName}（@{pixivCfg.userAccount} · ID{' '}
                      {pixivCfg.userId}）
                    </span>
                  ) : (
                    <span className="text-sm text-app-text-5">未登录</span>
                  )}
                </div>
              </div>
            </Section>
            <Section name="parukamun">
              <div
                className="flex items-center gap-2 mb-3"
                data-guide="settings-figmemo-enable"
              >
                <span className="font-medium">启用 fig-memo 功能</span>
                <Switch
                  checked={figmemo.featureEnabled}
                  onChange={(v) => figmemo.setFeatureEnabled(v)}
                />
                <span className="text-sm text-app-text-5">
                  开启后可从「资讯」进入 fig-memo
                </span>
              </div>
              <div data-setting="articles" className="flex items-center flex-wrap gap-3">
                <span className="font-medium">fig-memo</span>
                <Button
                  onClick={() =>
                    figmemo.build({
                      fromYear: buildYears?.[0]?.year(),
                      toYear: buildYears?.[1]?.year(),
                    })
                  }
                  loading={
                    figmemo.running && figmemo.progress?.phase === 'building'
                  }
                  disabled={figmemo.running}
                >
                  建库
                </Button>
                <DatePicker.RangePicker
                  picker="year"
                  allowEmpty={[true, true]}
                  value={buildYears as any}
                  onChange={(v) => setBuildYears(v as [Dayjs, Dayjs] | null)}
                  placeholder={['起始年', '结束年']}
                />
                <Button
                  onClick={() => figmemo.checkNow()}
                  loading={
                    figmemo.running && figmemo.progress?.phase === 'checking'
                  }
                  disabled={figmemo.running}
                >
                  刷新
                </Button>
                <span className="text-sm text-app-text-4">
                  {figmemoStatusText}
                </span>
              </div>
              <div data-setting="categories" className="mt-3">
                <div className="text-sm text-app-text-4 mb-1">
                  分类订阅（开关 = 接收该类新文章；「建库」只建已开启的分类）
                </div>
                {figmemoCategories.length === 0 ? (
                  <p className="text-xs text-app-text-6">读取分类中…</p>
                ) : (
                  <ul className="space-y-1">
                    {figmemoCategories.map((c) => (
                      <li
                        key={c.id}
                        className="flex items-center gap-2 text-sm"
                      >
                        <Switch
                          size="small"
                          checked={figmemo.enabledCategories.includes(c.id)}
                          onChange={(checked) =>
                            figmemo.setCategoryEnabled(c.id, checked)
                          }
                        />
                        <span>{c.name}</span>
                        <span className="text-xs text-app-text-5">
                          （{c.count} 篇）
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <p className="text-sm text-app-text-5 mt-2">
                个人自用：订阅 fig-memo（fig-memo-r18.site）。开启分类后每 24
                小时自动检查新文章；「刷新」立即检查；「建库」按已开启分类+年份范围下载现存文章（⚠️
                量大）。标签（分类/厂商/年份/姿势·发型·体型）由站点数据**自动生成**，覆盖全部文章（含未下载），打开
                fig-memo 选项卡时即会刷新。
              </p>
              <div data-setting="tags" className="mt-3 pt-3 border-t-[1px] border-app-border-1">
                <Button
                  loading={rebuildingTags}
                  onClick={() => {
                    modal.confirm({
                      title: '重建标签树',
                      content:
                        '会按当前站点数据重算「厂商」等自动标签（清空后重挂），并删除不再使用的自动标签。用户手动标签不受影响。是否继续？',
                      okText: '开始重建',
                      cancelText: '取消',
                      onOk: async () => {
                        setRebuildingTags(true);
                        try {
                          const removed = await rebuildFigmemoMakerTags();
                          message.success(
                            `重建完成，清理了 ${removed} 个冗余标签`,
                          );
                        } catch (err: unknown) {
                          message.error(
                            `重建失败：${getErrorMessage(err) || '未知原因'}`,
                          );
                        } finally {
                          setRebuildingTags(false);
                        }
                      },
                    });
                  }}
                >
                  重建标签树
                </Button>
                <span className="ml-2 text-sm text-app-text-5">
                  升级/标签错乱时可用（重算自动标签、清理冗余）
                </span>
              </div>
            </Section>
            <Section name="vision">
              <div className="space-y-3">
                <div className="space-y-3" data-guide="settings-wd14">
                  <div className="flex items-center gap-2 flex-wrap text-sm">
                    <span>引擎</span>
                    <Select
                      style={{ width: 240 }}
                      value={visionCfg.engine || 'builtin'}
                      onChange={(v: string) => updateOne('vision', 'engine', v)}
                      options={[
                        { label: '内置（CPU，开箱即用）', value: 'builtin' },
                        { label: '外挂 Python（GPU，进阶）', value: 'external' },
                      ]}
                    />
                  </div>
                  <div className="flex items-center gap-2 flex-wrap text-sm">
                    <span>模型</span>
                    <Select
                      style={{ width: 300 }}
                      value={visionCfg.model || 'wd-swinv2-tagger-v3'}
                      onChange={(v: string) => {
                        updateOne('vision', 'model', v);
                        refreshModelReady(v);
                      }}
                      options={WD14_MODELS.map((m) => ({
                        label: `${m.label} · ${m.size}`,
                        value: m.id,
                      }))}
                    />
                    <Button
                      type="primary"
                      loading={modelDownloading}
                      onClick={onDownloadModel}
                    >
                      下载模型
                    </Button>
                    {modelReadyState === true && (
                      <span className="text-xs text-green-600">已就绪</span>
                    )}
                    {modelReadyState === false && (
                      <span className="text-xs text-amber-500">未下载</span>
                    )}
                  </div>
                </div>
                {modelDownloading && modelDl && (
                  <div className="text-xs text-app-text-4">
                    <Progress
                      percent={
                        modelDl.total
                          ? Math.round(
                              (modelDl.downloaded / modelDl.total) * 100,
                            )
                          : 0
                      }
                      size="small"
                    />
                    {modelDl.file === 'model' ? '模型' : '标签'}：
                    {formatMB(modelDl.downloaded)} /{' '}
                    {modelDl.total ? formatMB(modelDl.total) : '…'}
                  </div>
                )}
                <div data-setting="model-path" className="flex items-center gap-2 text-sm">
                  <span className="w-24 shrink-0 text-app-text-4">
                    模型目录
                  </span>
                  <Input
                    value={visionCfg.modelDir || ''}
                    onChange={(e) =>
                      updateOne('vision', 'modelDir', e.target.value)
                    }
                    placeholder="默认 <保存目录>\p-spider-wd14"
                  />
                </div>
                {(visionCfg.engine || 'builtin') === 'external' && (
                  <>
                    <div data-setting="python" className="flex items-center gap-2 text-sm">
                      <span className="w-24 shrink-0 text-app-text-4">
                        Python
                      </span>
                      <Input
                        value={visionCfg.pythonPath || ''}
                        onChange={(e) =>
                          updateOne('vision', 'pythonPath', e.target.value)
                        }
                        placeholder="python.exe 路径（用于创建 venv）"
                      />
                    </div>
                    <div className="flex items-center gap-2 flex-wrap text-sm">
                      <span className="w-24 shrink-0 text-app-text-4">
                        脚本
                      </span>
                      <Input
                        value={visionCfg.scriptPath || ''}
                        onChange={(e) =>
                          updateOne('vision', 'scriptPath', e.target.value)
                        }
                        placeholder="wd14_serve.py 路径"
                      />
                      <Button loading={extSetupBusy} onClick={onSetupExternal}>
                        一键安装依赖
                      </Button>
                    </div>
                    {extSetup && (
                      <div className="text-xs text-app-text-4">
                        <Progress
                          percent={
                            extSetup.total
                              ? Math.round(
                                  (extSetup.step / extSetup.total) * 100,
                                )
                              : 0
                          }
                          size="small"
                        />
                        ({extSetup.step}/{extSetup.total}) {extSetup.message}
                      </div>
                    )}
                    <div className="flex items-center gap-2 text-sm">
                      <span className="w-24 shrink-0 text-app-text-4">
                        CUDA 库目录
                      </span>
                      <Input
                        value={visionCfg.cudaLibPath || ''}
                        onChange={(e) =>
                          updateOne('vision', 'cudaLibPath', e.target.value)
                        }
                        placeholder="ComfyUI torch\lib（可空，空则用 CPU）"
                      />
                    </div>
                    <p className="text-xs text-app-text-5">
                      一键安装：写脚本 → 建 venv → pip 装
                      onnxruntime-gpu（需网络/代理）。无 CUDA 时自动回退 CPU。
                    </p>
                  </>
                )}
                <div data-setting="samples" className="flex items-center gap-2 flex-wrap text-sm">
                  <span>每篇取图数</span>
                  <Select
                    style={{ width: 120 }}
                    value={visionCfg.imagesPerPost || '5'}
                    onChange={(v: string) =>
                      updateOne('vision', 'imagesPerPost', v)
                    }
                    options={[
                      { label: '1 张（快）', value: '1' },
                      { label: '5 张', value: '5' },
                      { label: '全量', value: 'all' },
                    ]}
                  />
                  <span className="text-xs text-app-text-5">
                    设置调大后，已识别的文章会按新取图数重跑
                  </span>
                </div>
                <div data-setting="release" className="flex items-center gap-2 flex-wrap text-sm">
                  <Button onClick={onReleaseVision}>释放模型 / 停止进程</Button>
                  <span className="text-xs text-app-text-5">
                    内置模型空闲 5 分钟自动卸载；不点识别不占 CPU
                  </span>
                </div>
                <p className="text-xs text-app-text-5">
                  内置引擎无需 Python，模型按需下载（hf-mirror）。fig-memo
                  列表右下角 ⚡ 识别、⚙ 视觉标签筛选。
                </p>
              </div>
            </Section>
            <Section name="storage">
              <div data-setting="cleanup" className="space-y-2">
                <div className="text-sm text-app-text-4">
                  缓存占用：
                  {formatStorage(
                    storageTotal(
                      storageUsage || {
                        logs: 0,
                        thumb: 0,
                        wd14: 0,
                        split: 0,
                        backups: 0,
                      },
                    ),
                  )}
                </div>
                {storageUsage && (
                  <div className="text-xs text-app-text-5">
                    日志 {formatStorage(storageUsage.logs)} · 缩略图{' '}
                    {formatStorage(storageUsage.thumb)} · WD14 临时图{' '}
                    {formatStorage(storageUsage.wd14)} · 旧备份{' '}
                    {formatStorage(storageUsage.backups)}
                  </div>
                )}
                <div className="flex items-center gap-2">
                  <Button
                    danger
                    loading={clearingStorage}
                    onClick={onClearStorage}
                  >
                    清理缓存
                  </Button>
                  <Button onClick={refreshStorageUsage}>刷新占用</Button>
                </div>
                <p className="text-xs text-app-text-5">
                  清理：日志、缩略图缓存、WD14
                  临时图、图片切割临时、旧备份文件（.bak-*/
                  .pre-import）。不影响已下载数据。
                </p>
              </div>
            </Section>
            <Section name="moeyo">
              <div
                className="flex items-center gap-2 mb-3"
                data-guide="settings-moeyo-enable"
              >
                <span className="font-medium">启用 moeyo 功能</span>
                <Switch
                  checked={moeyo.featureEnabled}
                  onChange={(v) => moeyo.setFeatureEnabled(v)}
                />
                <span className="text-sm text-app-text-5">
                  开启后可从「资讯」进入 moeyo
                </span>
              </div>
              <div data-setting="articles" className="flex items-center flex-wrap gap-3">
                <span className="font-medium">moeyo</span>
                <Button
                  onClick={() =>
                    moeyo.build({
                      fromYear: moeyoBuildYears?.[0]?.year(),
                      toYear: moeyoBuildYears?.[1]?.year(),
                    })
                  }
                  loading={
                    moeyo.running && moeyo.progress?.phase === 'building'
                  }
                  disabled={moeyo.running}
                >
                  建库
                </Button>
                <DatePicker.RangePicker
                  picker="year"
                  allowEmpty={[true, true]}
                  value={moeyoBuildYears as any}
                  onChange={(v) =>
                    setMoeyoBuildYears(v as [Dayjs, Dayjs] | null)
                  }
                  placeholder={['起始年', '结束年']}
                />
                <Button
                  onClick={() => moeyo.checkNow()}
                  loading={
                    moeyo.running && moeyo.progress?.phase === 'checking'
                  }
                  disabled={moeyo.running}
                >
                  刷新
                </Button>
                <span className="text-sm text-app-text-4">
                  {moeyoStatusText}
                </span>
              </div>
              <div data-setting="categories" className="mt-3">
                <div className="text-sm text-app-text-4 mb-1">
                  分类订阅（开关 = 接收该类新文章；「建库」只建已开启的分类）
                </div>
                {moeyoCategories.length === 0 ? (
                  <p className="text-xs text-app-text-6">读取分类中…</p>
                ) : (
                  <ul className="space-y-1">
                    {moeyoCategories.map((c) => (
                      <li
                        key={c.id}
                        className="flex items-center gap-2 text-sm"
                      >
                        <Switch
                          size="small"
                          checked={moeyo.enabledCategories.includes(c.id)}
                          onChange={(checked) =>
                            moeyo.setCategoryEnabled(c.id, checked)
                          }
                        />
                        <span>{c.name}</span>
                        <span className="text-xs text-app-text-5">
                          （{c.count} 篇）
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="mt-3" data-guide="settings-moeyo-timeline">
                <div className="text-sm text-app-text-4 mb-1">
                  进「时间流」的分类（不勾选的分类不会作为新记事出现在时间流；全部不勾
                  = 都不进）
                </div>
                {moeyoCategories.length === 0 ? (
                  <p className="text-xs text-app-text-6">读取分类中…</p>
                ) : (
                  <Checkbox.Group
                    options={moeyoCategories.map((c) => ({
                      label: c.name,
                      value: c.id,
                    }))}
                    value={timelineCats}
                    onChange={(vals) =>
                      updateOne(
                        'timeline',
                        'moeyoCategoryIds',
                        vals as number[],
                      )
                    }
                  />
                )}
              </div>
              <p className="text-sm text-app-text-5 mt-2">
                订阅 moeyo（moeyo.com）。开启分类后每 24
                小时自动检查新文章；「刷新」立即检查；「建库」按已开启分类下载现存文章（⚠️
                量大）。标签（分类/厂商/年份）由站点数据**自动生成**，覆盖全部文章（含未下载）。
              </p>
            </Section>
            <Section name="hpoi">
              <div
                className="flex items-center gap-2 mb-3"
                data-guide="settings-hpoi-enable"
              >
                <span className="font-medium">启用 hpoi 情报</span>
                <Switch
                  checked={intel.featureEnabled}
                  onChange={(v) => intel.setFeatureEnabled(v)}
                />
                <span className="text-sm text-app-text-5">
                  开启后可从「资讯」进入 HPOI，动态也会显示 HPOI 情报
                </span>
              </div>
              <div data-guide="settings-hpoi-timeline">
                <div data-guide="settings-hpoi-categories">
                  <div className="text-sm text-app-text-4 mb-1">
                    进「时间流」的分类（可多选；**都不勾 = 时间流不显示 hpoi**）
                  </div>
                  <Checkbox.Group
                    value={intel.categoryIds}
                    onChange={(vals) => intel.setCategoryIds(vals as number[])}
                    options={[
                      { label: '手办', value: 100 },
                      { label: '动漫模型', value: 200 },
                      { label: 'Doll娃娃', value: 300 },
                      { label: '毛绒布偶', value: 400 },
                      { label: '真实模型', value: 500 },
                    ]}
                  />
                </div>
                <div className="flex items-center gap-2 mt-3">
                  <span className="font-medium">只看收藏相关</span>
                  <Switch
                    checked={intel.favoritesOnly}
                    onChange={(v) => intel.setFavoritesOnly(v)}
                  />
                  <span className="text-sm text-app-text-5">
                    时间流只显示「已收藏」词条、或其关联的厂商/作品/角色等有新情报的条目
                  </span>
                </div>
              </div>
              <div
                className="mt-4 pt-3 border-t-[1px] border-app-border-1"
                data-guide="settings-hpoi-login"
              >
                <div className="font-medium mb-2">
                  hpoi 登录（访问 R18 / 收藏等）
                </div>
                {hpoiAuth.utoken ? (
                  <div className="flex items-center gap-2">
                    <span className="text-sm">
                      已登录
                      {hpoiAuth.userName ? `：${hpoiAuth.userName}` : ''}
                    </span>
                    <Button
                      size="small"
                      danger
                      onClick={() => {
                        hpoiAuth.logout();
                        message.success('已退出 hpoi');
                      }}
                    >
                      退出
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Segmented
                      value={hpoiUseEmail ? 'email' : 'phone'}
                      onChange={(v) => setHpoiUseEmail(v === 'email')}
                      options={[
                        { label: '手机号', value: 'phone' },
                        { label: '邮箱', value: 'email' },
                      ]}
                    />
                    <Input
                      value={hpoiAccount}
                      onChange={(e) => setHpoiAccount(e.target.value)}
                      placeholder={hpoiUseEmail ? '邮箱' : '手机号'}
                      style={{ width: 180 }}
                    />
                    <Input.Password
                      value={hpoiPassword}
                      onChange={(e) => setHpoiPassword(e.target.value)}
                      placeholder="密码"
                      style={{ width: 180 }}
                    />
                    <Button
                      type="primary"
                      loading={hpoiLogging}
                      onClick={doHpoiLogin}
                    >
                      登录
                    </Button>
                  </div>
                )}
              </div>
              <div
                data-guide="settings-hpoi-index"
                className="mt-4 pt-3 border-t-[1px] border-app-border-1"
              >
                <div className="flex items-center gap-2 mb-2">
                  <span className="font-medium">离线索引（搜索加速）</span>
                  {hpoiIndexMeta ? (
                    <span className="text-sm text-green-600">
                      已安装：手办{' '}
                      {(hpoiIndexMeta.counts.hobby || 0).toLocaleString()} ·
                      厂商{' '}
                      {(hpoiIndexMeta.counts.company || 0).toLocaleString()} ·
                      作品 {(hpoiIndexMeta.counts.works || 0).toLocaleString()}{' '}
                      · 角色{' '}
                      {(hpoiIndexMeta.counts.charactar || 0).toLocaleString()}
                    </span>
                  ) : (
                    <span className="text-sm text-app-text-5">
                      未安装（搜索走在线，较慢且可能被限流）
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="small"
                    loading={hpoiIndexImporting}
                    onClick={doHpoiIndexImport}
                  >
                    导入索引包…
                  </Button>
                  <Button size="small" onClick={openHpoiIndexDir}>
                    打开索引目录
                  </Button>
                  <Button
                    size="small"
                    type="primary"
                    loading={hpoiSyncing}
                    disabled={!hpoiIndexMeta}
                    onClick={doHpoiSync}
                  >
                    更新词条库（增量）
                  </Button>
                  <span className="text-xs text-app-text-5">
                    索引包（.zip）见 GitHub Release 的「hpoi 种子」可选附件
                  </span>
                </div>
              </div>
              <p className="text-sm text-app-text-5 mt-2">
                hpoi（www.hpoi.net）「最新情报」只读流：制作决定 / 官图更新 /
                预定 / 出荷 / 延期 / 再版。⚠️ 官方 robots.txt 禁抓 /api/，已限速
                + 缓存，请勿高频。
              </p>
            </Section>
          </SettingsTabContext.Provider>
        </div>
      </div>
    </>
  );
};
