import type { DownloadTask } from '../interfaces/DownloadTask';
import { fetchPawchivePost } from '../platforms/pawchive';

type PostLookup = ReturnType<typeof fetchPawchivePost>;
const articleCache = new Map<string, { expires: number; result: PostLookup }>();

export async function resolveLegacyPawchiveTask(task: DownloadTask): Promise<DownloadTask> {
  if (task.source !== 'pawchive' || task.media.previewOnly ||
      !task.downloadUrl.startsWith('https://file.pawchive.pw/data/')) return task;

  const creator = task.post.creator.id.match(/^([a-z0-9_-]+)[/]([0-9]+)$/i);
  if (!creator || !/^[a-z0-9_-]+$/i.test(task.post.id))
    throw new Error('旧版 Pawchive 任务缺少可核验的原帖标识');
  const [, service, userId] = creator;
  const postId = task.post.id;
  const key = service + '/' + userId + '/' + postId;
  let entry = articleCache.get(key);
  if (!entry || entry.expires < Date.now()) {
    if (articleCache.size >= 64) {
      const oldest = articleCache.keys().next().value;
      if (oldest !== undefined) articleCache.delete(oldest);
    }
    const result = fetchPawchivePost(service, userId, postId);
    entry = { expires: Date.now() + 120_000, result };
    articleCache.set(key, entry);
    void result.catch(() => {
      if (articleCache.get(key)?.result === result) articleCache.delete(key);
    });
  }
  const oldPath = new URL(task.media.url || task.downloadUrl).pathname;
  const post = await entry.result;
  const matches = (post.medias ?? []).filter((media) => media.url && new URL(media.url).pathname === oldPath);
  if (matches.length !== 1 || matches[0].previewOnly)
    throw new Error('无法唯一核验旧 Pawchive 任务的原图，任务和文件已保留。');
  const downloadUrl = matches[0].downloadUrl || matches[0].url;
  if (!downloadUrl) throw new Error('旧 Pawchive 附件缺少下载地址');
  return { ...task, downloadUrl, media: { ...task.media, downloadUrl } };
}
