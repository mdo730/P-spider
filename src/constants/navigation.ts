export const EXPLORATION_PAGES = ['home', 'archiver', 'pixiv'];
export const NEWS_PAGES = ['figmemo', 'moeyo', 'intel'];
export const MORE_PAGES = ['launcher', 'statistics'];
export const FOOTER_PAGES = ['settings', 'about'];

export function getSiteGroup(pageId: string | undefined) {
  if (!pageId) return undefined;
  if (EXPLORATION_PAGES.includes(pageId)) return EXPLORATION_PAGES;
  if (NEWS_PAGES.includes(pageId)) return NEWS_PAGES;
  return undefined;
}

export const navigationSiteName: Record<string, string> = {
  timeline: '动态',
  subscription: '订阅管理',
  home: 'X',
  intel: 'HPOI',
};
