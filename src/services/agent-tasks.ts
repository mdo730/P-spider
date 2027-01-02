import { fs, path } from '@tauri-apps/api';
import { nanoid } from 'nanoid';
import type { FigmemoProductInfo } from './hpoi';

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
  task: { kind: 'correct_hpoi_match'; input: unknown },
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
