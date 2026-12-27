import { Settings } from '../interfaces/Settings';

export const DEFAULT_SETTINGS: Settings = {
  proxy: {
    enable: true,
    url: 'http://127.0.0.1:7890',
    useSystem: true,
  },
  download: {
    saveDirBase: '',
    // 新用户默认按作者名分文件夹（老用户已保存的模板保持不变）
    dirTemplate: '%USER_NAME%',
    fileNameTemplate:
      '%POST_TIME% %USER_SCREEN_NAME% %POST_ID%-%MEDIA_INDEX%%EXT%',
    pawchiveFileNameTemplate: '%MEDIA_INDEX,w=2%_%TITLE%%EXT%',
    sameFileSkip: true,
    gifToRealGif: false,
    autoRetryFailed: true,
  },
  app: {
    writeLogs: false,
    autoStart: true,
    closeAction: 'minimize',
    rememberCloseChoice: true,
    spectator: false,
    // 界面主题：默认保持浅色
    theme: 'light',
  },
  split: {
    direction: 'horizontal',
    parts: 4,
    appendSourceInfo: false,
  },
  timeline: {
    maxTextLen: 200,
    maxImages: 6,
    rangeDays: 7,
  },
  imageSearch: {
    engine: 'google_lens',
    saucenaoKey: '',
    // 资源管理器右键「以图搜图」默认开启（启动时自动注册）
    explorerMenu: true,
  },
  guide: {
    // 旧版假界面新手引导自动弹出标记（已由真机「启动引导」取代）
    showOnStart: false,
    // 新版真机启动引导：新装默认未完成（首次启动自动播放）；老用户迁移时标记已完成不强制弹出
    onboardingDone: false,
  },
  subscription: {
    // 订阅列表视图：详细 / 精简
    viewMode: 'detail',
  },
  sidebar: {
    hidden: [],
    order: [],
    iconOnly: false,
  },
  pixiv: {
    refreshToken: '',
    cookie: '',
    userId: '',
    userName: '',
    userAccount: '',
    userAvatar: '',
  },
  vision: {
    engine: 'builtin',
    model: 'wd-swinv2-tagger-v3',
    modelDir: '',
    imagesPerPost: '5',
    pythonPath: 'E:\\OPENCODE\\wd14-venv\\Scripts\\python.exe',
    scriptPath: 'E:\\OPENCODE\\wd14-venv\\wd14_serve.py',
    cudaLibPath:
      'E:\\OPENCODE\\ainimte\\ComfyUI\\venv\\Lib\\site-packages\\torch\\lib',
  },
  builtinProxy: {
    enable: false,
    subscriptionUrl: '',
    port: 7899,
    savedUrl: '',
    savedUseSystem: true,
    savedEnable: true,
  },
};

export const CURRENT_SETTINGS_VERSION = 10;
