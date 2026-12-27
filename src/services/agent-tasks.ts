import { fs, path } from '@tauri-apps/api';
import { nanoid } from 'nanoid';
import type { FigmemoProductInfo } from './hpoi';
import { request } from '../ipc/network';

export interface ImageMemorySource {
  localPath?: string;
  remoteUrl?: string;
  postUrl?: string;
  author?: string;
  headers?: Record<string, string>;
}

interface HpoiCorrection {
  article: { id: string; title: string; url: string };
  product: FigmemoProductInfo;
  expectedItemId: number | null;
  currentMatch: { itemId: number; name: string; company: string } | null;
  candidates: { itemId: number; name: string; company?: string }[];
}

export interface HpoiProposal {
  itemId: number;
  reason: string;
}

export type HpoiReviewStatus =
  | 'awaiting_user_review'
  | 'applied'
  | 'conflict'
  | 'dismissed';

export async function writeHpoiReview(
  directory: string,
  taskId: string,
  status: HpoiReviewStatus,
  currentItemId: number | null,
) {
  const file = await path.join(
    directory,
    'agent-tasks',
    `review-${status}-${taskId}.json`,
  );
  if (await fs.exists(file)) return;
  const temporary = `${file}.${nanoid(8)}.tmp`;
  try {
    await fs.writeTextFile(
      temporary,
      JSON.stringify({
        schemaVersion: 1,
        taskId,
        status,
        currentItemId,
        reviewedAt: new Date().toISOString(),
      }),
    );
    await fs.renameFile(temporary, file);
  } catch (error) {
    await fs.removeFile(temporary).catch(() => undefined);
    if (!(await fs.exists(file))) throw error;
  }
}

async function publishTask(
  directory: string,
  id: string,
  task: { kind: 'correct_hpoi_match' | 'remember_image'; input: unknown },
) {
  const tasks = await path.join(directory, 'agent-tasks');
  await fs.createDir(tasks, { recursive: true });
  const destination = await path.join(tasks, `task-${id}.json`);
  const temporary = `${destination}.tmp`;
  try {
    await fs.writeTextFile(
      temporary,
      JSON.stringify(
        { schemaVersion: 1, id, createdAt: new Date().toISOString(), ...task },
        null,
        2,
      ),
    );
    await fs.renameFile(temporary, destination);
  } catch (error) {
    await fs.removeFile(temporary).catch(() => undefined);
    throw error;
  }
}

export async function sendHpoiCorrection(
  directory: string,
  input: HpoiCorrection,
) {
  const id = nanoid();
  await publishTask(directory, id, { kind: 'correct_hpoi_match', input });
  return id;
}

export async function readHpoiProposal(
  directory: string,
  id: string,
): Promise<HpoiProposal | undefined> {
  if (!/^[A-Za-z0-9_-]{21}$/.test(id)) return;
  const file = await path.join(directory, 'agent-tasks', `result-${id}.json`);
  if (!(await fs.exists(file))) return;
  const result = JSON.parse(await fs.readTextFile(file));
  if (
    result?.schemaVersion === 1 &&
    result.taskId === id &&
    result.kind === 'hpoi_proposal' &&
    Number.isSafeInteger(result.itemId) &&
    result.itemId > 0 &&
    typeof result.reason === 'string' &&
    result.reason.length <= 2000
  ) {
    return { itemId: result.itemId, reason: result.reason };
  }
}

function publicUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/token|auth|key|signature|credential|cookie|password/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    return url.href;
  } catch {
    return undefined;
  }
}

const imageExtensions = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'bmp',
  'heic',
  'heif',
  'tif',
  'tiff',
]);
const maxImageBytes = 16 * 1024 * 1024;

async function copyImage(
  directory: string,
  id: string,
  source: ImageMemorySource,
) {
  const mediaDirectory = await path.join(directory, 'agent-media');
  await fs.createDir(mediaDirectory, { recursive: true });
  if (source.localPath) {
    const extension = (await path.extname(source.localPath))
      .slice(1)
      .toLowerCase();
    const destination = await path.join(
      mediaDirectory,
      `${id}.${imageExtensions.has(extension) ? extension : 'img'}`,
    );
    try {
      await fs.copyFile(source.localPath, destination);
      return destination;
    } catch (error) {
      await fs.removeFile(destination).catch(() => undefined);
      if (!source.remoteUrl) throw error;
    }
  }
  if (!source.remoteUrl || !publicUrl(source.remoteUrl)) return;
  const referer = Object.entries(source.headers || {}).find(
    ([name]) => name.toLowerCase() === 'referer',
  )?.[1];
  const response = await request({
    url: source.remoteUrl,
    method: 'GET',
    responseType: 'binary',
    maxRetry: 1,
    headers: referer ? { Referer: referer } : undefined,
  });
  const extension = response.headers['content-type']?.[0]
    ?.split(';')[0]
    .match(/^image\/([a-z0-9]+)$/i)?.[1]
    .toLowerCase();
  if (
    response.status < 200 ||
    response.status >= 300 ||
    !extension ||
    !imageExtensions.has(extension) ||
    !Array.isArray(response.body) ||
    !response.body.length ||
    response.body.length > maxImageBytes
  ) {
    return;
  }
  const destination = await path.join(mediaDirectory, `${id}.${extension}`);
  try {
    await fs.writeBinaryFile(destination, new Uint8Array(response.body));
    return destination;
  } catch (error) {
    await fs.removeFile(destination).catch(() => undefined);
    throw error;
  }
}

export async function sendImageMemory(
  directory: string,
  source: ImageMemorySource,
  note: string,
) {
  const id = nanoid();
  const remoteUrl = publicUrl(source.remoteUrl);
  const localPath = await copyImage(directory, id, source).catch(
    () => undefined,
  );
  if (!localPath && !remoteUrl) throw new Error('无法读取这张图片');
  try {
    await publishTask(directory, id, {
      kind: 'remember_image',
      input: {
        note,
        image: {
          localPath,
          remoteUrl,
          postUrl: publicUrl(source.postUrl),
          author: source.author,
        },
      },
    });
  } catch (error) {
    if (localPath) await fs.removeFile(localPath).catch(() => undefined);
    throw error;
  }
  return { taskId: id, hasLocalCopy: Boolean(localPath) };
}

export async function hasImageTaskReceipt(
  directory: string,
  taskId: string,
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{21}$/.test(taskId)) return false;
  const file = await path.join(
    directory,
    'agent-tasks',
    `received-${taskId}.json`,
  );
  if (!(await fs.exists(file))) return false;
  const receipt = JSON.parse(await fs.readTextFile(file));
  return (
    receipt?.schemaVersion === 1 &&
    receipt.taskId === taskId &&
    typeof receipt.receivedAt === 'string'
  );
}
