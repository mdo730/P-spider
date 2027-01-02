export interface Settings_V1 {
  proxy: {
    enable: boolean;
    url: string;
    useSystem: boolean;
  };
  download: {
    savePath: string;
    fileNameTemplate: string;
    sameFileSkip: boolean;
  };
  app: {
    writeLogs: boolean;
  };
}

export interface Settings_V2 {
  proxy: {
    enable: boolean;
    url: string;
    useSystem: boolean;
  };
  download: {
    saveDirBase: string;
    dirTemplate: string;
    fileNameTemplate: string;
    /** 归档站（pawchive 系）附件文件名模板；空则保留原始文件名。支持通用变量（%MEDIA_INDEX%/%TITLE%/%FILE_NAME%/%EXT% 等） */
    pawchiveFileNameTemplate?: string;
    sameFileSkip: boolean;
    /** GIF(animated_gif) 下载后自动用 ffmpeg 转成真实 .gif（需系统装有 ffmpeg；默认关闭） */
    gifToRealGif?: boolean;
    /** 失败下载任务后台自动重试（默认开启） */
    autoRetryFailed?: boolean;
  };
  app: {
    writeLogs: boolean;
    autoStart: boolean;
    closeAction: 'minimize' | 'exit' | 'ask';
    rememberCloseChoice: boolean;
    /** 超级旁观者模式：不进行任何「自动」下载（订阅/追新），仅浏览；手动保存/建库仍可用 */
    spectator?: boolean;
    /** 界面主题：light 浅色（默认）/ dark 深色 / system 跟随系统 */
    theme?: 'light' | 'dark' | 'system';
  };
  /** 图片切割预设（本地库右键「复制切割图像」用） */
  split: {
    /** horizontal=左右切（竖条）；vertical=上下切（横条） */
    direction: 'horizontal' | 'vertical';
    parts: number;
    /** 复制切割图像时，附带「作者ID / 原文链接」文本一起进剪贴板（默认关闭） */
    appendSourceInfo?: boolean;
  };
}

export interface Settings_V3 extends Settings_V2 {
  /** 时间流展示限制 */
  timeline: {
    /** 正文最大展示字数（超出折叠） */
    maxTextLen: number;
    /** 单条最大展示图片数（超出折叠） */
    maxImages: number;
    /** 进时间流的 moeyo 分类 id 白名单（不设置 = 全部；设置后只显示这些） */
    moeyoCategoryIds?: number[];
    /** 时间流保留天数（1~30，默认 7） */
    rangeDays?: number;
  };
  /** 以图搜图 */
  imageSearch?: {
    /** 使用的搜索引擎 id（默认 google_lens） */
    engine?: string;
    /** SauceNAO API Key（可选） */
    saucenaoKey?: string;
    /** 是否在资源管理器右键显示「以图搜图」 */
    explorerMenu?: boolean;
  };
  /** 使用指南 */
  guide?: {
    /** 旧版假界面新手引导自动打开标记（已弃用，保留兼容） */
    showOnStart?: boolean;
    /** 新版真机启动引导是否已完成（false=首次启动自动播放；老用户迁移时置 true） */
    onboardingDone?: boolean;
  };
  /** 内置助手的本机授权，未选择时首次打开询问。 */
  assistantAccess?: boolean;
  /** 本机智能体收件目录，用于 MCP、图片想法和 HPOI 校正。 */
  agentSnapshot?: {
    directory?: string;
    allowLiveAccess?: boolean;
    allowDownloadActions?: boolean;
    allowHpoiMatchActions?: boolean;
    libraryPermission?: 'read' | 'confirm' | 'full';
  };
  /** 订阅页展示 */
  subscription?: {
    /** 订阅列表视图：detail 详细（默认）/ compact 精简 */
    viewMode?: 'detail' | 'compact';
  };
  /** 侧栏显示与排序 */
  sidebar?: {
    /** 隐藏的页面路由 id（仅白名单内的页可隐藏） */
    hidden?: string[];
    /** 侧栏页面排序（路由 id 数组；未列出的按默认顺序排在其后） */
    order?: string[];
    /** 仅显示图标（侧栏更窄） */
    iconOnly?: boolean;
    /** 是否把订阅管理固定到侧栏的常用区域 */
    subscriptionPinned?: boolean;
  };
  /** pixiv 登录（refresh_token 优先；cookie 可选兜底） */
  pixiv?: {
    /** refresh_token（主登录方式） */
    refreshToken?: string;
    /** 可选：附加到请求头的 Cookie（PHPSESSID+XSRF-TOKEN） */
    cookie?: string;
    /** 校验后缓存的用户信息 */
    userId?: string;
    userName?: string;
    userAccount?: string;
    userAvatar?: string;
  };
  /** WD14 视觉标签（fig-memo 检索辅助） */
  vision?: {
    /** 引擎：builtin=Rust 内置 CPU（默认）；external=外挂 Python（GPU/进阶） */
    engine?: 'builtin' | 'external';
    /** 选中的 WD14 模型 id（builtin） */
    model?: string;
    /** 模型存放目录（默认 <saveDirBase>\p-spider-wd14） */
    modelDir?: string;
    /** 每篇取图数：1 / 5 / all */
    imagesPerPost?: '1' | '5' | 'all';
    /** 运行 WD14 的 python.exe 路径（external） */
    pythonPath?: string;
    /** wd14_serve.py 脚本路径（external） */
    scriptPath?: string;
    /** CUDA/cuDNN DLL 目录（external，默认复用 ComfyUI torch 的 lib） */
    cudaLibPath?: string;
  };
  /** 内置代理（mihomo 核心 + Clash 订阅） */
  builtinProxy?: {
    /** 启用内置代理（应用请求走本地 mixed-port） */
    enable?: boolean;
    /** Clash 订阅链接 */
    subscriptionUrl?: string;
    /** 本地 mixed-port（默认 7899） */
    port?: number;
    /** 启用前的代理地址备份（关闭时还原） */
    savedUrl?: string;
    /** 启用前的「使用系统代理」备份 */
    savedUseSystem?: boolean;
    /** 启用前的代理总开关备份 */
    savedEnable?: boolean;
  };
}

export type Settings = Settings_V3;
