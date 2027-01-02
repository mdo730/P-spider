import { fs, invoke, path } from '@tauri-apps/api';
import { PersistStorage } from 'zustand/middleware';

async function writeJsonFile<T = any>(filePath: string, value: T) {
  const dir = await path.dirname(filePath);
  if (!(await fs.exists(dir))) {
    await fs.createDir(dir, {
      recursive: true,
    });
  }
  const json = JSON.stringify(value, undefined, 2);
  // 原子写：先写临时文件再替换，避免写入过程中被并发读/写到半截
  const tmp = `${filePath}.tmp`;
  await fs.writeTextFile(tmp, json);
  // Windows 的 rename 支持替换目标。失败时保留原档和临时文件，不先删旧档。
  await fs.renameFile(tmp, filePath);
}

async function resolveFilePath(name: string): Promise<string> {
  return await path
    .appDataDir()
    .then(async (configDir) => await path.join(configDir, `${name}.json`));
}

// 每个 store 的写入串行化：zustand persist 的多次 set 会并发调用 setItem，
// 若并发写同一文件会互相交错导致 JSON 损坏（曾出现两份 JSON 拼接）。
const writeQueues = new Map<string, Promise<void>>();

export function createTauriFileStorage<T>(): PersistStorage<T> | undefined {
  return {
    async getItem(name) {
      const filePath = await resolveFilePath(name);
      // 旧版先删除原文件再改名，若中途退出可从完整的临时文件恢复。
      const profile = ['settings', 'subscriptions', 'app-state'].includes(name);
      let source = filePath;
      if (!(await fs.exists(source))) {
        source += '.tmp';
        if (!profile || !(await fs.exists(source))) return null;
      }
      const data = JSON.parse((await fs.readTextFile(source)).replace(/^\uFEFF/, ''));
      if (profile) {
        if (!data?.state || typeof data.state !== 'object' || Array.isArray(data.state) ||
          (name === 'subscriptions' && !Array.isArray(data.state.subscriptions))) {
          throw new Error(name + '.json 数据格式异常');
        }
      }
      return data;
    },
    async removeItem(name) {
      const filePath = await resolveFilePath(name);
      if (!(await fs.exists(filePath))) {
        return;
      }

      await fs.removeFile(filePath);
    },
    setItem(name, value) {
      const prev = writeQueues.get(name) ?? Promise.resolve();
      const next = prev
        .catch(() => undefined)
        .then(async () => {
          if (name === 'moeyo-tags' || name === 'figmemo-tags') {
            await invoke('write_site_json', { name, json: JSON.stringify(value, undefined, 2) });
            return;
          }
          const filePath = await resolveFilePath(name);
          await writeJsonFile(filePath, value);
        });
      writeQueues.set(name, next);
      return next;
    },
  };
}
