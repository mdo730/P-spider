import {
  PlayCircleOutlined,
  QuestionOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import { Button, Collapse, Drawer, Input } from 'antd';
import React, { useState } from 'react';
import { USER_GUIDE } from '../content/user-guide';
import { REAL_GUIDE_TOURS } from '../content/real-tours';
import { RealGuidePlayer } from './guide/RealGuidePlayer';
import { useRealGuideStore } from '../stores/real-guide';
import { useSettingsStore } from '../stores/settings';
import type { Route } from '../interfaces/Route';

/**
 * 使用指南：右上角圆形「?」按钮 → 右侧抽屉。
 * 用户可以从抽屉主动播放启动引导和各章节的操作引导。
 */
export const UserGuide: React.FC<{ routes: Route[]; pageId?: string }> = ({
  routes,
  pageId,
}) => {
  const [open, setOpen] = useState(false);
  const [firstChapter, setFirstChapter] = useState(USER_GUIDE[0]);
  const [query, setQuery] = useState('');
  const keyword = query.trim().toLowerCase();
  const chapters = keyword
    ? USER_GUIDE.flatMap((section) => {
        if (section.title.toLowerCase().includes(keyword)) return [section];
        const items = section.items.filter((item) =>
          item.toLowerCase().includes(keyword),
        );
        return items.length ? [{ ...section, items }] : [];
      })
    : [
        firstChapter,
        ...USER_GUIDE.filter((section) => section !== firstChapter),
      ];

  const startRealTour = (tourId: string) => {
    setOpen(false);
    useRealGuideStore.getState().close();
    useRealGuideStore
      .getState()
      .start(tourId, new Set(routes.map((route) => route.id)));
    const settings = useSettingsStore.getState();
    if (tourId === 'onboarding' && !settings.guide?.onboardingDone) {
      void settings.updateOne('guide', 'onboardingDone', true);
    }
  };

  return (
    <>
      <button
        type="button"
        title="使用指南"
        aria-label="使用指南"
        onClick={() => {
          setFirstChapter(
            USER_GUIDE.find(
              (section) => pageId && section.pages?.includes(pageId),
            ) ?? USER_GUIDE[0],
          );
          setQuery('');
          setOpen(true);
        }}
        className="pspider-guide-button fixed top-4 right-4 z-[900] flex h-9 w-9 items-center justify-center rounded-full border-[1px] border-app-border-2 bg-app-surface text-app-text-4 shadow-sm transition-colors hover:border-ant-color-primary hover:text-ant-color-primary"
      >
        <QuestionOutlined />
      </button>

      <Drawer
        title="使用指南"
        placement="right"
        width={430}
        zIndex={1100}
        destroyOnClose
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <div className="text-xs text-app-text-5">
            引导中可用 ← → 翻步，按 Esc 退出。更改设置会实际生效。
          </div>
        }
      >
        <Input
          aria-label="搜索使用指南"
          className="mb-4"
          allowClear
          value={query}
          prefix={<SearchOutlined />}
          placeholder="搜索用法，如检查时间、重试、撤销"
          onChange={(event) => setQuery(event.target.value)}
        />
        {!keyword && (
          <div className="mb-4 rounded-md border border-app-border-2 bg-app-surface-2 p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold text-app-text-1">
                  启动引导
                </div>
                <p className="mt-1 text-xs leading-relaxed text-app-text-4">
                  选择保存目录，检查代理，了解账号登录入口。
                </p>
              </div>
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={() => startRealTour('onboarding')}
              >
                观看引导
              </Button>
            </div>
          </div>
        )}

        {chapters.length === 0 ? (
          <p role="status" className="text-sm text-app-text-4">
            没有匹配的用法。请换个关键词，或清空搜索查看全部章节。
          </p>
        ) : (
          <Collapse
            key={keyword}
            defaultActiveKey={
              keyword ? chapters.map((s) => s.id) : [firstChapter.id]
            }
            items={chapters.map((s) => {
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
                            data-tour={tour.id}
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
                    <ul className="list-disc space-y-2 break-words pl-5 text-sm leading-relaxed text-app-text-3">
                      {s.items.map((t, i) => (
                        <li key={i}>{t}</li>
                      ))}
                    </ul>
                  </div>
                ),
              };
            })}
          />
        )}
      </Drawer>

      <RealGuidePlayer />
    </>
  );
};
