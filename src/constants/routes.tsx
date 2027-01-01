import { ComponentType, lazy, ReactElement, useState } from 'react';
import { TimelinePage } from '../pages/Timeline';
import { Route } from '../interfaces/Route';
import {
  SettingFilled,
  DownloadOutlined,
  InfoCircleFilled,
  BellOutlined,
  BarChartOutlined,
  ClockCircleOutlined,
  FolderOutlined,
  GiftOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import xIcon from '../assets/platform-icons/x.svg';
import pawchiveIcon from '../assets/platform-icons/pawchive.svg';
import figmemoIcon from '../assets/platform-icons/figmemo.svg';
import moeyoIcon from '../assets/platform-icons/moeyo.svg';
import pixivIcon from '../assets/platform-icons/pixiv.svg';

/**
 * 侧栏用站点图标：单色 SVG 走 CSS mask + `bg-current`，
 * 从而跟随按钮颜色（未选中=白、选中=主题色），与 antd 图标一致。
 */
function siteIcon(src: string): ReactElement {
  return (
    <span
      aria-hidden
      className="inline-block h-[1em] w-[1em] bg-current align-[-0.125em]"
      style={{
        WebkitMaskImage: `url("${src}")`,
        maskImage: `url("${src}")`,
        WebkitMaskRepeat: 'no-repeat',
        maskRepeat: 'no-repeat',
        WebkitMaskPosition: 'center',
        maskPosition: 'center',
        WebkitMaskSize: 'contain',
        maskSize: 'contain',
      }}
    />
  );
}

// 只保留页面模块，离开路由时仍卸载组件。加载失败可单独重试，不重启后台任务。
function deferredPage(load: () => Promise<ComponentType>) {
  let loaded: ComponentType | undefined;
  let pending: Promise<{ default: ComponentType }> | undefined;
  function preload() {
    pending ??= load().catch((error: unknown) => {
      log.warn('加载页面失败', error);
      return RetryPage;
    }).then((component) => {
      loaded = component;
      return { default: component };
    });
    return pending;
  }
  let Page = lazy(preload);
  function RetryPage(): ReactElement {
    const [retry, setRetry] = useState(false);
    if (retry) return <Page />;
    return (
      <button className="mt-8 text-ant-color-primary" onClick={() => {
        loaded = undefined;
        pending = undefined;
        Page = lazy(preload);
        setRetry(true);
      }}>
        页面加载失败，点击重试
      </button>
    );
  }
  function DeferredPage() {
    const Component = loaded ?? Page;
    return <Component />;
  }
  return Object.assign(DeferredPage, { preload });
}

const Homepage = deferredPage(() =>
  import('../pages/Homepage').then((m) => m.Homepage),
);
const Archiver = deferredPage(() =>
  import('../pages/Archiver').then((m) => m.Archiver),
);
const LibraryPage = deferredPage(() =>
  import('../pages/Library').then((m) => m.LibraryPage),
);
const LauncherPage = deferredPage(() =>
  import('../pages/Launcher').then((m) => m.LauncherPage),
);
const FigmemoPage = deferredPage(() =>
  import('../pages/Figmemo').then((m) => m.FigmemoPage),
);
const MoeyoPage = deferredPage(() =>
  import('../pages/Moeyo').then((m) => m.MoeyoPage),
);
const IntelPage = deferredPage(() =>
  import('../pages/Intel').then((m) => m.IntelPage),
);
const PixivPage = deferredPage(() =>
  import('../pages/Pixiv').then((m) => m.PixivPage),
);
const DownloadManagement = deferredPage(() =>
  import('../pages/DownloadManagement').then((m) => m.DownloadManagement),
);
const SubscriptionPage = deferredPage(() =>
  import('../pages/Subscription').then((m) => m.SubscriptionPage),
);
const StatisticsPage = deferredPage(() =>
  import('../pages/Statistics').then((m) => m.StatisticsPage),
);
const Settings = deferredPage(() =>
  import('../pages/Settings').then((m) => m.Settings),
);
const About = deferredPage(() =>
  import('../pages/About').then((m) => m.About),
);

export const ROUTES: Route[] = [
  {
    id: 'timeline',
    name: '时间流',
    icon: <ClockCircleOutlined />,
    element: <TimelinePage />,
  },
  {
    id: 'home',
    name: 'X主页',
    icon: siteIcon(xIcon),
    element: <Homepage />,
    preload: Homepage.preload,
  },
  {
    id: 'archiver',
    name: 'Pawchive',
    icon: siteIcon(pawchiveIcon),
    element: <Archiver />,
    preload: Archiver.preload,
  },
  {
    id: 'library',
    name: '本地库',
    icon: <FolderOutlined />,
    element: <LibraryPage />,
  },
  {
    id: 'launcher',
    name: '启动器',
    icon: <AppstoreOutlined />,
    element: <LauncherPage />,
  },
  {
    id: 'figmemo',
    name: 'fig-memo',
    icon: siteIcon(figmemoIcon),
    element: <FigmemoPage />,
    preload: FigmemoPage.preload,
  },
  {
    id: 'moeyo',
    name: 'moeyo',
    icon: siteIcon(moeyoIcon),
    element: <MoeyoPage />,
    preload: MoeyoPage.preload,
  },
  {
    id: 'intel',
    name: 'hpoi',
    // TODO: 换成 hpoi 单色 SVG（现暂用 antd 图标占位）
    icon: <GiftOutlined />,
    element: <IntelPage />,
    preload: IntelPage.preload,
  },
  {
    id: 'pixiv',
    name: 'pixiv',
    icon: siteIcon(pixivIcon),
    element: <PixivPage />,
    preload: PixivPage.preload,
  },
  {
    id: 'subscription',
    name: '订阅',
    icon: <BellOutlined />,
    element: <SubscriptionPage />,
  },
  {
    id: 'statistics',
    name: '统计',
    icon: <BarChartOutlined />,
    element: <StatisticsPage />,
  },
  {
    id: 'download-management',
    name: '下载管理',
    icon: <DownloadOutlined />,
    element: <DownloadManagement />,
  },
  {
    id: 'settings',
    name: '设置',
    icon: <SettingFilled />,
    element: <Settings />,
  },
  {
    id: 'about',
    name: '关于',
    icon: <InfoCircleFilled />,
    element: <About />,
  },
];

/**
 * 侧栏可隐藏的页面：其余页面（时间流/订阅/下载管理/设置/关于）强制常显，
 * 避免用户把关键入口藏掉后「回不去」。
 */
export const SIDEBAR_HIDEABLE_IDS: string[] = [
  'home',
  'archiver',
  'library',
  'launcher',
  'statistics',
  'figmemo',
  'moeyo',
  'pixiv',
  'intel',
];

/**
 * 按用户自定义顺序重排路由。
 * 新增路由（不在持久化的 order 里）**不会**被丢到最后，而是按默认顺序插到
 * 「默认顺序里它前一个已知路由」之后——避免 hpoi 这种后加的路由跑到「关于」下面。
 */
export function applySidebarOrder(order: string[] = []): Route[] {
  if (order.length === 0) return ROUTES;
  const defaultIds = ROUTES.map((r) => r.id);
  // 用户顺序里有效且去重的部分
  const full = order.filter(
    (id, i) => defaultIds.includes(id) && order.indexOf(id) === i,
  );
  for (const id of defaultIds) {
    if (full.includes(id)) continue;
    const defIdx = defaultIds.indexOf(id);
    let anchor = -1;
    for (let i = defIdx - 1; i >= 0; i--) {
      const pos = full.indexOf(defaultIds[i]);
      if (pos >= 0) {
        anchor = pos;
        break;
      }
    }
    full.splice(anchor + 1, 0, id);
  }
  const idx = (id: string) => full.indexOf(id);
  return [...ROUTES].sort((a, b) => idx(a.id) - idx(b.id));
}
