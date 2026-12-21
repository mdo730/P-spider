import { ThemeConfig } from 'antd';

/** 主色（按钮 / 链接 / 开关等） */
export const PRIMARY_COLOR = '#239FF0';
/** 超级旁观者模式主色 */
export const PRIMARY_COLOR_SPECTATOR = '#E7587B';
/** 超级旁观者模式主色（深色主题：柔和玫瑰色） */
export const PRIMARY_COLOR_SPECTATOR_DARK = '#D4809A';

/** 侧栏背景渐变（上 → 下；中间用网点过渡） */
export const SIDEBAR_GRADIENT = { top: '#239FF0', bottom: '#72DCF0' };
/** 侧栏背景渐变（超级旁观者模式：顶部换粉） */
export const SIDEBAR_GRADIENT_SPECTATOR = {
  top: '#E7587B',
  bottom: '#72DCF0',
};
/** 侧栏背景渐变（深色主题：低饱和深蓝灰，避免亮蓝刺眼） */
export const SIDEBAR_GRADIENT_DARK = { top: '#26445c', bottom: '#1a2e40' };
/** 侧栏背景渐变（深色 + 超级旁观者：柔和暗玫瑰） */
export const SIDEBAR_GRADIENT_SPECTATOR_DARK = {
  top: '#5b3044',
  bottom: '#3b2130',
};

export const ANTD_THEME: ThemeConfig = {
  token: {
    colorPrimary: PRIMARY_COLOR,
  },
  cssVar: true,
  hashed: false,
};

/**
 * 深色主题：与 base.css 中 GitHub Primer「Dark Dimmed」语义色配套的 antd token 覆盖，
 * 避免 antd 默认深色（纯黑底 + 高对比白字）在长时间浏览时刺眼。
 */
export const DARK_THEME_TOKENS = {
  // 柔和的强调蓝（GitHub Dark Dimmed accent-fg #539bf5），用于链接按钮 / text-ant-color-primary 等可点击蓝字
  colorPrimary: '#539bf5',
  colorLink: '#539bf5',
  colorLinkHover: '#6cb6ff',
  colorLinkActive: '#316dca',
  colorBgLayout: '#1c2128',
  colorBgContainer: '#22272e',
  colorBgElevated: '#2d333b',
  colorBgSpotlight: '#2d333b',
  colorBorder: '#444c56',
  colorBorderSecondary: '#373e47',
  colorText: '#adbac7',
  colorTextSecondary: '#909dab',
  colorTextTertiary: '#768390',
  colorTextQuaternary: '#636e7b',
  colorFill: 'rgba(144, 157, 171, 0.12)',
  colorFillSecondary: 'rgba(144, 157, 171, 0.08)',
  colorFillTertiary: 'rgba(144, 157, 171, 0.06)',
  colorFillQuaternary: 'rgba(144, 157, 171, 0.04)',
  colorFillContent: 'rgba(144, 157, 171, 0.1)',
  colorFillAlter: 'rgba(144, 157, 171, 0.04)',
};
