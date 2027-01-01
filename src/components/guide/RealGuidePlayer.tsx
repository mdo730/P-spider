import { Button } from 'antd';
import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ROUTES } from '../../constants/routes';
import { useRealGuideStore } from '../../stores/real-guide';
import { useRouteStore } from '../../stores/route';
import { useSettingsUiStore } from '../../stores/settings-ui';
import { GuideDemo } from './GuideDemo';

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const SPOT_PAD = 6;
const VIEW_PAD = 12;
const GAP = 14;
const MAX_WAIT = 3500;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/** 查找当前可见的真实界面锚点 */
function findAnchor(target?: string): HTMLElement | null {
  if (!target) return null;
  let els: NodeListOf<HTMLElement>;
  try {
    els = document.querySelectorAll<HTMLElement>(
      `[data-guide="${CSS.escape(target)}"]`,
    );
  } catch {
    return null;
  }
  for (const el of Array.from(els)) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    return el;
  }
  return null;
}

/**
 * 真机操作引导播放器：
 * 在真实界面上用聚光灯高亮 data-guide 锚点，自动切页面/设置分组，气泡带头动画与进度。
 * 支持跳过、上一步、下一步、点击目标自动继续、键盘 Esc/←/→，以及 prefers-reduced-motion。
 */
export const RealGuidePlayer: React.FC = () => {
  const tour = useRealGuideStore((s) => s.tour);
  const stepIndex = useRealGuideStore((s) => s.stepIndex);
  const close = useRealGuideStore((s) => s.close);
  const next = useRealGuideStore((s) => s.next);
  const prev = useRealGuideStore((s) => s.prev);

  const tourId = tour?.id ?? null;
  const step = tour?.steps[stepIndex] ?? null;
  const demoKind = step?.demo ?? null;

  const [rect, setRect] = useState<Rect | null>(null);
  const [resolved, setResolved] = useState(false);
  const [bubblePos, setBubblePos] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const demoRef = useRef<HTMLDivElement>(null);
  const isLast = !!tour && stepIndex >= tour.steps.length - 1;

  // 1) 切页面 / 设置分组 / 执行进入步骤动作（比如打开登录弹窗）
  useEffect(() => {
    if (!tour || !step) return;
    if (step.route) {
      const route = ROUTES.find((r) => r.id === step.route);
      if (route && useRouteStore.getState().route?.id !== route.id) {
        if (route.id === 'subscription' || route.id === 'download-management') {
          useRouteStore.getState().openPanel(route.id);
        } else {
          useRouteStore.getState().setRoute(route);
        }
      }
    }
    if (step.settingsTab) {
      useSettingsUiStore.getState().setTab(step.settingsTab);
    }
    step.action?.();
    return () => {
      step.cleanup?.();
    };
  }, [tourId, stepIndex]);

  // 2) 定位目标元素并跟随滚动/弹窗动画测量位置
  useEffect(() => {
    if (!tour || !step) return;
    setRect(null);
    // 示例界面步骤：不依赖真实内容 / 锚点，直接渲染示例并由下方 effect 测量
    if (step.demo) {
      setResolved(true);
      return;
    }
    setResolved(false);
    if (!step.target) {
      setResolved(true);
      return;
    }
    let cancelled = false;
    let targetEl: HTMLElement | null = null;
    let pollId: number | undefined;
    let rafId = 0;
    const startWait = performance.now();

    const measure = () => {
      if (cancelled || !targetEl || !document.contains(targetEl)) return;
      const r = targetEl.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      setRect((prev) => {
        if (
          prev &&
          Math.abs(prev.top - r.top) < 0.5 &&
          Math.abs(prev.left - r.left) < 0.5 &&
          Math.abs(prev.width - r.width) < 0.5 &&
          Math.abs(prev.height - r.height) < 0.5
        ) {
          return prev;
        }
        return { top: r.top, left: r.left, width: r.width, height: r.height };
      });
    };

    const follow = (until: number) => {
      if (cancelled) return;
      measure();
      if (performance.now() < until) {
        rafId = window.requestAnimationFrame(() => follow(until));
      }
    };

    const tryFind = () => {
      if (cancelled) return;
      const el = findAnchor(step.target);
      if (el) {
        targetEl = el;
        setResolved(true);
        try {
          el.scrollIntoView({
            block: 'center',
            inline: 'nearest',
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          });
        } catch {
          // ignore
        }
        measure();
        follow(performance.now() + 700);
        return;
      }
      if (performance.now() - startWait > MAX_WAIT) {
        // 目标没出现（页面还没渲染/被条件隐藏）：退化为居中气泡，至少不卡住引导
        setResolved(true);
        return;
      }
      pollId = window.setTimeout(tryFind, 60);
    };

    tryFind();
    const onReflow = () => measure();
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);

    return () => {
      cancelled = true;
      if (pollId) window.clearTimeout(pollId);
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onReflow);
      window.removeEventListener('scroll', onReflow, true);
    };
  }, [tourId, stepIndex]);

  // 2.5) 示例界面渲染后测量其位置，作为聚光灯 / 气泡定位目标
  useEffect(() => {
    if (!demoKind || !resolved) return;
    let cancelled = false;
    let rafId = 0;
    const measure = () => {
      if (cancelled) return;
      const el = demoRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      setRect((prev) => {
        if (
          prev &&
          Math.abs(prev.top - r.top) < 0.5 &&
          Math.abs(prev.left - r.left) < 0.5 &&
          Math.abs(prev.width - r.width) < 0.5 &&
          Math.abs(prev.height - r.height) < 0.5
        ) {
          return prev;
        }
        return { top: r.top, left: r.left, width: r.width, height: r.height };
      });
    };
    measure();
    rafId = window.requestAnimationFrame(measure);
    window.addEventListener('resize', measure);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', measure);
    };
  }, [demoKind, resolved, stepIndex]);

  // 3) 点击真实目标后自动进入下一步（例如点开关/头像）
  useEffect(() => {
    if (!tour || !step || !step.advanceOnClick || !step.target) return;
    let cancelled = false;
    let el: HTMLElement | null = null;
    let pollId: number | undefined;
    let cleanupClick: (() => void) | undefined;
    const targetKey = step.target;
    const attach = () => {
      if (cancelled) return;
      el = findAnchor(targetKey);
      if (!el) {
        pollId = window.setTimeout(attach, 80);
        return;
      }
      const onClick = () => {
        window.setTimeout(() => {
          const s = useRealGuideStore.getState();
          if (s.tour?.id === tourId && s.stepIndex === stepIndex) s.next();
        }, 140);
      };
      el.addEventListener('click', onClick);
      cleanupClick = () => el?.removeEventListener('click', onClick);
    };
    attach();
    return () => {
      cancelled = true;
      if (pollId) window.clearTimeout(pollId);
      cleanupClick?.();
    };
  }, [tourId, stepIndex]);

  // 4) 键盘控制（输入框聚焦时不抢方向键）
  useEffect(() => {
    if (!tourId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        useRealGuideStore.getState().close();
        return;
      }
      const t = e.target as HTMLElement | null;
      const typing =
        !!t &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'TEXTAREA' ||
          t.tagName === 'SELECT' ||
          t.isContentEditable);
      if (typing) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        useRealGuideStore.getState().next();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        useRealGuideStore.getState().prev();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tourId]);

  // 5) 计算气泡位置（目标旁边；无目标或空间不足时兜底）
  useLayoutEffect(() => {
    if (!step || !resolved) return;
    const bubble = bubbleRef.current;
    const bw = bubble?.offsetWidth ?? 340;
    const bh = bubble?.offsetHeight ?? 220;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = VIEW_PAD;
    const applyBubblePos = (left: number, top: number) => {
      setBubblePos((prev) =>
        prev && prev.left === left && prev.top === top ? prev : { left, top },
      );
    };
    if (!rect) {
      applyBubblePos(
        Math.max(pad, Math.round((vw - bw) / 2)),
        Math.max(pad, Math.round((vh - bh) / 2)),
      );
      return;
    }
    const spaceTop = rect.top - GAP - pad;
    const spaceBottom = vh - (rect.top + rect.height) - GAP - pad;
    const spaceLeft = rect.left - GAP - pad;
    const spaceRight = vw - (rect.left + rect.width) - GAP - pad;
    let placement = step.placement ?? 'bottom';
    if (placement === 'bottom' && spaceBottom < bh && spaceTop >= bh) {
      placement = 'top';
    } else if (placement === 'top' && spaceTop < bh && spaceBottom >= bh) {
      placement = 'bottom';
    } else if (placement === 'right' && spaceRight < bw && spaceLeft >= bw) {
      placement = 'left';
    } else if (placement === 'left' && spaceLeft < bw && spaceRight >= bw) {
      placement = 'right';
    }
    let left = rect.left + rect.width / 2 - bw / 2;
    let top = rect.top + rect.height + GAP;
    if (placement === 'top') {
      top = rect.top - GAP - bh;
    } else if (placement === 'left') {
      left = rect.left - GAP - bw;
      top = rect.top + rect.height / 2 - bh / 2;
    } else if (placement === 'right') {
      left = rect.left + rect.width + GAP;
      top = rect.top + rect.height / 2 - bh / 2;
    }
    left = Math.min(Math.max(pad, left), Math.max(pad, vw - bw - pad));
    top = Math.min(Math.max(pad, top), Math.max(pad, vh - bh - pad));
    applyBubblePos(Math.round(left), Math.round(top));
  }, [rect, step, resolved]);

  if (!tour || !step || !resolved) return null;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const padRect = rect
    ? {
        top: Math.max(0, rect.top - SPOT_PAD),
        left: Math.max(0, rect.left - SPOT_PAD),
        right: Math.min(vw, rect.left + rect.width + SPOT_PAD),
        bottom: Math.min(vh, rect.top + rect.height + SPOT_PAD),
      }
    : null;

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[1900]"
      role="dialog"
      aria-modal="true"
      aria-label="操作引导"
    >
      {step.demo ? (
        <div
          ref={demoRef}
          data-guide-demo={step.demo}
          className="pointer-events-none fixed left-1/2 top-[64px] z-[1899] -translate-x-1/2"
        >
          <GuideDemo kind={step.demo} />
        </div>
      ) : null}
      {padRect ? (
        <>
          {/* 聚光灯：挖空目标区域，其余变暗 */}
          <div
            className="pointer-events-none fixed z-[1900] rounded-lg"
            style={{
              top: padRect.top,
              left: padRect.left,
              width: Math.max(0, padRect.right - padRect.left),
              height: Math.max(0, padRect.bottom - padRect.top),
              boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.45)',
            }}
          />
          {/* 高亮描边（呼吸脉冲） */}
          <div
            className="real-guide-ring pointer-events-none fixed z-[1901] rounded-lg"
            style={{
              top: padRect.top,
              left: padRect.left,
              width: Math.max(0, padRect.right - padRect.left),
              height: Math.max(0, padRect.bottom - padRect.top),
            }}
          />
          {/* 目标区域以外的点击拦截（目标本身保持可操作） */}
          <div
            className="pointer-events-auto fixed z-[1900] cursor-default"
            style={{
              left: 0,
              top: 0,
              right: 0,
              height: padRect.top,
            }}
          />
          <div
            className="pointer-events-auto fixed z-[1900] cursor-default"
            style={{
              left: 0,
              top: padRect.bottom,
              right: 0,
              bottom: 0,
            }}
          />
          <div
            className="pointer-events-auto fixed z-[1900] cursor-default"
            style={{
              left: 0,
              top: padRect.top,
              width: padRect.left,
              height: Math.max(0, padRect.bottom - padRect.top),
            }}
          />
          <div
            className="pointer-events-auto fixed z-[1900] cursor-default"
            style={{
              left: padRect.right,
              top: padRect.top,
              right: 0,
              height: Math.max(0, padRect.bottom - padRect.top),
            }}
          />
        </>
      ) : (
        <div className="pointer-events-auto fixed inset-0 z-[1900] bg-black/45" />
      )}

      {/* 说明气泡 */}
      <div
        ref={bubbleRef}
        key={`${tour.id}:${step.id}`}
        className="real-guide-bubble pointer-events-auto fixed z-[1902] w-[340px] max-w-[calc(100vw-24px)] rounded-xl border border-app-border-2 bg-app-surface p-4 shadow-2xl"
        style={{
          left: bubblePos?.left ?? -9999,
          top: bubblePos?.top ?? -9999,
          visibility: bubblePos ? 'visible' : 'hidden',
        }}
      >
        <div className="mb-1 flex items-center justify-between gap-2 text-xs text-app-text-5">
          <span className="truncate">{tour.title}</span>
          <span className="shrink-0">
            {stepIndex + 1}/{tour.steps.length}
          </span>
        </div>
        <div className="text-base font-bold text-app-text-1">
          {step.title}
        </div>
        <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-app-text-3">
          {step.description}
        </p>
        <div className="mt-3 flex items-center gap-1">
          {tour.steps.map((s, i) => (
            <span
              key={s.id}
              className={`h-1 flex-1 rounded-full transition-colors ${
                i <= stepIndex ? 'bg-ant-color-primary' : 'bg-app-surface-3'
              }`}
            />
          ))}
        </div>
        {step.advanceOnClick ? (
          <div className="mt-2 text-xs text-app-text-5">
            也可以直接点击高亮区域继续
          </div>
        ) : null}
        <div className="mt-4 flex items-center justify-between gap-2">
          <Button size="small" onClick={close}>
            跳过
          </Button>
          <div className="flex gap-2">
            <Button size="small" disabled={stepIndex === 0} onClick={prev}>
              上一步
            </Button>
            <Button size="small" type="primary" onClick={next}>
              {isLast ? '完成' : '下一步'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};
