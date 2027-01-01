import { invoke } from '@tauri-apps/api';
import { useEffect } from 'react';
import { watchPending } from './watchPending';

/**
 * 处理二次启动的「聚焦」请求：
 * 无参数再次启动 P-Spider（桌面图标/任务栏/restart）时，新进程若发现已有实例在运行，
 * 会转发一个 SHOW 请求后自行退出；收到通知后取出并把主窗口显示到前台。
 */
export function useSingleInstanceFocus() {
  useEffect(() => watchPending(
    'pending-show',
    async () => (await invoke<boolean>('take_pending_show')) || null,
    () => invoke<void>('show_main_window_cmd'),
  ), []);
}
