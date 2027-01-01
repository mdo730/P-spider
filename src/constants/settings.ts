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
    autoStart: false,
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
    // 导航测试版默认关闭，不改动系统右键菜单。
    explorerMenu: false,
  },
  guide: {
    // 旧版假界面新手引导自动弹出标记（已由真机「启动引导」取代）
    showOnStart: false,
    // 记录用户是否看过启动引导，兼容旧版配置。出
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
