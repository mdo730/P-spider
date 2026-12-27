import React from 'react';
import {
  CheckOutlined,
  DownloadOutlined,
  EyeOutlined,
} from '@ant-design/icons';

/** 示例图片：内联 SVG data URL，不联网 */
function sampleImg(label: string, from: string, to: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="${from}"/><stop offset="100%" stop-color="${to}"/>` +
    `</linearGradient></defs>` +
    `<rect width="480" height="360" fill="url(#g)"/>` +
    `<circle cx="240" cy="150" r="34" fill="rgba(255,255,255,0.28)"/>` +
    `<path d="M196 220h88" stroke="rgba(255,255,255,0.5)" stroke-width="6" stroke-linecap="round"/>` +
    `<text x="240" y="278" text-anchor="middle" font-family="sans-serif" font-size="24" fill="rgba(255,255,255,0.92)">${label}</text>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const DemoBadge: React.FC = () => (
  <span className="rounded-full bg-app-surface-2 px-2 py-0.5 text-[10px] text-app-text-5">
    示例
  </span>
);

const Chip: React.FC<{ children: React.ReactNode; active?: boolean }> = ({
  children,
  active,
}) => (
  <span
    className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs ${
      active
        ? 'border-ant-color-primary bg-ant-color-primary-bg text-ant-color-primary'
        : 'border-app-border-2 bg-app-surface text-app-text-3'
    }`}
  >
    {active && <CheckOutlined className="text-[10px]" />}
    {children}
  </span>
);

const SelectChip: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <span className="inline-flex items-center gap-2 rounded border border-app-border-2 bg-app-surface px-2 py-0.5 text-xs text-app-text-3">
    {children}
    <span className="text-[9px] text-app-text-5">▾</span>
  </span>
);

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <div className="flex flex-wrap items-center gap-2">
    <span className="text-xs text-app-text-4">{label}</span>
    <div className="flex flex-wrap items-center gap-1.5">{children}</div>
  </div>
);

const MediaTile: React.FC<{
  label: string;
  from: string;
  to: string;
  topLeft?: string;
  topRight?: string;
  bottomLeft?: string;
  bottomRight?: string;
  actions: string[];
  r18?: boolean;
}> = ({
  label,
  from,
  to,
  topLeft,
  topRight,
  bottomLeft,
  bottomRight,
  actions,
  r18,
}) => (
  <li className="relative h-[12rem] overflow-hidden rounded-md bg-app-surface group">
    <img
      src={sampleImg(label, from, to)}
      alt={label}
      className="h-full w-full object-cover transition-transform group-hover:scale-105"
    />
    {topLeft && (
      <span className="absolute left-2 top-2 rounded-sm bg-black/60 px-1.5 py-0.5 text-xs text-white">
        {topLeft}
      </span>
    )}
    {topRight && (
      <span className="absolute right-2 top-2 rounded-sm bg-black/60 px-1.5 py-0.5 text-xs text-white">
        {topRight}
      </span>
    )}
    {r18 && (
      <span className="absolute left-2 top-2 rounded-sm bg-rose-500 px-1.5 py-0.5 text-xs text-white">
        R18
      </span>
    )}
    {bottomLeft && (
      <span className="absolute bottom-2 left-2 rounded-sm bg-black/60 px-1.5 py-0.5 text-xs text-yellow-300">
        {bottomLeft}
      </span>
    )}
    {bottomRight && (
      <span className="absolute bottom-2 right-2 rounded-sm bg-black/60 px-1.5 py-0.5 text-xs text-white">
        {bottomRight}
      </span>
    )}
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 px-3 opacity-0 transition-opacity group-hover:opacity-100 has-[:focus]:opacity-100">
      {actions.map((a) => (
        <span
          key={a}
          className="rounded border border-white/40 px-2 py-1 text-xs text-white"
        >
          {a}
        </span>
      ))}
    </div>
  </li>
);

export type BrowseSamplePlatform = 'x' | 'pawchive' | 'pixiv';

/**
 * 浏览页（X主页 / Pawchive / pixiv）示例内容：
 * 未登录或尚未加载用户时，让新用户也能看到完整界面结构（用户卡 / 下载配置 / 媒体网格）。
 */
export const SampleBrowsePreview: React.FC<{
  platform: BrowseSamplePlatform;
}> = ({ platform }) => {
  const isX = platform === 'x';
  const isPaw = platform === 'pawchive';
  const isPixiv = platform === 'pixiv';

  const userName = isX ? '示例作者' : isPaw ? '示例创作者' : '示例画师';
  const userMeta = isX
    ? '（共 12 个媒体）'
    : isPaw
      ? ''
      : '';
  const userHandle = isX
    ? '@sample_creator'
    : isPaw
      ? 'fanbox / 3316400'
      : '@sample_pixiv · pixiv ID 123456';
  const avatarTone = isX
    ? 'from-orange-400 to-pink-500'
    : isPaw
      ? 'from-sky-400 to-indigo-500'
      : 'from-violet-400 to-fuchsia-500';
  const configTitle = isPaw ? '批量下载与订阅' : '下载配置';

  return (
    <div className="space-y-3">
      <section
        data-guide="browse-user-info"
        aria-label="示例用户信息"
        className="rounded-md border border-app-border-3 bg-app-surface"
      >
        <div className="flex items-center p-4">
          <div
            className={`flex h-[50px] w-[50px] shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-lg font-semibold text-white ${avatarTone}`}
          >
            示
          </div>
          <div className="ml-3 min-w-0">
            <p className="text-sm text-app-text-1">
              {userName}
              <span className="text-app-text-5">{userMeta}</span>
              <span className="ml-2 align-middle">
                <DemoBadge />
              </span>
            </p>
            <p className="mt-1 text-xs text-app-text-5">{userHandle}</p>
          </div>
        </div>
      </section>

      <section
        data-guide="browse-download-config"
        aria-label="示例下载配置"
        className="rounded-md border border-app-border-2 bg-app-surface p-4"
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-bold text-app-text-1">{configTitle}</h2>
          <DemoBadge />
        </div>

        {isX && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <Field label="日期范围">
                <SelectChip>至今</SelectChip>
              </Field>
              <Field label="媒体类型">
                <Chip active>视频</Chip>
                <Chip active>照片</Chip>
                <Chip active>GIF</Chip>
              </Field>
              <Field label="转推">
                <Chip>转推（只进时间流，不下载）</Chip>
              </Field>
              <Field label="下载源">
                <Chip>帖子（更早但慢）</Chip>
                <Chip active>媒体（更快）</Chip>
              </Field>
            </div>
            <div
              data-guide="browse-subscribe-row"
              className="flex flex-wrap items-center gap-2 border-t border-app-border-1 pt-3"
            >
              <span className="inline-flex items-center gap-1 rounded bg-ant-color-primary px-3 py-1 text-xs text-white">
                <DownloadOutlined /> 开始下载
              </span>
              <SelectChip>12 小时</SelectChip>
              <span className="rounded border border-app-border-2 bg-app-surface px-3 py-1 text-xs text-app-text-2">
                订阅
              </span>
              <span className="rounded border border-app-border-2 bg-app-surface px-3 py-1 text-xs text-app-text-2">
                <EyeOutlined /> 观察
              </span>
              <span className="text-[11px] text-app-text-5">
                订阅 = 自动下载新内容；观察 = 只进时间流
              </span>
            </div>
          </div>
        )}

        {isPaw && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <Field label="日期范围">
                <SelectChip>最近 30 天</SelectChip>
              </Field>
              <Field label="媒体类型">
                <Chip active>照片</Chip>
                <Chip active>视频</Chip>
                <Chip active>GIF</Chip>
              </Field>
            </div>
            <div
              data-guide="browse-subscribe-row"
              className="flex flex-wrap items-center gap-2 border-t border-app-border-1 pt-3"
            >
              <span className="inline-flex items-center gap-1 rounded bg-ant-color-primary px-3 py-1 text-xs text-white">
                <DownloadOutlined /> 开始下载全部
              </span>
              <SelectChip>12 小时</SelectChip>
              <SelectChip>不含转贴</SelectChip>
              <span className="rounded border border-app-border-2 bg-app-surface px-3 py-1 text-xs text-app-text-2">
                订阅
              </span>
              <span className="rounded border border-app-border-2 bg-app-surface px-3 py-1 text-xs text-app-text-2">
                <EyeOutlined /> 观察
              </span>
              <span className="text-[11px] text-app-text-5">
                下载到 保存目录 / 创作者名 / 帖子标题
              </span>
            </div>
          </div>
        )}

        {isPixiv && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <Field label="作品类型">
                <Chip active>插画</Chip>
                <Chip active>漫画</Chip>
                <Chip>动图</Chip>
              </Field>
              <Field label="时间范围">
                <SelectChip>最近 1 年</SelectChip>
              </Field>
              <span className="inline-flex items-center gap-1 rounded bg-ant-color-primary px-3 py-1 text-xs text-white">
                <DownloadOutlined /> 开始下载全部（按筛选）
              </span>
            </div>
            <div
              data-guide="browse-subscribe-row"
              className="flex flex-wrap items-center gap-2 border-t border-app-border-1 pt-3"
            >
              <span className="text-xs text-app-text-4">订阅追新</span>
              <SelectChip>12 小时</SelectChip>
              <span className="rounded border border-app-border-2 bg-app-surface px-3 py-1 text-xs text-app-text-2">
                订阅该画师
              </span>
              <span className="rounded border border-app-border-2 bg-app-surface px-3 py-1 text-xs text-app-text-2">
                <EyeOutlined /> 观察
              </span>
              <span className="text-[11px] text-app-text-5">
                按作品类型追新并自动下载；R18 需账号开启「R-18 表示」；动图默认 mp4
              </span>
            </div>
          </div>
        )}
      </section>

      <section data-guide="browse-media-grid" aria-label="示例媒体网格">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-sm text-app-text-4">
            示例媒体网格（悬停卡片可操作）
          </span>
          <DemoBadge />
        </div>
        {isX && (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
            <MediaTile
              label="示例视频"
              from="#0ea5e9"
              to="#1e3a8a"
              bottomRight="01:23"
              actions={['打开推文', '下载视频']}
            />
            <MediaTile
              label="示例 GIF"
              from="#f472b6"
              to="#be185d"
              bottomRight="GIF"
              actions={['打开推文', '下载 GIF（视频）']}
            />
            <MediaTile
              label="示例图片 1"
              from="#34d399"
              to="#065f46"
              actions={['打开推文', '下载图片']}
            />
            <MediaTile
              label="示例图片 2"
              from="#fbbf24"
              to="#b45309"
              actions={['打开推文', '下载图片']}
            />
          </ul>
        )}
        {isPaw && (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
            <MediaTile
              label="示例帖子 1"
              from="#60a5fa"
              to="#3730a3"
              topLeft="3 附件"
              actions={['打开帖子', '下载 (3)']}
            />
            <MediaTile
              label="示例帖子 2"
              from="#f472b6"
              to="#9d174d"
              topLeft="2 附件"
              bottomLeft="部分仅预览"
              actions={['打开帖子', '下载缩略图 (2)']}
            />
            <MediaTile
              label="示例帖子 3"
              from="#34d399"
              to="#065f46"
              topRight="MEGA"
              actions={['打开帖子', '下载 MEGA (1)']}
            />
            <MediaTile
              label="示例视频帖"
              from="#a78bfa"
              to="#4c1d95"
              topLeft="1 附件"
              bottomRight="视频"
              actions={['打开帖子', '下载 (1)']}
            />
          </ul>
        )}
        {isPixiv && (
          <ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-2">
            <MediaTile
              label="示例插画"
              from="#818cf8"
              to="#312e81"
              topRight="插画"
              actions={['打开原作品', '下载（全部页）']}
            />
            <MediaTile
              label="示例漫画"
              from="#fb7185"
              to="#881337"
              topRight="漫画 · 2图"
              actions={['打开原作品', '下载（全部页）']}
            />
            <MediaTile
              label="示例动图"
              from="#2dd4bf"
              to="#134e4a"
              topRight="动图"
              actions={['打开原作品', '下载（全部页）']}
            />
            <MediaTile
              label="示例 R18 插画"
              from="#c084fc"
              to="#581c87"
              topRight="插画"
              r18
              actions={['打开原作品', '下载（全部页）']}
            />
          </ul>
        )}
      </section>
    </div>
  );
};
