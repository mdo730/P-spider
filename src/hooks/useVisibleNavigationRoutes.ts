import { FOOTER_PAGES } from '../constants/navigation';
import { useMemo } from 'react';
import { applySidebarOrder } from '../constants/routes';
import { useFigmemoStore } from '../stores/figmemo';
import { useHpoiIntelStore } from '../stores/hpoi-intel';
import { useLauncherStore } from '../stores/launcher';
import { useMoeyoStore } from '../stores/moeyo';
import { useSettingsStore } from '../stores/settings';

export function useVisibleNavigationRoutes() {
  const figmemo = useFigmemoStore((state) => state.featureEnabled);
  const moeyo = useMoeyoStore((state) => state.featureEnabled);
  const intel = useHpoiIntelStore((state) => state.featureEnabled);
  const launcher = useLauncherStore((state) => state.featureEnabled);
  const sidebar = useSettingsStore((state) => state.sidebar);

  return useMemo(() => {
    const enabled: Record<string, boolean> = { figmemo, moeyo, intel, launcher };
    return applySidebarOrder(sidebar?.order).filter(
      (route) => FOOTER_PAGES.includes(route.id) || (!sidebar?.hidden?.includes(route.id) && enabled[route.id] !== false),
    );
  }, [figmemo, moeyo, intel, launcher, sidebar?.hidden, sidebar?.order]);
}
