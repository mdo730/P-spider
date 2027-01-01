export const EXPLORATION_PAGES = ['home', 'archiver', 'pixiv'];
export const NEWS_PAGES = ['figmemo', 'moeyo', 'intel'];
export const MORE_PAGES = ['settings', 'launcher', 'statistics', 'about'];

export function getSiteGroup(pageId: string | undefined) {
  if (!pageId) return undefined;
  if (EXPLORATION_PAGES.includes(pageId)) return EXPLORATION_PAGES;
  if (NEWS_PAGES.includes(pageId)) return NEWS_PAGES;
  return undefined;
}

export const navigationSiteName: Record<string, string> = {
  home: 'X',
  intel: 'HPOI',
};
