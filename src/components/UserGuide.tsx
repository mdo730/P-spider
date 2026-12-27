import { PlayCircleOutlined, QuestionOutlined } from '@ant-design/icons';
import { Button, Collapse, Drawer } from 'antd';
import { useMount } from 'ahooks';
import React, { useState } from 'react';
import { USER_GUIDE } from '../content/user-guide';
import { REAL_GUIDE_TOURS } from '../content/real-tours';
import { RealGuidePlayer } from './guide/RealGuidePlayer';
import { useRealGuideStore } from '../stores/real-guide';
import { useSettingsStore } from '../stores/settings';

/**
 * 使用指南：右上角圆形「?」按钮 → 右侧抽屉。
 * - 首次启动自动播放真机「启动引导」（新用户默认 onboardingDone=false；老用户迁移时标记已完成不强制弹）
 * - 抽屉顶部可重新观看启动引导；各章节可播放对应的真机操作引导
 */
export const UserGuide: React.FC = () => {
  const [open, setOpen] = useState(false);

  useMount(() => {
    let cancelled = false;
    let timer: number | undefined;
    const checkAndStart = () => {
      if (cancelled) return;
      // 等设置文件异步水合完成，避免老用户被误判为「未看过启动引导」
      if (!useSettingsStore.persist.hasHydrated()) {
        timer = window.setTimeout(checkAndStart, 120);
        return;
      }
      const guide = useSettingsStore.getState().guide || {};
      if (guide.onboardingDone !== true) {
        useRealGuideStore.getState().start('onboarding');
        useSettingsStore.getState().updateOne('guide', 'onboardingDone', true);
      }
    };
    checkAndStart();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  });

  const startRealTour = (tourId: string) => {
    setOpen(false);
    useRealGuideStore.getState().close();
    useRealGuideStore.getState().start(tourId);
  };

  return (
    <>
      <button
        type="button"
        title="使用指南"
        aria-label="使用指南"
        onClick={() => setOpen(true)}
        className="fixed top-4 right-4 z-[900] flex h-9 w-9 items-center justify-center rounded-full border-[1px] border-app-border-2 bg-app-surface text-app-text-4 shadow-sm transition-colors hover:border-ant-color-primary hover:text-ant-color-primary"
      >
        <QuestionOutlined />
      </button>

      <Drawer
        title="使用指南"
        placement="right"
        width={430}
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <div className="text-xs text-app-text-5">
            各章节可播放对应的真机操作引导
          </div>
        }
      >
        <div className="mb-5 rounded-md border border-app-border-2 bg-app-surface-2 p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-app-text-1">
                启动引导
              </div>
              <p className="mt-1 text-xs leading-relaxed text-app-text-4">
                基础设置引导：保存目录、网络代理、登录 X，以及按需开启扩展功能（fig-memo / moeyo / HPOI / 启动器）。
              </p>
            </div>
            <Button
              size="small"
              type="primary"
              icon={<PlayCircleOutlined />}
              onClick={() => startRealTour('onboarding')}
            >
              重新观看
            </Button>
          </div>
        </div>

        <Collapse
          defaultActiveKey={[USER_GUIDE[0].id]}
          items={USER_GUIDE.map((s) => {
            const realTours = REAL_GUIDE_TOURS.filter(
              (t) => t.sectionId === s.id,
            );
            return {
              key: s.id,
              label: s.title,
              children: (
                <div>
                  {realTours.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-2">
                      {realTours.map((tour) => (
                        <Button
                          key={tour.id}
                          size="small"
                          type="primary"
                          icon={<PlayCircleOutlined />}
                          onClick={() => startRealTour(tour.id)}
                        >
                          {tour.title}
                        </Button>
                      ))}
                    </div>
                  )}
                  <ul className="list-disc space-y-1 pl-5 text-sm leading-relaxed text-app-text-3">
                    {s.items.map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                </div>
              ),
            };
          })}
        />
      </Drawer>

      <RealGuidePlayer />
    </>
  );
};
