/**
 * 真机操作引导：直接在真实界面上高亮目标控件，自动切换页面/设置分组，
 * 带动画气泡逐步说明。锚点通过页面元素上的 `data-guide="..."` 标记。
 */

import type { GuideDemoKind } from '../components/guide/GuideDemo';
import { DEFAULT_ROOT_ID, useLibraryRootsStore } from '../stores/library-roots';

export type RealGuidePlacement = 'top' | 'bottom' | 'left' | 'right';

export interface RealGuideStep {
  id: string;
  title: string;
  description: string;
  /** 需要切换到的页面路由 id（src/constants/routes.tsx 里的 id） */
  route?: string;
  /** 需要切换到的设置页分组：general / download / sites / tools */
  settingsTab?: string;
  /** 真实界面锚点：页面元素 `data-guide` 属性的值 */
  target?: string;
  /** 气泡相对目标的位置（不填自动选空位） */
  placement?: RealGuidePlacement;
  /** 进入步骤时执行（例如打开某个弹窗），需要可重复执行 */
  action?: () => void;
  /** 离开本步骤时清理（例如关闭本步骤打开的浮窗/右键菜单） */
  cleanup?: () => void;
  /** 用户直接点击高亮目标后自动进入下一步 */
  advanceOnClick?: boolean;
  /** 示例界面（如右键菜单示例图 + 菜单），不依赖真实内容 */
  demo?: GuideDemoKind;
  /** 返回 false 时该步骤不参与本次引导（在引导开始时求值） */
  when?: () => boolean;
}

export interface RealGuideTour {
  id: string;
  /** 归属的使用指南词条 id（不填表示不在词条里显示，如启动引导） */
  sectionId?: string;
  title: string;
  description: string;
  steps: RealGuideStep[];
}

const openAccountLoginModal = () => {
  window.dispatchEvent(new CustomEvent('p-spider:open-account-login'));
};

const closeAccountLoginModal = () => {
  window.dispatchEvent(new CustomEvent('p-spider:close-account-login'));
};

const isVisible = (el: HTMLElement | null) => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const hasVisibleAnchor = (selector: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).some(isVisible);
const findVisibleAnchor = (selector: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
    isVisible,
  ) || null;

/** 本地库：切回默认「下载目录」库根、展开标签树并回到库根首页 */
const goLibraryHome = () => {
  const st = useLibraryRootsStore.getState();
  if (st.activeRootId !== DEFAULT_ROOT_ID) st.setActiveRoot(DEFAULT_ROOT_ID);
  let tries = 30;
  const tick = () => {
    const toggle = findVisibleAnchor('[data-guide="library-sidebar-toggle"]');
    const sidebar = findVisibleAnchor(
      '[data-guide="library-category-sidebar"]',
    );
    const toolbar = findVisibleAnchor('[data-guide="library-toolbar"]');
    if (
      toggle &&
      !sidebar &&
      toggle.getAttribute('aria-label') === '展开标签树'
    ) {
      toggle.click();
    } else if (toggle && !toolbar) {
      const crumb = Array.from(
        document.querySelectorAll<HTMLElement>('a'),
      ).find((a) => a.textContent?.trim() === '本地库' && isVisible(a));
      if (crumb) crumb.click();
      else {
        const back = Array.from(
          document.querySelectorAll<HTMLElement>('button'),
        ).find((b) => b.textContent?.trim() === '返回库' && isVisible(b));
        back?.click();
      }
    }
    const ready =
      !!findVisibleAnchor('[data-guide="library-toolbar"]') &&
      !!findVisibleAnchor('[data-guide="library-category-sidebar"]');
    if (!ready && tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** 本地库：打开示例文件夹详情（如果还没打开） */
const openSampleLibraryFolder = () => {
  if (findVisibleAnchor('[data-guide="library-sample-detail"]')) return;
  let clicked = false;
  let tries = 30;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="library-sample-detail"]')) return;
    const folder = findVisibleAnchor('[data-guide="library-sample-folder"]');
    if (!clicked && folder) {
      clicked = true;
      // data-guide 在外层卡片 li 上，真正打开文件夹的 onClick 在内层按钮上
      const openBtn = folder.querySelector<HTMLButtonElement>('button');
      if (openBtn) openBtn.click();
      else folder.click();
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** 本地库：打开示例文件夹的视觉筛选浮窗 */
const openSampleVisionPanel = () => {
  if (findVisibleAnchor('[data-guide="library-vision-panel"]')) return;
  openSampleLibraryFolder();
  let tries = 30;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="library-vision-panel"]')) return;
    const btn = findVisibleAnchor('[data-guide="library-sample-vision-btn"]');
    if (btn) {
      btn.click();
      return;
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  setTimeout(tick, 120);
};
const closeSampleVisionPanel = () => {
  if (!findVisibleAnchor('[data-guide="library-vision-panel"]')) return;
  const btn = findVisibleAnchor('[data-guide="library-sample-vision-btn"]');
  if (btn) {
    btn.click();
    return;
  }
  const panel = findVisibleAnchor('[data-guide="library-vision-panel"]');
  panel?.querySelector<HTMLElement>('button[title="关闭"]')?.click();
};

/** fig-memo：展开左侧标签树（默认折叠） */
const ensureFigmemoSidebar = () => {
  if (findVisibleAnchor('[data-guide="figmemo-tag-sidebar"]')) return;
  let clicked = false;
  let tries = 30;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="figmemo-tag-sidebar"]')) return;
    const btn = findVisibleAnchor('[data-guide="figmemo-sidebar-toggle"]');
    if (!clicked && btn && btn.getAttribute('title') === '展开标签') {
      clicked = true;
      btn.click();
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** fig-memo：打开第一篇文章详情 */
const openFirstFigmemoArticle = () => {
  if (findVisibleAnchor('[data-guide="figmemo-detail-toolbar"]')) return;
  let clicked = false;
  let tries = 40;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="figmemo-detail-toolbar"]')) return;
    const card = findVisibleAnchor('[data-guide="figmemo-article-card"]');
    if (!clicked && card) {
      clicked = true;
      card.click();
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** moeyo：打开第一篇文章详情 */
const openFirstMoeyoArticle = () => {
  if (findVisibleAnchor('[data-guide="moeyo-detail-toolbar"]')) return;
  let clicked = false;
  let tries = 40;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="moeyo-detail-toolbar"]')) return;
    const card = findVisibleAnchor('[data-guide="moeyo-article-card"]');
    if (!clicked && card) {
      clicked = true;
      card.click();
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** 设置：打开「编辑侧边栏」弹窗 */
const openSettingsSidebarModal = () => {
  let tries = 24;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="settings-sidebar-modal"]')) return;
    const btn = Array.from(
      document.querySelectorAll<HTMLElement>('button'),
    ).find((b) => b.textContent?.trim() === '编辑侧边栏' && isVisible(b));
    if (btn) btn.click();
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};
const closeSettingsSidebarModal = () => {
  const modal = findVisibleAnchor('[data-guide="settings-sidebar-modal"]');
  if (!modal) return;
  const wrap = modal.closest('.ant-modal-wrap');
  const closeBtn =
    wrap?.querySelector<HTMLElement>('.ant-modal-close') ||
    document.querySelector<HTMLElement>('.ant-modal-close');
  closeBtn?.click();
};

/** hpoi：点击 Segmented 标签（情报 / 相册 / 收藏） */
const clickHpoiTab = (label: string) => {
  const tabs = findVisibleAnchor('[data-guide="hpoi-tabs"]');
  if (!tabs) return false;
  const item = Array.from(
    tabs.querySelectorAll<HTMLElement>('.ant-segmented-item-label'),
  ).find((el) => el.textContent?.trim() === label);
  if (!item) return false;
  const input = item.closest('label')?.querySelector<HTMLInputElement>('input');
  (input || item).click();
  return true;
};

const clickHpoiHomeButton = () => {
  const btn = Array.from(document.querySelectorAll<HTMLElement>('button')).find(
    (b) => b.textContent?.trim() === '返回主页' && isVisible(b),
  );
  if (btn) {
    btn.click();
    return true;
  }
  return false;
};

/** hpoi：回到 hpoi 根列表（情报标签、清空搜索、退出详情） */
const ensureHpoiHome = () => {
  let tries = 30;
  let clickedBack = false;
  let cleared = false;
  let clickedTab = false;
  const schedule = () => {
    if (tries-- > 0) setTimeout(tick, 150);
  };
  const tick = () => {
    if (
      findVisibleAnchor('[data-guide="hpoi-intel-filters"]') &&
      findVisibleAnchor('[data-guide="hpoi-tabs"]')
    ) {
      return;
    }
    if (!findVisibleAnchor('[data-guide="hpoi-search"]')) {
      if (!clickedBack) clickedBack = clickHpoiHomeButton();
      schedule();
      return;
    }
    if (!findVisibleAnchor('[data-guide="hpoi-tabs"]')) {
      const clearIcon = Array.from(
        document.querySelectorAll<HTMLElement>('.ant-input-clear-icon'),
      ).find(isVisible);
      if (clearIcon && !cleared) {
        cleared = true;
        clearIcon.click();
      }
      schedule();
      return;
    }
    if (!findVisibleAnchor('[data-guide="hpoi-intel-filters"]')) {
      if (!clickedTab) clickedTab = clickHpoiTab('情报');
      else clickHpoiTab('情报');
      schedule();
      return;
    }
    schedule();
  };
  tick();
};

/** hpoi：打开第一条情报的词条详情 */
const openFirstHpoiIntel = () => {
  if (findVisibleAnchor('[data-guide="hpoi-detail-toolbar"]')) return;
  let clicked = false;
  let tries = 50;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="hpoi-detail-toolbar"]')) return;
    if (!clicked) {
      if (!findVisibleAnchor('[data-guide="hpoi-intel-filters"]')) {
        clickHpoiTab('情报');
      }
      const item = findVisibleAnchor('[data-guide="hpoi-intel-item"]');
      if (item) {
        clicked = true;
        item.click();
      }
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** hpoi：切到相册标签 */
const openHpoiAlbumTab = () => {
  let tries = 40;
  let clickedBack = false;
  let clickedTab = false;
  const schedule = () => {
    if (tries-- > 0) setTimeout(tick, 150);
  };
  const tick = () => {
    if (findVisibleAnchor('[data-guide="hpoi-album-filters"]')) return;
    if (!findVisibleAnchor('[data-guide="hpoi-tabs"]')) {
      if (!clickedBack) clickedBack = clickHpoiHomeButton();
      schedule();
      return;
    }
    if (
      !clickedTab ||
      !findVisibleAnchor('[data-guide="hpoi-album-filters"]')
    ) {
      clickedTab = clickHpoiTab('相册');
    }
    schedule();
  };
  tick();
};

/** hpoi：打开第一个相册详情 */
const openFirstHpoiAlbum = () => {
  if (findVisibleAnchor('[data-guide="hpoi-album-detail-toolbar"]')) return;
  openHpoiAlbumTab();
  let clicked = false;
  let tries = 50;
  const tick = () => {
    if (findVisibleAnchor('[data-guide="hpoi-album-detail-toolbar"]')) return;
    if (!clicked) {
      if (!findVisibleAnchor('[data-guide="hpoi-album-filters"]')) {
        clickHpoiTab('相册');
      }
      const card = findVisibleAnchor('[data-guide="hpoi-album-card"]');
      if (card) {
        clicked = true;
        card.click();
      }
    }
    if (tries-- > 0) setTimeout(tick, 150);
  };
  tick();
};

/** hpoi：切到收藏标签 */
const openHpoiFavTab = () => {
  let tries = 40;
  let clickedBack = false;
  let clickedTab = false;
  const schedule = () => {
    if (tries-- > 0) setTimeout(tick, 150);
  };
  const tick = () => {
    if (findVisibleAnchor('[data-guide="hpoi-fav-pane"]')) return;
    if (!findVisibleAnchor('[data-guide="hpoi-tabs"]')) {
      if (!clickedBack) clickedBack = clickHpoiHomeButton();
      schedule();
      return;
    }
    if (!clickedTab || !findVisibleAnchor('[data-guide="hpoi-fav-pane"]')) {
      clickedTab = clickHpoiTab('收藏');
    }
    schedule();
  };
  tick();
};

/** 时间流：打开/关闭右下角标签筛选浮窗（点击真实按钮） */
const openTimelineFilter = () => {
  if (hasVisibleAnchor('[data-guide="timeline-filter-popup"]')) return;
  document
    .querySelector<HTMLElement>('[data-guide="timeline-filter-btn"]')
    ?.click();
};
const closeTimelineFilter = () => {
  if (!hasVisibleAnchor('[data-guide="timeline-filter-popup"]')) return;
  document
    .querySelector<HTMLElement>('[data-guide="timeline-filter-btn"]')
    ?.click();
};

const xLoginSteps: RealGuideStep[] = [
  {
    id: 'account',
    title: '打开账号登录',
    description:
      '点「下一步」会打开 X 登录窗口。只需使用本地库时，可以跳过登录。已登录的用户也可以直接结束引导。',
    target: 'sidebar-account',
    placement: 'right',
    action: closeAccountLoginModal,
  },
  {
    id: 'auth-token',
    title: '填写 auth_token',
    description:
      '仅在本机填写自己账号的 auth_token。窗口下方可查看获取方法。不要分享 Cookie 或包含这些信息的截图。',
    action: openAccountLoginModal,
    cleanup: closeAccountLoginModal,
    target: 'account-modal-auth-token',
    placement: 'bottom',
  },
  {
    id: 'ct0',
    title: '填写 ct0',
    description:
      '把同一个 x.com Cookie 里的 ct0 值粘贴到这里。auth_token 和 ct0 两项都填写完整后再提交。',
    action: openAccountLoginModal,
    cleanup: closeAccountLoginModal,
    target: 'account-modal-ct0',
    placement: 'bottom',
  },
  {
    id: 'submit',
    title: '确认登录',
    description:
      '点「确定」提交。校验成功后左上角会显示头像与用户名。如果失败，请检查 Cookie 是否过期或代理是否可用。暂时不登录也可以结束引导。',
    action: openAccountLoginModal,
    cleanup: closeAccountLoginModal,
    target: 'account-modal-submit',
    placement: 'left',
  },
];

// 启动引导只介绍登录入口，完整登录演示由用户从「探索」章节单独选择。

export const REAL_GUIDE_TOURS: RealGuideTour[] = [
  {
    id: 'onboarding',
    title: '启动引导',
    description: '按需设置保存目录、代理，了解账号入口',
    steps: [
      {
        id: 'welcome',
        title: '欢迎使用 P-Spider',
        description:
          '想下载作品，先选保存目录。想看作者更新，再到「探索」查找并订阅作者。整理本地库可以跳过登录。引导只会在你主动选择时播放，随时可按 Esc 退出。',
      },
      {
        id: 'save-path',
        title: '确认保存目录',
        description:
          '请先确认要存放所有下载文件的目录：点击右侧「选择路径」，选择你希望保存下载内容的文件夹（例如 D:\\Downloads）。选好后点击「下一步」。',
        route: 'settings',
        settingsTab: 'download',
        target: 'settings-save-path',
        placement: 'right',
      },
      {
        id: 'name-template',
        title: '确认文件夹与文件名模板',
        description:
          '文件夹模板决定 X / pixiv 下载时如何创建子文件夹：默认 %USER_NAME% 会按作者名分文件夹（清空则直接放在保存目录根下）。文件名模板默认 %POST_TIME% %USER_SCREEN_NAME% %POST_ID%-%MEDIA_INDEX%%EXT% 决定文件名。Pawchive / fig-memo / moeyo 的目录规则固定，不受这两个模板影响。',
        route: 'settings',
        settingsTab: 'download',
        target: 'settings-name-template',
        placement: 'right',
      },
      {
        id: 'proxy',
        title: '确认网络代理 · 状态',
        description:
          '默认读取 Windows 系统代理。需要代理时，先看这里是否检测到正确地址。使用手动代理或内置代理的说明可以在帮助里搜索「代理」。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-proxy',
        placement: 'bottom',
      },
      {
        id: 'proxy-address',
        title: '核对代理端口是否一致',
        description:
          '使用系统代理时无须手填。手动设置时，请核对代理软件的 HTTP 或混合端口。点「测试代理连接」可以检查是否能访问 X。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-proxy-address',
        placement: 'bottom',
      },
      {
        id: 'account-entry',
        title: '按需登录账号',
        description:
          'X 从左上角登录，具体步骤在「使用指南 → 探索与添加作者 → X 登录」。pixiv 在「设置 → 站点」登录。Pawchive 和本地库可以直接使用。',
        target: 'sidebar-account',
        placement: 'right',
      },
      {
        id: 'finish',
        title: '基础设置完成',
        description:
          '现在可以去「探索」添加作者，回「动态」看更新。想了解资讯和启动器，可在「第一次使用与新版入口」一章选择「开启资讯和启动器」。',
      },
    ],
  },
  {
    id: 'extensions',
    sectionId: 'start',
    title: '开启资讯和启动器',
    description: '按需开启 fig-memo、moeyo、HPOI 和启动器',
    steps: [
      {
        id: 'figmemo',
        title: '按需开启 · fig-memo',
        description:
          '开启后在「资讯 → fig-memo」浏览评测。可以按厂商和标签筛选，收藏文章，关联 HPOI 词条或保存图片。保持当前设置请点「下一步」。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-figmemo-enable',
        placement: 'bottom',
        advanceOnClick: true,
      },
      {
        id: 'moeyo',
        title: '按需开启 · moeyo',
        description:
          '开启后在「资讯 → moeyo」按分类、年份查找评测。详情可以收藏、保存文章或查看关联的 HPOI 词条。有同一词条的 fig-memo 文章时，还可直接跳过去。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-moeyo-enable',
        placement: 'bottom',
        advanceOnClick: true,
      },
      {
        id: 'hpoi',
        title: '按需开启 · HPOI 情报',
        description:
          '开启后在「资讯 → HPOI」查词条、看情报和相册。勾选的分类也会出现在「动态」。在词条里直接切换到其他资讯站点，切回来可以接着读。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-hpoi-enable',
        placement: 'bottom',
        advanceOnClick: true,
      },
      {
        id: 'launcher',
        title: '按需开启 · 启动器',
        description:
          '需要集中管理程序、快捷方式或文件夹时，打开「启用启动器」，再到「更多功能 → 启动器」添加。只想了解时点「完成」即可。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-launcher-enable',
        placement: 'bottom',
      },
    ],
  },
  {
    id: 'start',
    sectionId: 'start',
    title: '认识新版入口',
    description: '从侧栏、动态右下角和底栏找到常用功能',
    steps: [
      {
        id: 'navigation',
        title: '先选要做的事',
        description:
          '「动态」看更新，「探索」找作者，「本地库」整理文件。开启手办站点后会出现「资讯」。展开「更多功能」可找到设置、统计和关于。',
        target: 'main-navigation',
        placement: 'right',
      },
      {
        id: 'bell',
        title: '从动态管理订阅',
        description:
          '点右下角的铃铛可以查看作者、检查时间和出错原因。常用时，可以在订阅列表旁点「固定到侧栏」。',
        route: 'timeline',
        target: 'timeline-subscriptions',
        placement: 'left',
      },
      {
        id: 'queue',
        title: '从底栏找下载',
        description:
          '点底栏的任意位置都能打开下载队列。在「已完成」里点「打开目录」就能找到文件。',
        target: 'download-status',
        placement: 'top',
      },
    ],
  },
  {
    id: 'subscriptions',
    sectionId: 'subscriptions',
    title: '查看和排查订阅',
    description: '查找作者、理解检查时间并确认刷新范围',
    steps: [
      {
        id: 'list',
        title: '订阅管理在哪里',
        description:
          '从「动态」右下角的铃铛进入这里。可切换详细和精简视图，也可以固定到侧栏。新增作者请先去「探索」。',
        route: 'subscription',
        target: 'subscriptions-toolbar',
      },
      {
        id: 'filters',
        title: '找到要检查的作者',
        description:
          '有订阅后，这里可以搜昵称、用户名或 ID，再按平台、接收方式和状态筛选。切换视图会保留条件。点「清除筛选」看全部作者。',
        target: 'subscriptions-filters',
      },
      {
        id: 'timestamps',
        title: '怎样判断检查是否成功',
        description:
          '「上次成功检查」和「上次失败尝试」分别保留，比较时间即可判断先后。「最近发现新作」记录程序发现更新的时间。精简视图可悬停在头像上方的时间处查看三项。',
      },
      {
        id: 'check',
        title: '只检查一位作者',
        description:
          '出错时先看「错误详情」，再对该作者点「立即检查」。精简视图请右键卡片。「刷新全部订阅」会检查筛选范围外和暂停的作者。这个引导不会发起检查。',
        target: 'subscriptions-toolbar',
      },
    ],
  },
  {
    id: 'downloads',
    sectionId: 'downloads',
    title: '看进度、重试和找文件',
    description: '从底栏打开队列，找到失败或完成的任务',
    steps: [
      {
        id: 'status',
        title: '任何页面都能打开队列',
        description:
          '底栏显示下载中的任务和速度。「待处理」包括等待和暂停的任务。点「下一步」进入下载管理。',
        target: 'download-status',
        placement: 'top',
      },
      {
        id: 'tabs',
        title: '先看任务状态',
        description:
          '「下载中」包括排队、传输和暂停的任务。用「下载批次」按作者、时间或编号找同一次提交。切到「错误」仍保留所选批次，重试前请核对按钮上的数量。遇到限流请等到恢复时间。',
        route: 'download-management',
        target: 'download-tabs',
      },
      {
        id: 'file',
        title: '定位已完成的文件',
        description:
          '在「已完成」里点「打开」查看文件，或点「打开目录」定位文件夹。删除任务会保留已经下载的文件。点标题旁的「返回」可回到原页面。',
        target: 'download-tabs',
      },
    ],
  },
  {
    id: 'agent',
    sectionId: 'agent',
    title: '快照与访问权限',
    description: '了解纸飞机和智能体收件目录',
    steps: [
      {
        id: 'snapshot',
        title: '纸飞机会把快照送到哪里',
        description:
          '未设收件目录时，点纸飞机会复制页面快照。设置后，快照会写入指定目录。这个引导不会复制或发送内容。',
        target: 'agent-snapshot',
        placement: 'bottom',
      },
      {
        id: 'access',
        title: '按需授权',
        description:
          '只传快照时可关闭「实时访问」。需要智能体操作本地库时，先核对目录和权限。选「逐次确认」可以在复制、移动或删除前查看预览。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-agent',
      },
    ],
  },
  {
    id: 'x-login',
    sectionId: 'browse',
    title: 'X 登录',
    description: '按需打开 X 登录窗口',
    steps: xLoginSteps,
  },
  {
    id: 'timeline',
    sectionId: 'timeline',
    title: '浏览动态与标签筛选',
    description:
      '从时间流的内容来源讲起，串起标签筛选、相关设置，以及图片右键菜单里的复制、切割图像和 WD14 识别',
    steps: [
      {
        id: 'overview',
        title: '在动态看更新',
        description:
          '「动态」汇总近期订阅更新、转贴、已开启的手办评测和 HPOI 情报，按发布时间倒序排列。默认显示近 7 天，未下载的作品也能看到。设置中这部分仍叫「时间流」。',
        route: 'timeline',
        target: 'timeline-overview',
        placement: 'bottom',
      },
      {
        id: 'card',
        title: '一条内容怎么看',
        description:
          '每条内容是一张卡片：作者 / 站点、@用户名、发布时间、正文（超过「正文最大字数」折叠）、媒体区（最多显示「单条最大图片数」，超出提示「还有 N 张图」）。记事或已下载的 fig-memo / moeyo 条目有「查看正文」；转贴卡片会显示「转贴」和「转推自 @xxx（等 N 人）」。',
        target: 'timeline-card',
        placement: 'bottom',
      },
      {
        id: 'card-tags',
        title: '卡片上的标签',
        description:
          'X / Pawchive / pixiv 卡片会显示命中的本地库分类标签（最多前 3 个，超出显示 +N）——来自本地库给作者文件夹打的分类；fig-memo / moeyo / hpoi 的记事显示站点分类。后面的「标签筛选」就是按这些标签过滤。',
        target: 'timeline-card-tags',
        placement: 'bottom',
      },
      {
        id: 'filter',
        title: '按标签筛选',
        description:
          '点右下角标签按钮打开筛选浮窗：胶囊可多选，命中任意一个就显示（并集），没命中的条目隐藏；点「全部」清空筛选。可选项包括本地库分类标签、「转贴」，以及已开启的 fig-memo / moeyo / hpoi——没有按 X / Pawchive / pixiv 平台筛选的胶囊。',
        action: openTimelineFilter,
        cleanup: closeTimelineFilter,
        target: 'timeline-filter-popup',
        placement: 'left',
      },
      {
        id: 'settings-timeline',
        title: '相关设置 · 时间流显示',
        description:
          '设置 → 常规 → 时间流：「正文最大字数」（默认 200，超出折叠）、「单条最大图片数」（默认 6，超出提示还有 N 张）、「保留天数」（默认 7，范围 1~30；时间流与订阅结果缓存都按这个天数保留）。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-timeline',
        placement: 'bottom',
      },
      {
        id: 'settings-moeyo-timeline',
        title: '相关设置 · moeyo 进时间流的分类',
        description:
          '设置 → 站点 → moeyo：「进时间流的分类」决定哪些 moeyo 新文章会进入时间流；不勾的分类不会作为新记事出现，全部不勾则 moeyo 不进时间流（但仍可在 moeyo 页单独浏览）。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-moeyo-timeline',
        placement: 'bottom',
      },
      {
        id: 'settings-hpoi-timeline',
        title: '相关设置 · hpoi 进时间流',
        description:
          '设置 → 站点 → hpoi：勾选要进时间流的分类（手办 / 动漫模型 / Doll娃娃 / 毛绒布偶 / 真实模型，可多选；全部不勾则时间流不显示 hpoi）。打开「只看收藏相关」后，时间流只保留已收藏词条或关联厂商 / 作品 / 角色有新情报的条目；登录 hpoi 后才能看到 R18 内容。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-hpoi-timeline',
        placement: 'bottom',
      },
      {
        id: 'date-scrubber',
        title: '按日期快速定位',
        description:
          '右下角时钟按钮可展开日期刻度条：按住上下拖动会显示日期与「X 天前」，松手定位到该日期附近的第一条内容并自动加载足够条数；点空白处取消。刻度按当前保留天数生成。',
        route: 'timeline',
        target: 'timeline-date-scrubber',
        placement: 'left',
      },
      {
        id: 'refresh',
        title: '手动刷新与自动刷新',
        description:
          '右下角的刷新会检查全部订阅，包含暂停的作者，并更新已开启的 HPOI 情报。动态页每 20 分钟自动刷新资讯列表。作者按各自的间隔定时检查。',
        target: 'timeline-refresh-btn',
        placement: 'left',
      },
      {
        id: 'retweet',
        title: '转贴与订阅原作者',
        description:
          '转贴只进时间流、不自动下载。转贴卡片底部可以「订阅原作者」（默认 12 小时 / 照片+视频+GIF / 不含转推）；右侧下拉可改刷新间隔、媒体类型，或勾选「转推（只进时间流）」。已订阅时按钮会变成「更新订阅」。',
        target: 'timeline-sample-retweet-subscribe',
        placement: 'top',
      },
      {
        id: 'context-menu',
        title: '右键菜单：图片与媒体',
        description:
          '在图片 / GIF 上右键：复制图像、复制切割图像、WD14 识别标签、打开本地储存位置（已下载时）、打开原网页 / 复制原网页；未下载的图片、GIF 或视频还会多一项「保存到本地」，点击后走正常下载队列。已下载的视频右键可「打开 / 在资源管理器中打开」。',
        demo: 'timeline-context-menu',
        placement: 'bottom',
      },
      {
        id: 'settings-split',
        title: '相关设置 · 图片切割',
        description:
          '右键「复制切割图像」按这里的预设切割：切割方向（左右切竖条 / 上下切横条）、切割条数（2~20，默认 4）；打开「附带作者 / 原帖信息」后，除 N 张图外还会把作者 ID / 原文链接以文本一并写入剪贴板（粘贴即 N 张图）。',
        route: 'settings',
        settingsTab: 'download',
        target: 'settings-split',
        placement: 'bottom',
      },
      {
        id: 'settings-wd14',
        title: '相关设置 · WD14 视觉识别',
        description:
          '右键「WD14 识别标签」会对图片跑 WD14，按类别展示中英标签（越靠前置信度越高），勾选后可一键复制英文关键词到剪贴板。使用前先在这里下载模型：设置 → 工具与数据 → 视觉识别（WD14）；引擎默认内置 CPU（无需 Python），也可切换外挂 Python 用 GPU；模型目录、每篇取图数也在这一节调整。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-wd14',
        placement: 'bottom',
      },
      {
        id: 'finish',
        title: '找不到某条动态时',
        description:
          '先清除标签筛选，再看「设置 → 常规 → 时间流」里的保留天数。要确认订阅是否检查成功，点动态右下角的铃铛看检查时间。',
        route: 'timeline',
      },
    ],
  },
  {
    id: 'browse',
    sectionId: 'browse',
    title: '在探索里找作者',
    description:
      '三个平台页面布局一致：检索 → 信息卡 → 下载配置（订阅 / 观察）→ 媒体网格；依次看每个平台的入口与差异',
    steps: [
      {
        id: 'site-tabs',
        title: '在顶部切换站点',
        description:
          '侧栏「探索」把原来的 X 主页、Pawchive 和 pixiv 放在一起。先点顶部的站点标签，再粘贴该站的链接或 ID。',
        route: 'home',
        target: 'site-navigation',
      },
      {
        id: 'x-search',
        title: 'X · 加载作者',
        description:
          '从左上角登录 X 后，可以输入用户名、@用户名、主页链接或推文链接。没有加载作者时，引导会用带「示例」标记的内容说明操作。',
        route: 'home',
        target: 'browse-search',
        placement: 'bottom',
      },
      {
        id: 'x-user',
        title: 'X · 用户信息卡',
        description:
          '加载成功后出现用户信息卡：头像、昵称、共 N 个媒体、@用户名，点击卡片可跳转到 x.com 主页。没有真实数据时这里显示带「示例」标记的信息卡、配置与网格，方便了解布局。',
        target: 'browse-user-info',
        placement: 'bottom',
      },
      {
        id: 'x-config',
        title: 'X · 下载配置、订阅与观察',
        description:
          '下载配置：日期范围（至今 / 7 天 / 15 天 / 1 个月 / 6 个月 / 1 年）、媒体类型（视频 / 照片 / GIF，至少选一种）、转推（订阅时一并抓取转推，只进时间流不下载，默认关）、下载源「帖子」（能下更早但较慢）/「媒体」（更快）；点「开始下载」创建任务。下方选择刷新间隔（15 分钟~1 天）：订阅 = 自动检查并下载新内容；👀 观察 = 只进时间流不下载；已订阅 / 已观察可点击取消。',
        target: 'browse-download-config',
        placement: 'bottom',
      },
      {
        id: 'x-grid',
        title: 'X · 媒体网格与单条下载',
        description:
          '网格每张卡片是一条媒体：悬停显示「打开推文 / 下载图片 / 下载视频 / 下载 GIF（视频）」；视频右下角显示时长、GIF 有角标；滚动到底自动加载更多，没有更多时提示「列表没有更多数据了」。单条下载和批量任务都会出现在窗口底栏打开的下载队列。',
        target: 'browse-media-grid',
        placement: 'top',
      },
      {
        id: 'paw-search',
        title: 'Pawchive · 检索创作者',
        description:
          '在「探索」顶部切到 Pawchive。输入创作者链接或数字 ID，点「检索」。这里无需登录 X。没有检索结果时，引导会用示例预览说明操作。',
        route: 'archiver',
        target: 'browse-search',
        placement: 'bottom',
      },
      {
        id: 'paw-config',
        title: 'Pawchive · 批量下载与订阅',
        description:
          '配置区叫「批量下载与订阅」：日期范围（至今 / 7 天 / 30 天 / 90 天 / 1 年）、媒体类型（照片 / 视频 / GIF）、「开始下载全部」、订阅刷新间隔（15 分钟~1 天）、转贴模式下拉（转贴在三个平台都只进时间流、不下载）、订阅 / 观察。下载固定按「保存目录 / 创作者名 / 帖子标题」建目录，不受文件夹模板影响。',
        target: 'browse-download-config',
        placement: 'bottom',
      },
      {
        id: 'paw-grid',
        title: 'Pawchive · 帖子网格',
        description:
          '一帖一格：封面取首张图片；左上「N 附件」、左下「部分仅预览」、右上「MEGA」（正文提取的网盘链接）、右下「视频」；悬停操作为「打开帖子 / 下载 (N)」——全部仅预览时变为「下载缩略图 (N)」，没有附件只有 MEGA 时变为「下载 MEGA (N)」。没有内容时底部显示「暂无内容」。',
        target: 'browse-media-grid',
        placement: 'top',
      },
      {
        id: 'pixiv-entry',
        title: 'pixiv · 需要先登录',
        description:
          '切到 pixiv：这个平台需要先登录才能搜索与下载。未配置时这里显示「尚未配置 pixiv 登录」提示和「去设置」按钮（仍会显示示例预览）；下一步会直接带你去 设置 → 站点 → pixiv 的登录位置。已经登录的话这里会直接显示搜索栏：支持画师主页链接 / 作品链接 / 数字 ID，按钮「加载」。',
        route: 'pixiv',
        target: 'pixiv-entry',
        placement: 'bottom',
      },
      {
        id: 'pixiv-settings-login',
        title: 'pixiv · 前往设置登录',
        description:
          '点「打开 pixiv 登录页」，在浏览器完成验证。导航测试版不会注册系统回调。如果拿到 pixiv://account/login?code=… 地址，请尽快把完整地址粘回这里并点「完成登录」。不要分享登录地址或令牌。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-pixiv-login',
        placement: 'bottom',
      },
      {
        id: 'pixiv-config',
        title: 'pixiv · 画师信息、下载配置与订阅',
        description:
          '回到 pixiv 页面加载画师后：画师卡显示名称、@account、pixiv ID，可点击跳转 pixiv 主页。下载配置：作品类型（插画 / 漫画 / 动图，勾选同时决定批量下载与订阅的类型，至少勾一种）、时间范围（至今 / 最近 1 个月 / 最近 1 年）、「开始下载全部（按筛选）」；订阅追新：间隔 1 / 3 / 6 / 12 小时、1 / 2 天，「订阅该画师 / 已订阅」自动追新下载，「👀 观察 / 已观察」只进时间流。R18 内容需 pixiv 账号开启「R-18 表示」；ugoira 动图默认存 mp4，开启「GIF 转真 gif」后存 gif。',
        route: 'pixiv',
        target: 'browse-download-config',
        placement: 'bottom',
      },
      {
        id: 'pixiv-grid',
        title: 'pixiv · 作品网格',
        description:
          '作品网格每张卡片是一件作品：右上角显示类型（插画 / 漫画 / 动图 · N图），R18 作品左上角有 R18 标；悬停操作为「打开原作品 / 下载（全部页）」。滚动到底自动加载更多，加载完显示已加载全部 N 件作品。',
        target: 'browse-media-grid',
        placement: 'top',
      },
      {
        id: 'finish',
        title: '三平台对照与收尾',
        description:
          '在作者页选择「观察」只看更新，选择「订阅」可自动下载新作。旧作按需手动下载。回「动态」点铃铛管理订阅，从底栏打开下载队列查看进度。',
        route: 'home',
      },
    ],
  },
  {
    id: 'library',
    sectionId: 'library',
    title: '整理文件与识别标签',
    description:
      '从本地库的库根与标签树讲起，进入示例文件夹体验详情、视觉筛选与图片查看，再串起 WD14 与图片切割设置',
    steps: [
      {
        id: 'overview',
        title: '本地库是什么',
        description:
          '本地库用来浏览和整理已下载的媒体：默认库根就是下载保存目录，也可以添加外部库根；它不会移动磁盘里的原始文件，标签、封面、视觉索引只保存在应用数据里。空库或播放引导时会先显示 3 个示例文件夹（卡片带「示例」标记），有真实内容后示例自动隐藏。',
        route: 'library',
        action: goLibraryHome,
        target: 'library-toolbar',
        placement: 'bottom',
      },
      {
        id: 'roots',
        title: '库根切换与管理',
        description:
          '左侧顶部的下拉切换「下载目录」或添加的外部库根；选「＋ 添加库根…」会打开「添加库根」窗口，填名称并选择目录即可；右侧齿轮打开「管理库根」，可改名或移除外部库根（移除只删配置，不删磁盘文件；下载目录默认且不可移除）。',
        action: goLibraryHome,
        target: 'library-roots',
        placement: 'right',
      },
      {
        id: 'categories',
        title: '左侧分类标签树',
        description:
          '「全部」显示当前库根的所有一级文件夹，「未打标签」显示未归类的文件夹；「自定义标签」支持多级（示例中为 手办 > 比例手办 / 景品）。点标签只显示属于该标签（含子标签）的文件夹并显示数量；底部「新建标签」；标签悬停「⋯」可新建子标签 / 重命名 / 删除（只解除文件夹关联，不删文件夹）。',
        action: goLibraryHome,
        target: 'library-category-sidebar',
        placement: 'right',
      },
      {
        id: 'sidebar-toggle',
        title: '折叠 / 展开标签树',
        description:
          '标签树与内容之间的竖条按钮：点 ‹ 折叠标签树，把浏览区域让宽；点 › 再展开。',
        action: goLibraryHome,
        target: 'library-sidebar-toggle',
        placement: 'right',
      },
      {
        id: 'folder-card',
        title: '文件夹卡片与右键菜单',
        description:
          '每张卡片显示封面、文件夹名、媒体数、左上角「N 标签」、平台角标（X / Pawchive / pixiv）和右上角紫色眼睛（已视觉识别）。点击卡片进入文件夹；右键菜单：打开、在资源管理器中打开、标签（子菜单勾选 / 新建标签并添加）、属性（名称 / 标签 / 媒体数 / 全部文件 / 占用空间 / 路径）、清除视觉标签、恢复默认缩略图。示例文件夹的右键菜单只保留打开示例与属性演示。',
        action: goLibraryHome,
        target: 'library-sample-folder',
        placement: 'bottom',
      },
      {
        id: 'toolbar',
        title: '顶部工具栏',
        description:
          '工具栏从左到右：筛选文件夹名、N 个文件夹、多选、识别、视觉筛选、排序、刷新。刷新会重新扫描当前库根（先显示持久化摘要秒开，再后台增量更新，首次或强制刷新时显示扫描进度）；筛选和排序只影响当前列表，不移动磁盘文件。',
        action: goLibraryHome,
        target: 'library-toolbar',
        placement: 'bottom',
      },
      {
        id: 'multi-select',
        title: '多选批量操作',
        description:
          '点「多选」进入多选模式：勾选文件夹后可「全选 / 取消全选」「添加标签」「移除标签」「清空标签」「识别所选」「清除视觉」或「清空选择」；在示例模式里可以勾选示例文件夹体验交互，批量操作不会改动真实文件。',
        action: goLibraryHome,
        target: 'library-select-btn',
        placement: 'bottom',
      },
      {
        id: 'sample-folder',
        title: '进入文件夹详情',
        description:
          '点击文件夹进入详情。顶部信息条：上一个 / 下一个切换文件夹、文件夹名、已打标签（可点 × 移除）、「标签」按钮（勾选多个标签、新建标签并添加、清空该文件夹标签）；上方还有面包屑与「上一级 / 返回库」。工具栏有媒体数、多选、识别、视觉筛选、清除标签、排序、刷新；有子文件夹时可切「平铺 / 按文件夹」。文件网格每页 120 张。',
        action: openSampleLibraryFolder,
        target: 'library-sample-info',
        placement: 'bottom',
      },
      {
        id: 'sample-toolbar',
        title: 'WD14 识别与眼睛角标',
        description:
          '「识别」会对当前文件夹（含子文件夹）里的图片跑 WD14 视觉识别；多选后按钮变为「识别所选」；识别在后台运行、有进度条、可停止。识别过的文件夹 / 图片会带紫色眼睛角标；「清除标签 / 清除视觉标签」清掉后可重新识别。示例文件都已预置视觉标签，可以直接体验筛选；真实识别需要先在设置里下载 WD14 模型。',
        action: openSampleLibraryFolder,
        target: 'library-sample-toolbar',
        placement: 'bottom',
      },
      {
        id: 'sample-vision',
        title: '视觉筛选浮窗',
        description:
          '点「视觉筛选」打开浮窗：按类别（体型 / 服装 / 发型 / 姿势 / 构图 / 元素 / 道具 / 配饰 / 内容 / 图类 / R18）列出识别出的标签胶囊，可同时选多个并切换「任一 / 同时」（并集 / 交集），显示命中数量并可一键清空；浮窗可拖动标题栏、可折叠、可关闭，位置会记住。在库根首页筛选会直接平铺命中图片（跨文件夹聚合、分页）；在文件夹内筛选则过滤当前文件网格。',
        action: openSampleVisionPanel,
        cleanup: closeSampleVisionPanel,
        target: 'library-vision-panel',
        placement: 'left',
      },
      {
        id: 'sample-file',
        title: '图片查看与右键菜单',
        description:
          '点击图片打开自研查看器：滚轮缩放、按住拖动平移、左右箭头或方向键切换、Esc 或点击空白关闭；查看器内右键有放大 / 缩小 / 向左旋转 / 向右旋转 / 重置视图。查看图片时右侧固定推文信息条显示作者 / 平台、正文、发布时间（可点开原推），下半部分列出该图的视觉标签——点标签可筛选当前目录，点 × 删除，也可选类别 + 输入中文手动添加；信息条可收起 / 关闭。文件右键：复制图像、复制切割图像（按 设置 → 下载 → 图片切割）、WD14 识别标签、在资源管理器中打开、打开原图、编辑视觉标签、设为文件夹缩略图、删除文件；视频可转 GIF，压缩包有解压 / 打开目录 / 删除。示例文件右键仅作演示。',
        action: openSampleLibraryFolder,
        target: 'library-sample-file',
        placement: 'bottom',
      },
      {
        id: 'settings-library',
        title: '相关设置 · 缩略图缓存与本地库维护',
        description:
          '设置 → 工具与数据 → 本地库：缩略图缓存（浏览时自动生成，存于应用数据目录 thumb-cache；可「一键生成缩略图缓存」「清除缩略图缓存」，显示当前缓存大小 / 文件数，清除不影响原文件）；「重新溯源本地库（联网）」在源推文被删时按文件名找回作者 / 链接；「回溯归档站文件名（联网）」按归档站模板批量重命名旧文件；「批量生成视频封面」用系统 ffmpeg 取首帧（约 0.15 秒 / 个，未安装则回退在线封面）。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-library',
        placement: 'bottom',
      },
      {
        id: 'settings-wd14',
        title: '相关设置 · WD14 视觉识别',
        description:
          '设置 → 工具与数据 → 视觉识别（WD14）：引擎可选内置 CPU（开箱即用，无需 Python）或外挂 Python（GPU，进阶）；选择模型并点「下载模型」，显示「已就绪 / 未下载」；可改模型目录、外挂模式的 Python / 脚本 / CUDA 库目录并「一键安装依赖」；「每篇取图数」影响 fig-memo / moeyo 文章级视觉识别（1 张 / 5 张 / 全量）；「释放模型 / 停止进程」可手动卸载，内置模型空闲 5 分钟也会自动卸载。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-wd14',
        placement: 'bottom',
      },
      {
        id: 'settings-split',
        title: '相关设置 · 图片切割',
        description:
          '本地库图片右键的「复制切割图像」也使用这里的预设：切割方向（左右切竖条 / 上下切横条）、切割条数（2~20，默认 4）；打开「附带作者 / 原帖信息」后，除 N 张图外还会把作者 / 原文链接以文本一并写入剪贴板，粘贴即 N 张图。',
        route: 'settings',
        settingsTab: 'download',
        target: 'settings-split',
        placement: 'bottom',
      },
      {
        id: 'finish',
        title: '本地库要点回顾',
        description:
          '本地库 = 浏览与整理已下载内容：默认库根是下载目录，可加外部库根；左侧标签树管理分类，文件夹卡片可多选批量操作与右键打标签；进入文件夹后可查看图片 / 视频 / GIF、用 WD14 识别与视觉筛选、在查看器右侧看推文信息与编辑视觉标签；缩略图缓存、溯源、归档站文件名与视频封面在 设置 → 工具与数据 → 本地库，WD14 模型在 设置 → 工具与数据 → 视觉识别（WD14），图片切割预设在 设置 → 下载 → 图片切割。示例文件夹只用于演示，真实内容到来后会自动隐藏。',
        route: 'library',
      },
    ],
  },
  {
    id: 'figmemo-moeyo',
    sectionId: 'figmemo-moeyo',
    title: '浏览评测与关联词条',
    description:
      '两个评测文章站布局和操作高度类似：以 fig-memo 为主讲列表、标签树、视觉识别与详情，最后看 moeyo 的差异',
    steps: [
      {
        id: 'figmemo-list',
        title: '列表页 · 筛选与卡片',
        description:
          '进入 fig-memo 列表：顶部工具栏从左到右是 分类下拉、厂商选择、年份下拉、只看收藏（心形）、搜索标题、篇数、排序（日期新→旧 / 旧→新、Hpoi 评分高→低 / 低→高）、刷新（重新拉取站点文章列表，不是检查订阅）；每页 60 篇，底部分页器可跳页。列表始终显示站点全部文章，不局限于已订阅分类。卡片显示封面、标题、日期、首个分类、图片数；右下角角标：已下载（蓝勾）、已收藏（红心）、已打标签（标签图标）、已视觉识别（紫色眼睛），另有 ★ Hpoi 评分。',
        route: 'figmemo',
        target: 'figmemo-toolbar',
        placement: 'bottom',
      },
      {
        id: 'figmemo-sidebar',
        title: 'fig-memo · 左侧标签树',
        description:
          '左侧竖条按钮可折叠 / 展开标签树（‹ 收起、› 展开）。面板顶部有「全部」「未打标签」「新建标签」「多标签」；开启「多标签」后可多选标签并用「交集 / 并集」切换规则，底部已选标签胶囊可逐个 × 移除。多级标签树：点标签只看包含它（含子标签）的文章；悬停「⋯」可新建子标签 / 重命名 / 移动到…（改父级）/ 删除（子标签一起删，不影响文章）；分类 / 厂商 / 年份 / 姿势·发型·体型等由站点数据自动生成，也可手动打标签；顶部的分类 / 厂商 / 年份下拉就是快捷筛选。moeyo 没有左侧标签树，只用顶部分类 + 年份下拉。',
        action: ensureFigmemoSidebar,
        target: 'figmemo-tag-sidebar',
        placement: 'right',
      },
      {
        id: 'figmemo-card',
        title: 'fig-memo · 卡片与封面右键',
        description:
          '点击卡片进入文章详情。封面右键菜单：复制图像、复制切割图像（按 设置 → 下载 → 图片切割 的预设）、WD14 识别标签、打开原网页 / 复制原网页、打开文章；本地已下载的封面还会多「打开本地储存位置」。moeyo 卡片布局与右键菜单完全一致，只是没有「已打标签 / 已视觉识别」角标和 Hpoi 评分。',
        target: 'figmemo-article-card',
        placement: 'bottom',
      },
      {
        id: 'figmemo-vision',
        title: 'fig-memo · 视觉识别与筛选',
        description:
          '右下角两枚悬浮圆钮：⚡ 对当前筛选出的文章跑 WD14 视觉识别（后台运行、显示进度、可点停止，处理完卡片出现紫色眼睛角标）；⚙ 展开 / 收起「视觉标签」筛选面板，可切换「任一（并集）/ 同时（交集）」、点标签胶囊筛选、查看已识别篇数、一键清空。视觉标签也能在文章详情右下角眼睛按钮里手动增删。模型 / 引擎 / 每篇取图数在 设置 → 工具与数据 → 视觉识别（WD14）。moeyo 没有这套视觉标签功能。',
        target: 'figmemo-vision-tools',
        placement: 'left',
      },
      {
        id: 'figmemo-detail',
        title: '详情页 · 顶部、图片与正文',
        description:
          '进入文章详情：顶部 返回 / 上一篇 / 下一篇（空格键也可下一篇）/ 当前序号 / 在原站打开。文章头部显示标题、发布时间、分类标签、文章标签（姿势 / 发型 / 体型等）以及「N 张图 · 已下载 / 未下载」。图片网格里已下载的优先用本地缩略图（点开大图预览），远程图经本地代理并带站点 Referer；图片右键：复制图像、复制切割图像、WD14 识别标签、打开原网页 / 复制原网页、保存到本地。正文保留原站格式，选中文字右键可复制 / 搜索等。moeyo 正文里指向其他 moeyo 文章的链接会在 app 内直接打开。',
        action: openFirstFigmemoArticle,
        target: 'figmemo-detail-toolbar',
        placement: 'bottom',
      },
      {
        id: 'figmemo-hpoi',
        title: 'hpoi 匹配浮窗（两站共用）',
        description:
          '右上角 Hpoi 匹配浮窗（仅部分分类显示）：打开详情后自动按标题 / 正文匹配 hpoi 候选并默认关联第一条；已关联时显示 hpoi 封面、名称、厂商、比例、评分、评论数和标签，可点「在 Hpoi 打开」「解除关联」「重新检索」；候选不对或未匹配时可手动输入 hpoi 链接或词条 ID。moeyo 会先从正文提取「発売元 / 商品名 / 比例」再搜索，匹配更准。',
        action: openFirstFigmemoArticle,
        target: 'hpoi-match-panel',
        placement: 'left',
      },
      {
        id: 'figmemo-actions',
        title: '详情页 · 右下角浮动操作',
        description:
          'fig-memo 详情右下角：文章标签按钮（打开浮窗，按姿势 / 发型 / 体型等分组点选，支持「＋自定义」输入、底部新建分类，带已选标签数角标）、视觉标签眼睛按钮（查看模型识别结果，可 × 删除，也可选类别 + 输入中文手动添加）、收藏（红心）、返回列表（从其他页面跳进来时显示）、保存该文章（下载全部图片到本地，按 fig-memo/<日期 标题> 建目录）、hpoi 词条按钮（已关联时显示，点击在 app 内打开词条）。moeyo 详情右下角只有 收藏 / 返回列表 / 保存该文章 / hpoi 词条按钮，没有文章标签和视觉标签按钮。',
        action: openFirstFigmemoArticle,
        target: 'figmemo-floating-actions',
        placement: 'left',
      },
      {
        id: 'moeyo-list',
        title: 'moeyo · 列表页差异',
        description:
          '切到 moeyo：列表布局与 fig-memo 一致——顶部分类下拉、年份下拉、只看收藏、搜索标题、篇数、排序（只有日期新→旧 / 旧→新）、刷新；没有厂商筛选、没有左侧标签树、没有视觉识别与文章标签，卡片右下角只有已下载（蓝勾）与已收藏（红心）。',
        route: 'moeyo',
        target: 'moeyo-toolbar',
        placement: 'bottom',
      },
      {
        id: 'moeyo-detail',
        title: 'moeyo · 详情页与同词条跳转',
        description:
          '点击卡片进入 moeyo 详情：顶部同样是 返回 / 上一篇 / 下一篇（空格）/ 序号 / 在原站打开；若关联了 hpoi 词条且 fig-memo 也有同一词条的文章，顶部会多出「在 fig-memo 查看」，一键跳到同款手办文章（带返回列表）。正文会提取「発売元 / 商品名 / 比例」供 hpoi 搜索；正文内指回 moeyo 的链接会在 app 内打开；图片 / 正文右键菜单、Hpoi 匹配浮窗、右下角 收藏 / 返回列表 / 保存该文章（按 moeyo/<日期 标题> 建目录）/ hpoi 词条按钮 与 fig-memo 一致。',
        action: openFirstMoeyoArticle,
        target: 'moeyo-detail-toolbar',
        placement: 'bottom',
      },
      {
        id: 'moeyo-timeline',
        title: 'moeyo · 进时间流的分类',
        description:
          '设置 → 站点 → moeyo 的「进时间流的分类」决定哪些 moeyo 新文章作为「记事」进入时间流（全不勾 = moeyo 不进时间流，但仍可在 moeyo 页单独浏览）；fig-memo / moeyo 的新文章都会进时间流，在时间流里按站点分类筛选并点「查看正文」可跳到详情。fig-memo 的「重建标签树」也在 设置 → 站点 → fig-memo 一节底部。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-moeyo-timeline',
        placement: 'bottom',
      },
      {
        id: 'finish',
        title: '两站差异回顾',
        description:
          '共同点：默认关闭需启用、建库 / 刷新 / 每 24 小时自动检查、分类订阅、只看收藏、封面与详情右键、hpoi 匹配、保存文章、图片经本地代理加载。差异：fig-memo 有左侧多级标签树（分类 / 厂商 / 年份 + 手动文章标签）、多标签交集 / 并集、Hpoi 评分排序、文章标签、WD14 视觉识别与筛选、已打标签 / 已视觉识别角标、重建标签树；moeyo 只有分类 + 年份筛选与日期排序，无厂商 / 无标签树 / 无文章标签 / 无视觉标签，有「进时间流的分类」、同词条「在 fig-memo 查看」，并提取发售元 / 商品名 / 比例用于 hpoi 搜索。',
        route: 'figmemo',
      },
    ],
  },
  {
    id: 'hpoi',
    sectionId: 'hpoi',
    title: '搜索词条与浏览相册',
    description:
      '从 hpoi 页面结构讲起：搜索、情报流、词条详情与浮动按钮、相册、收藏，再回到设置里的时间流分类、登录与离线索引',
    steps: [
      {
        id: 'home',
        title: 'HPOI 页面与搜索',
        description:
          'HPOI 是一个中文手办模型资料库与社区网站。页面顶部是搜索栏，可搜 词条 / 厂商 / 系列 / 作品 / 角色 / 原型：优先查本地离线索引，本地无结果会自动回退在线搜索并提示；未安装离线索引时搜索走在线，较慢且可能被限流。下方三个标签页：情报 / 相册 / 收藏。未登录可看公开内容，但会缺少 R18 内容以及部分收藏相关功能。',
        route: 'intel',
        action: ensureHpoiHome,
        target: 'hpoi-search',
        placement: 'bottom',
      },
      {
        id: 'tabs',
        title: '三个标签页与情报筛选',
        description:
          '「情报」标签页：分类下拉可选 手办 / 动漫模型 / Doll娃娃 / 毛绒布偶 / 真实模型；情报类型可选 全部 / 制作决定 / 官图更新 / 预定时间 / 出荷时间 / 出荷延期 / 再版确定；右侧「刷新」会刷新当前列表并回溯时间流缓存（不足 30 天时补齐）。「相册」看手办相册与 GK/DIY 相册；「收藏」看已收藏的词条与实体。',
        action: ensureHpoiHome,
        target: 'hpoi-tabs',
        placement: 'bottom',
      },
      {
        id: 'intel-list',
        title: '情报流条目',
        description:
          '每条情报显示事件标签（制作决定 / 官图更新 / 预定 / 出荷 / 延期 / 再版）、相对时间、标题 / 词条名与分类标签；点击条目进入 hpoi 词条详情；滚动到底自动加载更多。未登录时部分 R18 情报 / 内容会看不到。',
        action: ensureHpoiHome,
        target: 'hpoi-intel-list',
        placement: 'top',
      },
      {
        id: 'detail',
        title: '词条详情',
        description:
          '点情报可以看词条详情、图集和关联评测。想暂时去看别的站点，直接用上方「资讯」标签切换。切回 HPOI 会保留词条和阅读位置。点「返回」或「返回主页」才会离开当前详情。',
        action: openFirstHpoiIntel,
        target: 'hpoi-detail-toolbar',
        placement: 'bottom',
      },
      {
        id: 'detail-float',
        title: '词条详情 · 收藏与下载图片',
        description:
          '详情页右下角两个浮动按钮：心形「收藏」（收藏后可在收藏页按类别查看，并联动时间流的「只看收藏相关」）和「下载图片到本地」（把词条图片加入下载队列，保存到 保存目录/hpoi/<标题>/）。',
        action: openFirstHpoiIntel,
        target: 'hpoi-detail-float',
        placement: 'left',
      },
      {
        id: 'album',
        title: '相册',
        description:
          '切到「相册」标签页：顶部是分类按钮——相册组（手办 / 动漫模型 / Doll娃娃 / 真实模型 / 毛绒布偶）与 GK / DIY 组（原创作品 / 灰模上色 / 改造 / 翻新修复）；右侧「刷新」；提示登录后可访问 R18。卡片显示封面、图片数、R18 标与作者，滚动到底加载更多；点击进入相册详情。',
        action: openHpoiAlbumTab,
        target: 'hpoi-album-filters',
        placement: 'bottom',
      },
      {
        id: 'album-detail',
        title: '相册详情',
        description:
          '相册详情顶部：返回 / 返回主页 / 在浏览器打开；显示标题、浏览数、时间、R18 标记与作者（可点主页）；右侧「关联条目」可点进 hpoi 词条；正文下方有 ExHobby 实物图（可点「更多」）、正文与图片网格（正文无图时取 ExHobby 首图作封面）；右下角可「下载相册图片」到本地。',
        action: openFirstHpoiAlbum,
        target: 'hpoi-album-detail-toolbar',
        placement: 'bottom',
      },
      {
        id: 'fav',
        title: '收藏',
        description:
          '「收藏」标签页按 周边 / 角色 / 作品 / 系列 / 原型 / 厂商 分组展示已收藏内容（词条、相册或实体卡片点心形即可收藏/取消）。收藏列表依赖离线索引解析：有收藏但不在离线索引里时会提示先更新词条库。时间流的「只看收藏相关」也会用到这里的收藏。',
        action: openHpoiFavTab,
        target: 'hpoi-fav-pane',
        placement: 'bottom',
      },
      {
        id: 'settings-timeline',
        title: '相关设置 · 启用与进时间流分类',
        description:
          '设置 → 站点 → hpoi：打开「启用 hpoi 情报」后可从「资讯」进入 HPOI，时间流也会纳入 hpoi 情报；「进时间流的分类」可勾选 手办 / 动漫模型 / Doll娃娃 / 毛绒布偶 / 真实模型（都不勾 = 时间流不显示 hpoi，但仍可在 hpoi 页面单独浏览）；打开「只看收藏相关」后，时间流只保留已收藏词条，或其关联厂商 / 作品 / 角色有新情报的条目。',
        route: 'settings',
        settingsTab: 'sites',
        target: 'settings-hpoi-timeline',
        placement: 'bottom',
      },
      {
        id: 'settings-login',
        title: '相关设置 · 登录 hpoi（建议登录）',
        description:
          '在设置 → 站点 → hpoi 的登录区域用「手机号 / 邮箱 + 密码」登录；不登录 hpoi 会缺少 R18 内容以及部分收藏相关功能，建议登录后使用。已登录时会显示账号名和「退出」按钮，登录态只保存在本机。',
        target: 'settings-hpoi-login',
        placement: 'top',
      },
      {
        id: 'settings-index',
        title: '相关设置 · 离线索引',
        description:
          '离线索引让 hpoi 搜索秒开，并支持按厂商 / 年份 / 角色筛选与收藏解析。这里显示已安装索引数量（手办 / 厂商 / 作品 / 角色）；「导入索引包…」选择 GitHub Release 的「hpoi 种子」.zip 附件；「打开索引目录」查看本地文件；「更新词条库（增量）」在已有索引时同步新词条。未安装时搜索走在线，较慢且可能被限流；hpoi 情报为只读流并已限速缓存，请勿高频请求。',
        target: 'settings-hpoi-index',
        placement: 'top',
      },
      {
        id: 'finish',
        title: 'HPOI 要点回顾',
        description:
          '三个标签页：情报 / 相册 / 收藏；顶部搜索离线索引优先、无结果回退在线；情报按分类与事件类型筛选，点条目看词条详情（信息表 / 图集 / 实物 / 相关相册 / 关联 moeyo·fig-memo / 评论）；详情右下角可收藏与下载图片；相册支持分类与 R18（登录后）；设置 → 站点 → hpoi 里管理启用、进时间流分类、只看收藏相关、登录与离线索引。时间流里的 hpoi 情报卡片可点「查看正文」直接跳回词条详情。',
        route: 'intel',
      },
    ],
  },
  {
    id: 'launcher',
    sectionId: 'launcher',
    title: '启动器：启动项、标签树与多库',
    description: '从更多功能进入启动器，添加应用和管理标签',
    steps: [
      {
        id: 'launcher-toolbar',
        title: '启动器是什么 · 搜索与添加',
        description:
          '「设置 → 工具与数据」里启用启动器后，从「更多功能 → 启动器」进入。点「添加应用」选择程序或快捷方式，也可以直接拖进来。单击选中，双击启动。',
        route: 'launcher',
        target: 'launcher-toolbar',
        placement: 'bottom',
      },
      {
        id: 'launcher-libraries',
        title: '启动器库切换与管理',
        description:
          '左侧标签树顶部的下拉切换启动器库；右侧齿轮打开「管理启动器库」：可改库名、删除库（至少保留一个）、在下方输入名称新建库（如 项目 / 游戏）。每个库的启动项和标签相互独立；删除库只删除配置，不会删除磁盘里的文件。',
        target: 'launcher-library-switcher',
        placement: 'right',
      },
      {
        id: 'launcher-tags',
        title: '左侧标签树',
        description:
          '标签树与本地库风格一致：全部 / 未打标签 / 自定义标签（支持多级）；底部「新建标签」；标签行菜单可新建子标签 / 重命名 / 删除（删除标签只解除关联，不删启动项）。点标签筛选启动项并显示数量；可以把启动项拖到某个标签上直接归类；拖动标签可调整顺序、拖到另一标签上变成子标签、拖到「拖到这里移到根级」移回顶层；标签树与内容之间的竖条按钮可折叠 / 展开。',
        target: 'launcher-tag-sidebar',
        placement: 'right',
      },
      {
        id: 'launcher-entries',
        title: '启动项卡片与右键',
        description:
          '每张卡片显示图标、名称和最多 3 个标签胶囊。单击选中（蓝色描边），双击启动；卡片右键菜单：启动、在资源管理器中显示、编辑（名称 / 标签 / 图标等）、删除；拖动卡片可排序。示例启动项只用于演示，双击 / 右键只会提示不会真的执行。',
        target: 'launcher-entry-card',
        placement: 'bottom',
      },
    ],
  },
  {
    id: 'interface',
    sectionId: 'appearance',
    title: '界面、侧栏与主题',
    description: '侧栏自定义、仅显示图标、设置二级导航、界面主题与应用常用设置',
    steps: [
      {
        id: 'sidebar',
        title: '侧栏自定义',
        description:
          '在「更多功能 → 设置 → 常规 → 侧栏」打开「仅显示图标」可缩窄侧栏。点「编辑侧边栏」可调整探索、资讯和更多功能组内的顺序及可见性。订阅管理在动态右下角，下载队列在窗口底部。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-sidebar',
        placement: 'bottom',
      },
      {
        id: 'sidebar-modal',
        title: '编辑侧边栏',
        description:
          '用上下箭头调整组内顺序，开关控制页面是否显示。找不到某个站点时，请检查这里的可见性，以及「站点」里的启用开关。',
        action: openSettingsSidebarModal,
        cleanup: closeSettingsSidebarModal,
        target: 'settings-sidebar-modal',
        placement: 'right',
      },
      {
        id: 'settings-nav',
        title: '设置二级导航与可折叠面板',
        description:
          '设置页左侧有常规、下载、站点、工具与数据四组。退出引导后可按 Ctrl+F 搜索设置，用方向键选择、Enter 定位。本地库、fig-memo、启动器的标签树可以折叠。视觉筛选等浮窗可以拖动标题栏，位置会记住。',
        target: 'settings-tab-general',
        placement: 'right',
      },
      {
        id: 'theme',
        title: '界面主题',
        description:
          '设置 → 常规 → 应用 → 界面主题：可选 浅色（默认）/ 深色 / 跟随主题。浅色 / 深色点击立即生效、无需重启；跟随主题会随系统深色模式实时切换。深色模式使用低对比蓝灰配色，并同步适配设置、时间流、本地库等自定义页面。',
        target: 'settings-theme',
        placement: 'bottom',
      },
      {
        id: 'app-extra',
        title: '应用常用设置',
        description:
          '在这里选择关窗口时最小化到托盘或退出。导航测试版不会修改 Windows 开机自启动项。排查问题时可以开启日志并重启复现。',
        target: 'settings-app-extra',
        placement: 'bottom',
      },
    ],
  },
  {
    id: 'data',
    sectionId: 'data',
    title: '备份、迁移与撤销',
    description:
      '区分「用户数据备份 zip」与「全量迁移 .pspider」，并说明数据目录与导入注意事项',
    steps: [
      {
        id: 'backup',
        title: '用户数据备份与订阅导出',
        description:
          '「导入订阅」追加 JSON 里的新作者，跳过已有订阅。「导入用户数据」会用 ZIP 覆盖相应数据文件，原文件备份为 *.pre-import。恢复后要重启，不能使用全量迁移的撤销功能。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-backup',
        placement: 'bottom',
      },
      {
        id: 'full-sync',
        title: '全量迁移（换电脑）',
        description:
          '点「导出全部数据」生成 .pspider 包。图片和视频请单独复制。在新电脑先设置下载目录，再点「导入数据（增量）」预览。确认后合并，冲突以本机为准，导入后需重启。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-full-sync',
        placement: 'bottom',
      },
      {
        id: 'undo',
        title: '预览撤销范围',
        description:
          '「撤销上次导入」只适用于最近一次实际写入的全量迁移。取消预览不会改动数据。请保留 *.bak-import-*，等下载结束后再点「撤销并重启」。相关文件有后续改动时程序会停止撤销。',
        target: 'settings-undo-import',
        placement: 'bottom',
      },
      {
        id: 'finish',
        title: '数据与备份要点',
        description:
          '只备份常用偏好、订阅、标签和收藏可用用户数据 ZIP。换机时用全量迁移包，并单独复制图片和视频。登录、代理、密钥和智能体授权留在本机。旧包可能含有敏感信息，请勿分享。',
      },
    ],
  },
  {
    id: 'spectator',
    sectionId: 'spectator',
    title: '超级旁观者模式',
    description: '定位到设置 → 常规 → 应用 → 超级旁观者模式',
    steps: [
      {
        id: 'spectator-switch',
        title: '只浏览、不自动下载',
        description:
          '设置 → 常规 → 应用 → 超级旁观者模式。开启后不进行任何「自动」下载：订阅检查、fig-memo / moeyo 追新只更新列表与时间流，不保存到本地；侧栏主色会变成粉色提醒。手动保存文章、手动建库、手动下载仍可正常使用；关闭开关即恢复自动下载。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-spectator',
        placement: 'bottom',
      },
    ],
  },
  {
    id: 'image-search',
    sectionId: 'image-search',
    title: '以图搜图',
    description: '定位到设置 → 工具与数据 → 以图搜图',
    steps: [
      {
        id: 'image-search-setting',
        title: '资源管理器右键以图搜图',
        description:
          '导航测试版不会在 Windows 资源管理器中添加或移除右键菜单。已有入口可能由其他版本注册。使用 Google Lens 搜图会先上传本地图片以获取公开地址，请勿上传私密图片。',
        route: 'settings',
        settingsTab: 'tools',
        target: 'settings-image-search',
        placement: 'bottom',
      },
    ],
  },
  {
    id: 'builtin-proxy',
    sectionId: 'proxy',
    title: '内置代理（Clash 订阅）',
    description: '定位到设置 → 常规 → 代理 → 内置代理',
    steps: [
      {
        id: 'builtin-proxy-block',
        title: '使用内置代理',
        description:
          '需要内置代理时，先安装内核，填入自己的 Clash 订阅链接并开启。这里可以选择节点和测速。修改系统代理选项或手动地址会关闭内置代理。请妥善保管订阅链接。',
        route: 'settings',
        settingsTab: 'general',
        target: 'settings-builtin-proxy',
        placement: 'bottom',
      },
    ],
  },
];

export function getRealGuideTour(id: string | null): RealGuideTour | null {
  if (!id) return null;
  return REAL_GUIDE_TOURS.find((t) => t.id === id) ?? null;
}

// 只在用户主动播放时解析可用页面。没有可演示的页面时指出开关位置，无需代用户启用。
export function resolveRealGuideSteps(
  tour: RealGuideTour,
  visibleRoutes: ReadonlySet<string>,
): RealGuideStep[] {
  const pages = tour.steps
    .map((s) => s.route)
    .filter((id): id is string => !!id && id !== 'settings');
  if (pages.length && !pages.some((id) => visibleRoutes.has(id))) {
    const news = tour.id === 'hpoi' || tour.id === 'figmemo-moeyo';
    const launcher = tour.id === 'launcher';
    const target = news
      ? tour.id === 'hpoi'
        ? 'settings-hpoi-enable'
        : 'settings-figmemo-enable'
      : launcher
        ? 'settings-launcher-enable'
        : 'settings-sidebar';
    return [
      {
        id: 'enable-page',
        title: '先让页面显示出来',
        description:
          (news
            ? '先在「站点」启用需要的资讯站点。'
            : launcher
              ? '先在「工具与数据」启用启动器。'
              : '') +
          '如果页面已隐藏，请到「常规 → 侧栏 → 编辑侧边栏」恢复显示，之后重新播放本章引导。',
        route: 'settings',
        settingsTab: news ? 'sites' : launcher ? 'tools' : 'general',
        target,
      },
    ];
  }
  // 后续步骤通常省略所在页面。补齐后，跨页点「上一步」也能回到正确的页面。
  let route: string | undefined;
  let settingsTab: string | undefined;
  return tour.steps
    .map((step) => {
      route = step.route ?? route;
      settingsTab =
        route === 'settings' ? step.settingsTab ?? settingsTab : undefined;
      return { ...step, route, settingsTab };
    })
    .filter((step) => {
      if (step.route && !visibleRoutes.has(step.route)) return false;
      if (step.id === 'pixiv-settings-login' && !visibleRoutes.has('pixiv'))
        return false;
      if (step.id === 'moeyo-timeline' && !visibleRoutes.has('moeyo'))
        return false;
      if (!step.when) return true;
      try {
        return step.when();
      } catch {
        return true;
      }
    });
}
