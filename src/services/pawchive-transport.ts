import { invoke } from '@tauri-apps/api';
import { aria2 } from '../utils/aria2';

export interface PawchiveTransferOutcome {
  status?: number;
  retryAt?: number;
  detail?: string;
}

const messages: Record<string, string> = {
  canceled: 'Pawchive 下载已取消。',
  timeout: 'Pawchive 下载连接超时。',
  upstream_connection: '无法通过当前代理连接 Pawchive 文件服务。',
  unsafe_redirect: 'Pawchive 下载的跳转地址不在允许范围内。',
  invalid_redirect: 'Pawchive 文件服务返回了无效跳转地址。',
  too_many_redirects: 'Pawchive 文件服务的跳转次数过多。',
  unsupported_encoding: 'Pawchive 文件服务返回了无法安全续传的内容编码。',
  limiter_unavailable: 'Pawchive 请求限速器未就绪。',
  invalid_download_url: 'Pawchive 下载地址不在允许范围内。',
  invalid_proxy: 'Pawchive 下载代理配置无效。',
  relay_unavailable: 'Pawchive 下载转发未就绪。',
  relay_busy: 'Pawchive 下载队列已满，请暂停部分任务后重试。',
};

export function pawchiveTransferMessage(code: string): string | undefined {
  return messages[code];
}

export function finishPawchiveTransfer(gid: string): Promise<PawchiveTransferOutcome | undefined> {
  return invoke<PawchiveTransferOutcome | null>('pawchive_finish_download', { gid })
    .then((result) => result ?? undefined).catch(() => undefined);
}

export async function submitPawchiveTransfer(
  url: string,
  proxyUrl: string,
  options: Record<string, unknown>,
): Promise<string> {
  const ariaVersion = aria2.engineVersion;
  if (!ariaVersion) throw new Error('下载引擎版本未就绪。');
  const hex = () => crypto.randomUUID().replace(/-/g, '');
  const gid = hex().slice(0, 16);
  let relayUrl: string;
  try {
    relayUrl = await invoke<string>('pawchive_register_download', {
      url, proxyUrl, ariaVersion, gid, token: hex(),
    });
  } catch (error) {
    throw new Error(pawchiveTransferMessage(String(error)) ?? '无法注册 Pawchive 下载。');
  }
  try {
    return await aria2.invoke('aria2.addUri', [relayUrl], {
      ...options,
      gid,
      'all-proxy': '',
      'http-proxy': '',
      'no-proxy': '127.0.0.1',
    });
  } catch (error) {
    await finishPawchiveTransfer(gid);
    throw error;
  }
}
