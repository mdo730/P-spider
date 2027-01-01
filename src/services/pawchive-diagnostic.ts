import { invoke } from '@tauri-apps/api';
import { useAppStateStore } from '../stores/app-state';
import { readPawchiveCooldown, runPawchiveProbe, useDownloadStore } from '../stores/download';
import { useSettingsStore } from '../stores/settings';
import { aria2, AriaStatus } from '../utils/aria2';
import { readProxySnapshot } from './agent-snapshot';
import { pawchiveHttpStatus, pawchiveRetryAfterDeadline } from './pawchive-download-retry';

const probeErrors: Record<string, string> = {
  invalid_original: '原图地址不符合 Pawchive 附件格式。',
  invalid_aria_version: '未取得下载引擎的有效版本。',
  invalid_proxy: '下载代理的地址或协议不受诊断支持。',
  client_error: '无法初始化原图诊断。',
  connection_failed: '无法建立到原图服务的连接。请检查网络和当前代理。',
  timeout: '原图服务在 5 秒内没有响应。',
  request_failed: '原图请求失败。',
};

export async function diagnosePawchiveDownload(gid: string, probe: boolean) {
  const task = useDownloadStore.getState().downloadTasks.find((item) => item.gid === gid);
  if (!task || task.source !== 'pawchive') return { outcome: 'task_not_found', message: '找不到此 Pawchive 下载任务。' };

  const proxy = useSettingsStore.getState().proxy;
  const configuredProxy = proxy.enable
    ? proxy.useSystem ? useAppStateStore.getState().systemProxyUrl : proxy.url
    : '';
  const appliedProxy = aria2.appliedProxyUrl;
  const ariaVersion = aria2.engineVersion;
  const cooldownUntil = readPawchiveCooldown();
  const state = {
    taskId: gid,
    taskStatus: task.status,
    lastHttpStatus: pawchiveHttpStatus(task.error ?? ''),
    ariaErrorCode: task.ariaErrorCode,
    nextRetryAt: task.nextRetryAt,
    cooldownUntil,
    proxyMode: readProxySnapshot().proxyMode,
    ariaReady: aria2.ready,
    proxySynced: appliedProxy === configuredProxy && appliedProxy !== undefined &&
      (!proxy.enable || Boolean(configuredProxy)),
  };
  if (!probe) return { ...state, outcome: 'queue_status' };
  if (cooldownUntil) return { ...state, outcome: 'cooling', message: 'Pawchive 正在限流冷却。' };
  if (task.status !== AriaStatus.Error)
    return { ...state, outcome: 'task_not_failed', message: '原图诊断适用于失败的下载任务。' };
  if (!state.proxySynced)
    return { ...state, outcome: 'proxy_unsynced', message: '下载引擎尚未确认当前代理配置。' };

  if (!ariaVersion) return { ...state, outcome: 'aria_version_unavailable', message: probeErrors.invalid_aria_version };

  try {
    const result = await runPawchiveProbe(gid, async () => {
      const response = await invoke<{ status: number; downloadPolicyDenied?: boolean; retryAfter?: string; responseDate?: string }>(
        'pawchive_probe_original', {
          url: task.media.previewOnly ? task.media.url : task.media.downloadUrl || task.media.url,
          proxyUrl: appliedProxy,
          ariaVersion,
        },
      );
      const now = Date.now();
      const retryAfterUntil = response.status === 429
        ? pawchiveRetryAfterDeadline(response.retryAfter, response.responseDate, now)
        : undefined;
      return {
        status: response.status,
        downloadPolicyDenied: response.downloadPolicyDenied === true,
        retryAfterUntil,
        cooldownUntil: response.status === 429 ? retryAfterUntil ?? now + 600_000 : undefined,
      };
    });
    if (!result) return { ...state, outcome: 'scheduler_busy', message: 'Pawchive 队列或诊断正在运行，请稍后检测。' };
    return {
      ...state,
      outcome: 'http_response',
      checkedAt: new Date().toISOString(),
      ...result,
      cooldownUntil: readPawchiveCooldown(),
    };
  } catch (error) {
    return { ...state, outcome: 'probe_failed', message: probeErrors[String(error)] ?? probeErrors.request_failed };
  }
}
