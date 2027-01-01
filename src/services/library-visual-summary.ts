import { effectiveItems, tagKey, VisualRecord } from './vision-core';

export function libraryRootPrefix(root: string): string {
  return root.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() + '\\';
}

export function buildLibraryVisualSummary(
  records: ReadonlyMap<string, VisualRecord>,
  prefix: string,
) {
  const folderTagSets = new Map<string, Set<string>>();
  const visualMeta = new Map<string, { cat: string; zh: string }>();
  for (const [file, record] of records) {
    const normalized = file.replace(/\//g, '\\').toLowerCase();
    if (!normalized.startsWith(prefix)) continue;
    const relative = normalized.slice(prefix.length);
    const separator = relative.indexOf('\\');
    const folder = separator < 0 ? relative : relative.slice(0, separator);
    let tags = folderTagSets.get(folder);
    if (!tags) {
      tags = new Set();
      folderTagSets.set(folder, tags);
    }
    // 默认记录只需对标签键求并集，覆盖记录沿用原有优先级。
    const items = record.added?.length || record.removed?.length
      ? effectiveItems(record)
      : record.items;
    for (const item of items) {
      const key = tagKey(item);
      tags.add(key);
      if (!visualMeta.has(key)) visualMeta.set(key, { cat: item.cat, zh: item.zh });
    }
  }
  return { folderTagSets, visualMeta };
}
