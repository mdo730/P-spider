import { invoke } from '@tauri-apps/api';
import { useEffect } from 'react';
import { watchPending } from './watchPending';
import { bestOpenUrl, reverseSearch } from '../../services/image-search';
import { useSettingsStore } from '../../stores/settings';
import { openUrlForeground } from '../../utils/shell';

/**
 * 处理来自资源管理器右键的「以图搜图」请求：
 * 若已有实例在运行，二次启动会把图片路径转发过来；收到通知后取出，用设置里的引擎搜图并打开结果。
 */
export function useImageSearchRequests() {
  useEffect(() => watchPending(
    'pending-image',
    () => invoke<string | null>('take_pending_image_search'),
    async (path) => {
      const engine = useSettingsStore.getState().imageSearch?.engine || 'google_lens';
      const url = bestOpenUrl(await reverseSearch(path, engine));
      if (url) await openUrlForeground(url);
    },
  ), []);
}
