import { request } from '../ipc/network';

export async function testProxyConnection() {
  const response = await request({
    method: 'GET',
    url: 'https://x.com/',
    responseType: 'text',
    maxRetry: 1,
    headers: { 'User-Agent': navigator.userAgent },
  });
  return {
    outcome: response.status === 200 ? 'ok' : 'http-error',
    status: response.status,
    checkedAt: new Date().toISOString(),
  };
}
