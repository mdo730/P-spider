import { useEffect, useState } from 'react';
import { useSettingsStore } from '../stores/settings';

export type ThemePreference = 'light' | 'dark' | 'system';
export type EffectiveTheme = 'light' | 'dark';

export const THEME_OPTIONS: { label: string; value: ThemePreference }[] = [
  { label: '浅色', value: 'light' },
  { label: '深色', value: 'dark' },
  { label: '跟随主题', value: 'system' },
];

const DARK_QUERY = '(prefers-color-scheme: dark)';

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === 'dark' || value === 'system' || value === 'light'
    ? value
    : 'light';
}

function systemPrefersDark(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(DARK_QUERY).matches
  );
}

/** 把生效主题写到根元素（CSS 变量 / color-scheme / Tailwind dark class） */
export function applyDocumentTheme(theme: EffectiveTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.classList.toggle('dark', theme === 'dark');
  root.style.colorScheme = theme;
}

/** 当前生效的主题（light/dark）：结合设置项与系统深色模式实时计算 */
export function useEffectiveTheme(): EffectiveTheme {
  const pref = normalizeThemePreference(useSettingsStore((s) => s.app?.theme));
  const [systemDark, setSystemDark] = useState<boolean>(systemPrefersDark);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia(DARK_QUERY);
    const onChange = (event: MediaQueryListEvent) =>
      setSystemDark(event.matches);
    setSystemDark(mq.matches);
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else mq.addListener(onChange);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener('change', onChange);
      else mq.removeListener(onChange);
    };
  }, []);

  const effective: EffectiveTheme =
    pref === 'system' ? (systemDark ? 'dark' : 'light') : pref;

  useEffect(() => {
    applyDocumentTheme(effective);
  }, [effective]);

  return effective;
}
