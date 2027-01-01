import { AriaStatus } from '../utils/aria2';
import { PlatformMedia, PlatformPost, PlatformSource } from '../platforms';

export interface DownloadBatch {
  id: string;
  startedAt: number;
}

export interface DownloadTask {
  gid: string;
  /** 一次提交共用，重试更换 gid 时保留。 */
  batch?: DownloadBatch;
  /** 平台源，决定目录/文件名生成逻辑（twitter 走模板，pawchive 走两级目录） */
  source: PlatformSource;
  post: PlatformPost;
  media: PlatformMedia;
  fileName: string;
  /** Pawchive 的临时目标与最终文件同目录，由 aria2 保存断点。 */
  pawchiveTempName?: string;
  dir: string;
  totalSize: number;
  completeSize: number;
  /** 当前下载速度（字节/秒，aria2 tellStatus 的 downloadSpeed） */
  downloadSpeed?: number;
  status: AriaStatus;
  error?: string;
  updatedAt: number;
  downloadUrl: string;
  ariaRetryCountRemains: number;
  /** 订阅关联 ID（由订阅功能发起的下载） */
  subscriptionId?: string;
  /** 非 aria2 任务（MEGA 自研下载）：暂停/继续/状态同步走独立逻辑 */
  isMega?: boolean;
  /** 自动重试：下次重试时间（毫秒时间戳；0/空 = 尚未安排） */
  nextRetryAt?: number;
  /** 此次 Pawchive HTTP 429 产生的全局冷却截止时间，独立于单条排队时间。 */
  pawchiveRateLimitUntil?: number;
  /** 此任务因已知的 Pawchive 冷却等待提交。 */
  pawchiveWaitUntil?: number;
  /** 自动重试已停止（手动重试 / 重下会恢复） */
  autoRetryDisabled?: boolean;
  /** 正在重试中（毫秒时间戳；提交给 aria2 前的短暂状态，重启后清空） */
  retryingAt?: number;
  /** 最近一次 aria2 错误码（仅诊断用） */
  ariaErrorCode?: number;
}
