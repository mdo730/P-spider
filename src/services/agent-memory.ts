import { fs, path } from '@tauri-apps/api';
import { nanoid } from 'nanoid';
import { confirmationFailure } from './agent-confirmation';
import type { ActionContext, ActionResult } from './agent-live-actions';

interface Memory {
  id: string;
  kind: 'image' | 'idea' | 'preference';
  note: string;
  reference?: string;
  savedAt: number;
}

export interface MemoryArgs {
  id?: string;
  kind?: Memory['kind'];
  note?: string;
  reference?: string;
  query?: string;
  limit?: number;
}

export function validateMemoryArgs(args: Record<string, unknown>) {
  const { kind, note, reference } = args;
  if (
    kind !== undefined &&
    kind !== 'image' &&
    kind !== 'idea' &&
    kind !== 'preference'
  )
    throw new Error('记忆类型无效。');
  for (const value of [note, reference]) {
    if (value === undefined) continue;
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.length > 360 ||
      /[\r\n]|:\/\/|[a-z]:[\\/]|\\\\|(?:cookie|token|password|密码|密钥|ct0|authorization)\s*[:=：]|\bBearer\s/i.test(
        value,
      )
    )
      throw new Error('只保存简短的想法和相对位置，请勿包含凭据或绝对路径。');
  }
  if (
    typeof reference === 'string' &&
    /(^|[\\/])\.\.([\\/]|$)|^\s*[\\/]|[?#]/.test(reference)
  )
    throw new Error('图片位置必须为相对位置。');
}

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().trim();
const denied = (): ActionResult => ({
  status: 'denied',
  message: '访问已关闭。',
});
let pending = Promise.resolve();

// A single writer for the app's clients. Neither the inbox nor the model chooses the file path.
function serialize(operation: () => Promise<ActionResult>) {
  const result = pending.then(operation);
  pending = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function load(file: string): Promise<Memory[]> {
  if (!(await fs.exists(file))) return [];
  const rows = JSON.parse(await fs.readTextFile(file));
  if (
    !Array.isArray(rows) ||
    rows.some(
      (r) => !r || typeof r.note !== 'string' || typeof r.id !== 'string',
    )
  )
    throw new Error('本地记忆文件异常，已保留原文件。');
  return rows;
}

async function save(file: string, rows: Memory[], context: ActionContext) {
  const temp = file + '.' + nanoid() + '.tmp';
  try {
    await fs.writeTextFile(temp, JSON.stringify(rows));
    if (!context.active()) throw new Error('访问已关闭。');
    await fs.renameFile(temp, file);
  } catch (error) {
    await fs.removeFile(temp).catch(() => undefined);
    throw error;
  }
}

export async function handleMemory(
  method: string,
  args: MemoryArgs,
  context: ActionContext,
): Promise<ActionResult> {
  const dir = await path.join(await path.appDataDir(), 'assistant-memory');
  const file = await path.join(dir, 'notes.json');
  const note = args.note?.trim();
  const reference = args.reference?.trim();
  if (!context.active()) return denied();
  if (method === 'forget_memory') {
    const row = (await load(file)).find((r) => r.id === args.id);
    if (!row) return { status: 'failed', message: '没有找到这条记忆。' };
    const refused = confirmationFailure(
      await context.confirm('忘记这条记忆', row.note),
    );
    if (refused) return refused;
  }
  return serialize(async () => {
    const rows = await load(file);
    if (!context.active()) return denied();
    if (method === 'search_memories') {
      const terms = normalize(args.query ?? '')
        .split(/\s+/)
        .filter(Boolean);
      const matches = rows.filter((row) => {
        const text = normalize(row.note + ' ' + (row.reference ?? ''));
        return (
          (!args.kind || args.kind === row.kind) &&
          terms.every((t) => text.includes(t))
        );
      });
      return {
        status: 'done',
        data: {
          total: matches.length,
          memories: matches.slice(0, Math.min(args.limit ?? 5, 10)),
        },
      };
    }
    if (method === 'forget_memory') {
      const remaining = rows.filter((row) => row.id !== args.id);
      if (remaining.length !== rows.length)
        await save(file, remaining, context);
      return { status: 'done', data: { forgotten: args.id } };
    }
    if (!note || !args.kind || (args.kind === 'image' && !reference))
      return {
        status: 'failed',
        message: '需要简短的记忆内容，图片还需要原相对位置。',
      };
    const existing = rows.find(
      (row) =>
        row.kind === args.kind &&
        normalize(row.note) === normalize(note) &&
        row.reference === reference,
    );
    if (existing)
      return { status: 'done', data: { id: existing.id, alreadySaved: true } };
    const entry: Memory = {
      id: nanoid(),
      kind: args.kind,
      note,
      reference,
      savedAt: Date.now(),
    };
    await fs.createDir(dir, { recursive: true });
    await save(file, [entry, ...rows], context);
    return { status: 'done', data: { id: entry.id, saved: true } };
  });
}
