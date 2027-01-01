/** 分组、区块标题与搜索共用一份目录。这里只放静态文案，不读取设置值或页面文本。 */
export const SETTINGS_GROUPS = [
  { key: 'general', label: '常规' },
  { key: 'download', label: '下载' },
  { key: 'sites', label: '站点' },
  { key: 'tools', label: '工具与数据' },
] as const;

export const SETTINGS_SECTIONS = {
  app: { group: 'general', title: '应用' },
  'agent-snapshot': { group: 'general', title: '智能体' },
  proxy: { group: 'general', title: '代理' },
  sidebar: { group: 'general', title: '侧栏' },
  timeline: { group: 'general', title: '时间流' },
  download: { group: 'download', title: '下载' },
  split: { group: 'download', title: '图片切割' },
  pixiv: { group: 'sites', title: 'pixiv' },
  parukamun: { group: 'sites', title: 'fig-memo' },
  moeyo: { group: 'sites', title: 'moeyo（手办资讯）' },
  hpoi: { group: 'sites', title: 'hpoi（手办情报）' },
  library: { group: 'tools', title: '本地库' },
  launcher: { group: 'tools', title: '启动器' },
  imageSearch: { group: 'tools', title: '以图搜图' },
  dataBackup: { group: 'tools', title: '订阅与数据' },
  fullSync: { group: 'tools', title: '全量迁移（换电脑）' },
  storage: { group: 'tools', title: '存储清理' },
  vision: { group: 'tools', title: '视觉识别（WD14）' },
} as const satisfies Record<string, { group: (typeof SETTINGS_GROUPS)[number]['key']; title: string }>;

export type SettingsSection = keyof typeof SETTINGS_SECTIONS;

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

// target 为区块内的 data-setting，或已有引导标识去掉 settings- 前缀。
function item(section: SettingsSection, target: string, title: string, description: string, aliases: string) {
  const { group, title: sectionTitle } = SETTINGS_SECTIONS[section];
  const groupTitle = SETTINGS_GROUPS.find((g) => g.key === group)!.label;
  const path = groupTitle === sectionTitle ? groupTitle : groupTitle + ' › ' + sectionTitle;
  const terms = [title, ...aliases.split(' '), description, sectionTitle, groupTitle].map(normalize);
  const scope = normalize(sectionTitle.split('（')[0]);
  return { section, group, target, title, description, path, terms, scope };
}

function newsSite(section: 'parukamun' | 'moeyo') {
  const name = section === 'parukamun' ? 'fig-memo' : 'moeyo';
  return [
    item(
      section,
      normalize(name) + '-enable',
      '启用 ' + name,
      '开启后可从「资讯」进入',
      '开启' + name + ' 显示' + name + (section === 'parukamun' ? ' parukamun 手办评测站' : ' moeyo手办'),
    ),
    item(
      section,
      'articles',
      '建库与刷新',
      '按年份下载现存文章，或立即检查新文章',
      '下载存量文章 立即检查 刷新文章 按年份建库 起始年 结束年 年份范围 每24小时自动检查',
    ),
    item(section, 'categories', '分类订阅', '选择要接收新文章的分类', '分类开关 接收该类新文章'),
  ];
}

export const SETTINGS_INDEX = [
  item('app', 'theme', '界面主题', '浅色、深色或跟随系统', '换肤 皮肤 跟随主题 暗黑模式 夜间模式 深色模式'),
  item(
    'app',
    'spectator',
    '超级旁观者模式',
    '全局暂停自动下载，仍可手动保存',
    '全局只刷新不下载 全局只看更新不下载 全局暂停下载 只看不下载 主色变粉 粉色',
  ),
  item('app', 'app-extra', '关闭窗口时', '最小化到托盘、退出或每次询问', '点X关窗口 关闭时退出'),
  item('app', 'remember', '记住关闭选择', '按上方关闭行为执行', '不再询问'),
  item('app', 'startup', '开机自启动', '导航测试版仅保存偏好', '开机自启 随系统启动'),
  item('app', 'logs', '记录日志文件', '写日志或打开日志文件夹', '看日志 日志目录'),
  item(
    'agent-snapshot',
    'agent',
    '智能体接入与收件目录',
    '复制接入指令，选择或清除收件目录',
    'AI接入 本地MCP 复制给Codex 复制给OpenCode 复制给DSH 页面快照 纸飞机 收件箱 智能体目录 快照目录 选择收件目录',
  ),
  item('agent-snapshot', 'live', '实时访问', '选择智能体收件目录后可用', '允许访问'),
  item('agent-snapshot', 'library-permission', '本地库权限', '开启实时访问后可选只读、逐次确认或完全权限', '智能体权限'),
  item(
    'agent-snapshot',
    'hpoi-permission',
    'HPOI 更正权限',
    '开启实时访问后可选逐次确认或完全权限',
    'HPOI校正权限 词条替换',
  ),
  item('agent-snapshot', 'actions', '允许直接刷新订阅和重试下载', '需先开启智能体实时访问', '允许重试下载'),
  item('proxy', 'proxy', '启用代理', '使用系统代理或查看网络代理状态', '梯子 科学上网'),
  item('proxy', 'proxy-address', '代理地址与连接测试', '手动代理端口、测试代理连接', '7890 10809 代理连不上 测试代理'),
  item('proxy', 'builtin-proxy', '内置代理', '安装或重装 Clash 订阅所需的 mihomo 内核', '安装内核 重装内核'),
  item('proxy', 'clash-url', 'Clash 订阅链接', '填写内置代理的机场订阅地址', 'mihomo订阅'),
  item('proxy', 'clash-options', '本地端口与刷新订阅', '启用内置代理或更新 Clash 订阅', 'mihomo端口'),
  item(
    'proxy',
    'nodes',
    '节点与测速',
    '内置代理运行后可刷新节点、查看订阅流量',
    'AUTO 刷新节点 节点测速 Clash节点 mihomo测速',
  ),
  item(
    'sidebar',
    'sidebar',
    '侧栏与页面顺序',
    '仅显示图标，或点「编辑侧边栏」调整页面',
    '左边栏 侧边导航 侧边菜单 只显示图标 图标模式 窄侧栏 侧栏收窄 自定义侧边栏 页面排序 上移 下移 隐藏页面 页面隐藏 显示页面 显示/隐藏 常显页面',
  ),
  item(
    'timeline',
    'timeline',
    '时间流显示与保留天数',
    '正文最大字数、单条最大图片数和显示天数',
    '动态 时间线 追更列表 正文折叠 折叠字数 展开全文 单条图片数 图片上限 最多几张图 图片折叠 最近几天 缓存保留天数 1~30天',
  ),

  item(
    'download',
    'saveDirBase',
    '保存路径',
    '新下载的保存目录，不移动已有文件',
    '选择路径 下载路径 下载目录 存储位置 下载到哪 默认库目录',
  ),
  item('download', 'dirTemplate', '文件夹模板', 'X 和 pixiv 新下载的作者子目录', '目录模板 目录命名 %USER_NAME%'),
  item('download', 'fileNameTemplate', '文件名模板', 'X 和 pixiv 新下载的文件命名规则', '文件名格式'),
  item(
    'download',
    'pawchiveFileNameTemplate',
    '归档站文件名模板',
    'Pawchive 新下载可按附件顺序命名',
    '归档站模板 Pawchive文件名模板 Pawchive模板 %MEDIA_INDEX%',
  ),
  item('download', 'sameFileSkip', '跳过相同文件', '有同名文件时跳过下载', '同名跳过 重复文件 已存在就跳过'),
  item('download', 'gifToRealGif', 'GIF 转真实 gif', '用 ffmpeg 将动图转 GIF', 'ugoira转gif mp4转gif ffmpeg转gif'),
  item('download', 'autoRetryFailed', '失败任务自动重试', '下载失败后按指数退避重试', '失败重试 自动重试下载 限流重试'),
  item(
    'split',
    'split',
    '图片切割',
    '切割方向、切割条数及附带作者 / 原帖信息',
    '切图 分割图片 切分图片 左右切 竖条 上下切 横条 竖切 横切 切几份 分成几张 条数2~20 附带原帖 作者ID 原文链接 复制切割图像时带信息',
  ),

  item(
    'pixiv',
    'pixiv-login',
    'pixiv 登录',
    '打开 pixiv 登录页，在浏览器验证后完成登录',
    'P站 P站登录 登录pixiv 浏览器登录 自动回跳 pixiv:// 登录code过期',
  ),
  item(
    'pixiv',
    'token',
    'pixiv 长期令牌',
    '高级选项，粘贴并校验 refresh_token',
    '高级/兜底 粘贴token 保存并校验refresh_token',
  ),
  item('pixiv', 'logout', '清除登录', '退出 pixiv 或更换账号', '登出 换pixiv账号'),
  ...newsSite('parukamun'),
  item('parukamun', 'tags', '重建标签树', '重算自动标签，清理冗余标签', '自动标签错乱 厂商标签修复'),
  ...newsSite('moeyo'),
  item(
    'moeyo',
    'moeyo-timeline',
    '进时间流的分类',
    '选择哪些 moeyo 文章出现在动态',
    'moeyo时间流分类 哪些moeyo进时间流 时间流不显示moeyo 全不勾',
  ),
  item('hpoi', 'hpoi-enable', '启用 HPOI 情报', '开启后可从「资讯」进入', '开启hpoi 显示hpoi入口'),
  item(
    'hpoi',
    'hpoi-timeline',
    '进时间流的分类',
    '手办、动漫模型等分类，可只看收藏相关情报',
    'hpoi分类 Doll娃娃 毛绒布偶 真实模型 时间流不显示hpoi',
  ),
  item(
    'hpoi',
    'hpoi-login',
    'HPOI 登录',
    '手机号或邮箱登录，访问 R18 和收藏',
    '手机号登录 账号密码 退出hpoi R18看不到 hpoiR18',
  ),
  item(
    'hpoi',
    'hpoi-index',
    '离线索引',
    '导入索引包、打开索引目录或更新词条库',
    '导入hpoi种子 增量更新 搜索加速 hpoi搜索慢 被限流',
  ),

  item(
    'launcher',
    'launcher-enable',
    '启用启动器',
    '默认关闭，开启后从「更多功能」进入',
    '启动器功能 开启启动器 关闭启动器 启动器开关 启动器入口 侧栏显示启动器 启动器默认关闭',
  ),
  item(
    'imageSearch',
    'image-search',
    '以图搜图',
    'Google Lens 和资源管理器右键菜单偏好',
    '识图 反向搜图 以图找图 谷歌识图 右键图片 添加右键菜单 去掉右键菜单 去除右键菜单 右键菜单没出现 Win11显示更多选项',
  ),
  item(
    'dataBackup',
    'subscriptions',
    '导出订阅 / 导入订阅',
    '用 JSON 备份订阅，追加导入时跳过已有作者',
    '订阅 订阅导出 订阅导入 订阅JSON 恢复订阅 已存在自动跳过',
  ),
  item(
    'dataBackup',
    'backup-zip',
    '导出用户数据 / 导入用户数据',
    'ZIP 备份偏好、标签和收藏，恢复会覆盖对应文件',
    '用户数据备份 用户数据恢复 备份设置 恢复设置 备份收藏 备份标签 备份转贴 *.pre-import 导入后重启',
  ),
  item(
    'fullSync',
    'full-sync',
    '全量迁移（换电脑）',
    '导出全部数据或增量合并，不含媒体文件',
    '换机包 电脑搬家 迁到新电脑 数据迁移 迁移全部数据 导入数据（增量） 全部数据包 .pspider 全量备份 完整备份 旧路径映射 重建history.db *.bak-import-*',
  ),
  item('fullSync', 'undo-import', '撤销上次导入', '预览并撤销最近一次有变化的全量迁移', '回退 回滚 撤销迁移 撤销导入'),
  item(
    'storage',
    'cleanup',
    '清理缓存',
    '清理日志、临时图、缓存和旧备份，保留下载文件',
    '清缓存 清存储 清除缓存 清空间 释放空间 垃圾清理 缓存占用 刷新占用 WD14临时图 图片切割临时文件 切割缓存 清理旧备份 删除旧备份 *.bak-* .pre-import残留',
  ),
  item(
    'library',
    'thumbnails',
    '缩略图缓存',
    '只清缩略图或预生成缩略图，保留原图',
    '清缓存 清理缓存 清除缓存 缩略图卡顿 清除缩略图缓存 清理缩略图 一键生成缩略图缓存 缩略图占用',
  ),
  item(
    'library',
    'trace',
    '重新溯源本地库（联网）',
    '按文件名找回作者和原帖',
    '联网溯源 本地库溯源 溯源找回作者 找回原帖 源推文被删',
  ),
  item(
    'library',
    'rename',
    '回溯归档站文件名（联网）',
    '按模板批量改名，仅处理已有的 Pawchive 下载',
    '修改已有文件名 批量重命名旧文件 旧文件改名 Pawchive改名 还原封面→附件顺序 修复归档站文件名 修复已有文件名 按归档站模板改名 已有文件改名',
  ),
  item('library', 'covers', '批量生成视频封面', '用 ffmpeg 取视频首帧或使用在线封面', '视频缩略图 ffmpeg首帧'),
  item(
    'vision',
    'wd14',
    '识别引擎与下载模型',
    '选择内置 CPU 或外挂 Python 及识别模型',
    'WD14 图片识别 图像识别 自动打标 视觉打标 GPU识别 模型选择 模型下载 模型就绪 模型未下载',
  ),
  item('vision', 'model-path', '模型目录', '设置 WD14 模型路径', '模型位置'),
  item(
    'vision',
    'python',
    'Python 路径与依赖',
    '选择外挂 Python 后可设置脚本和 CUDA 库目录',
    'venv wd14_serve.py 一键安装依赖 onnxruntime-gpu',
  ),
  item('vision', 'samples', '每篇取图数', '选择每篇图片数或全量取图', '每篇张数'),
  item('vision', 'release', '释放模型 / 停止进程', '内置模型空闲时自动卸载', '释放显存 卸载模型 空闲卸载'),
];

// 设置以外的入口只显示说明，不触发跳转或操作。
const hints = [
  [
    '观察 👀观察 已观察 只观察 只观察这个作者 观察这个作者 只追这个画师 观察这个画师 观察模式 单个作者观察 作者观察 画师观察 只看更新 只看更新不下载 只进时间流不自动下载',
    '单个作者的「观察」在作者页或「动态 → 订阅管理 → 编辑」中设置。',
  ],
  ['登录 X登录 登录X 推特登录 auth_token ct0', '登录 X 请点侧栏顶部的账号头像。'],
  ['订阅 刷新 刷新订阅 订阅刷新 检查订阅', '要检查作者更新，请从「动态」右下角进入订阅管理。'],
  ['移除库 移除外部库 管理库根 移除库根', '在「本地库 → 管理库根」移除外部库，只移除配置，保留磁盘文件。'],
  [
    '移除库 删除启动器库 移除启动器库 添加启动项 管理启动器库 启动器标签树',
    '在「更多功能 → 启动器」管理启动项和库。删除库会移除配置，保留磁盘文件。',
  ],
  ['删除文件 删除图片 删除视频 删图片 删视频 删除本地文件', '在本地库文件夹内右键删除文件会永久删除原件，无法恢复。'],
].map(([aliases, text]) => ({ terms: aliases.split(' ').map(normalize), text }));

export function searchSettings(query: string) {
  const key = normalize(query);
  if (!key) return { results: [], tips: [] };
  const words = query.trim().split(/\s+/).map(normalize).filter(Boolean);
  function score({ terms, scope }: (typeof SETTINGS_INDEX)[number]) {
    if (terms[0] === key) return 6;
    if (scope === key) return 5;
    if (terms.includes(key)) return 4;
    if (terms[0].includes(key)) return 3;
    if (terms.some((term) => term.includes(key))) return 2;
    // 站点名和用途之间可以不加空格，如「HPOI索引」「fig-memo建库」。
    if (key.startsWith(scope) && terms.some((term) => term.includes(key.slice(scope.length)))) return 1;
    if (
      words.length > 1 &&
      words.every((word) => terms.some((term) => (/^[a-z]$/.test(word) ? term === word : term.includes(word))))
    )
      return 1;
    return 0;
  }
  const results = SETTINGS_INDEX.map((entry) => ({ entry, rank: score(entry) }))
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank)
    .map(({ entry }) => entry);
  const tips = hints.filter((hint) => hint.terms.includes(key)).map((hint) => hint.text);
  return { results, tips };
}
