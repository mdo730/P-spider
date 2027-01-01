import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  getLibraryVisualRevision,
  readLibraryVisualPaths,
  subscribeLibraryVisualChanges,
} from '../services/library-visual';
import { VisualRecord } from '../services/vision-core';
import { useLibraryVisionStore } from '../stores/library-vision';

/** 编辑面板打开时才取完整记录，避免尚未读完就覆盖已有手工修正。 */
export function useLibraryVisualRecord(path?: string | null) {
  const revision = useSyncExternalStore(subscribeLibraryVisualChanges, getLibraryVisualRevision);
  const batch = useLibraryVisionStore((s) => s.version);
  const [loaded, setLoaded] = useState<{
    path: string;
    record?: VisualRecord;
  }>();

  useEffect(() => {
    if (!path) {
      setLoaded(undefined);
      return;
    }
    let active = true;
    void readLibraryVisualPaths([path]).then((records) => {
      if (active) setLoaded({ path, record: records.get(path) });
    }).catch(() => {
      if (active) setLoaded(undefined);
    });
    return () => { active = false; };
  }, [path, revision, batch]);

  if (!loaded || loaded.path !== path) return undefined;
  return {
    ...loaded,
    onSaved: (record: VisualRecord) => {
      setLoaded((current) => current?.path === record.postId
        ? { path: record.postId, record }
        : current);
    },
  };
}
