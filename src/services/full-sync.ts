import { dialog, invoke } from '@tauri-apps/api';
import dayjs from 'dayjs';
import { importWithLibraryVisualInvalidation } from './library-visual';

export interface SyncFileStat {
  name: string;
  added: number;
  skipped: number;
  changed: boolean;
}

export interface SyncResult {
  dryRun: boolean;
  oldRoot: string;
  newRoot: string;
  totalAdded: number;
  files: SyncFileStat[];
  skippedLocalOnly: string[];
}

export interface UndoPreview {
  batch: string;
  stamp: number;
  restore: string[];
  remove: string[];
  mappings: number;
  conflicts: string[];
}

export function previewImportUndo() {
  return invoke<UndoPreview | null>('preview_import_undo');
}

export function requestImportUndo(batch: string) {
  return invoke<void>('request_import_undo', { batch });
}

/** 导出全部非派生数据（不含 Cookie / 日志 / 缓存）。 */
export async function exportAllData(): Promise<
  { dest: string; files: { name: string; size: number }[] } | undefined
> {
  const dest = await dialog.save({
    defaultPath: `p-spider-fulldata-${dayjs().format('YYYYMMDD-HHmm')}.pspider`,
    filters: [{ name: 'P-Spider 数据包', extensions: ['pspider'] }],
  });
  if (!dest || typeof dest !== 'string') return undefined;
  return await invoke('export_all_data', { dest });
}

/** 选择数据包并做一次试算（不写盘）。 */
export async function pickAndPreviewImport(): Promise<
  { src: string; preview: SyncResult } | undefined
> {
  const picked = await dialog.open({
    multiple: false,
    filters: [{ name: 'P-Spider 数据包', extensions: ['pspider', 'zip'] }],
  });
  if (!picked || typeof picked !== 'string') return undefined;
  const preview = await invoke<SyncResult>('import_all_data', {
    src: picked,
    dryRun: true,
  });
  return { src: picked, preview };
}

/** 真正导入（并集，冲突以本机为准）。完成后需要重启应用。 */
export async function applyImport(src: string): Promise<SyncResult> {
  return importWithLibraryVisualInvalidation(() =>
    invoke<SyncResult>('import_all_data', { src, dryRun: false }),
  );
}
