import { useLayoutEffect } from 'react';

export type SnapshotContext = Record<string, unknown>;

const sections = new Map<string, { page: string; data: SnapshotContext }>();

/** Only explicitly supplied page state is eligible for sharing. */
export function useAgentSnapshotContext(
  page: string,
  section: string,
  data: SnapshotContext,
) {
  useLayoutEffect(() => {
    const entry = { page, data };
    sections.set(section, entry);
    return () => {
      if (sections.get(section) === entry) sections.delete(section);
    };
  }, [page, section, data]);
}

export function readAgentSnapshotContext(page: string) {
  return Object.fromEntries(
    [...sections]
      .filter(([, entry]) => entry.page === page)
      .map(([section, entry]) => [section, entry.data]),
  );
}
