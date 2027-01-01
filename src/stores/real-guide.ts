import { create } from 'zustand';
import {
  getRealGuideTour,
  RealGuideTour,
  resolveRealGuideSteps,
} from '../content/real-tours';

interface RealGuideStore {
  /** 当前正在播放的引导快照（steps 已按 when() 过滤；null=关闭） */
  tour: RealGuideTour | null;
  stepIndex: number;
  start: (tourId: string, visibleRoutes: ReadonlySet<string>) => void;
  close: () => void;
  next: () => void;
  prev: () => void;
  goTo: (index: number) => void;
}

export const useRealGuideStore = create<RealGuideStore>((set, get) => ({
  tour: null,
  stepIndex: 0,
  start: (tourId, visibleRoutes) => {
    const base = getRealGuideTour(tourId);
    if (!base) return;
    const steps = resolveRealGuideSteps(base, visibleRoutes);
    if (steps.length === 0) return;
    set({ tour: { ...base, steps }, stepIndex: 0 });
  },
  close: () => set({ tour: null, stepIndex: 0 }),
  next: () => {
    const { tour, stepIndex } = get();
    if (!tour) return;
    if (stepIndex >= tour.steps.length - 1) {
      set({ tour: null, stepIndex: 0 });
    } else {
      set({ stepIndex: stepIndex + 1 });
    }
  },
  prev: () => {
    const { tour, stepIndex } = get();
    if (!tour) return;
    if (stepIndex > 0) set({ stepIndex: stepIndex - 1 });
  },
  goTo: (index) => {
    const { tour } = get();
    if (!tour) return;
    const nextIndex = Math.min(
      Math.max(0, index),
      Math.max(0, tour.steps.length - 1),
    );
    set({ stepIndex: nextIndex });
  },
}));
