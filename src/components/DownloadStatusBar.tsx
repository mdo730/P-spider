import { DownloadOutlined } from '@ant-design/icons';
import { shallow } from 'zustand/shallow';
import { useDownloadStore } from '../stores/download';
import { useRouteStore } from '../stores/route';
import { AriaStatus } from '../utils/aria2';
import { formatBytes } from '../utils/library/format';

export function DownloadStatusBar() {
  const selected = useRouteStore((state) => state.route?.id === 'download-management');
  const { active, queued, errors, speed, percent } = useDownloadStore((state) => {
    let active = 0;
    let queued = 0;
    let errors = 0;
    let speed = 0;
    let known = 0;
    let total = 0;
    let complete = 0;
    for (const task of state.downloadTasks) {
      if (task.status === AriaStatus.Active) {
        active++;
        speed += task.downloadSpeed ?? 0;
        if (Number.isFinite(task.totalSize) && task.totalSize > 0) {
          known++;
          total += task.totalSize;
          complete += Math.min(task.totalSize, Math.max(0, task.completeSize || 0));
        }
      } else if (task.status === AriaStatus.Waiting || task.status === AriaStatus.Paused) {
        queued++;
      } else if (task.status === AriaStatus.Error) {
        errors++;
      }
    }
    const percent = active > 0 && active === known ? Math.round(100 * complete / total) : undefined;
    return { active, queued, errors, speed, percent };
  }, shallow);

  return (
    <footer className="fixed inset-x-0 bottom-0 z-[60] flex h-[52px] border-t border-app-border-1 bg-app-surface">
      <button
        type="button"
        aria-label="打开下载队列"
        data-guide="download-status"
        aria-describedby="download-status-summary"
        aria-current={selected ? 'page' : undefined}
        onClick={() => useRouteStore.getState().openPanel('download-management')}
        className="flex w-full min-w-0 items-center gap-3 px-4 text-sm text-app-text-3 hover:bg-app-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ant-color-primary sm:px-6"
      >
        <span className="shrink-0 font-medium text-app-text-1"><DownloadOutlined aria-hidden /> 下载</span>
        {percent !== undefined && <progress className="w-24 accent-ant-color-primary" value={percent} max={100} aria-label="正在下载的任务进度" />}
        <span id="download-status-summary" className="min-w-0 truncate">
          {[
            active > 0 && `${active} 项下载中`,
            queued > 0 && `${queued} 项待处理`,
            errors > 0 && `${errors} 项失败`,
            speed > 0 && `${formatBytes(speed)}/s`,
          ].filter(Boolean).join(' · ') || '暂无进行中的下载'}
        </span>
        <span className="ml-auto shrink-0 text-ant-color-primary">打开队列</span>
      </button>
    </footer>
  );
}
