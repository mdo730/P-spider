const { useDownloadStore: queue, runQueueAction } = await import('./stores/download');
const { aria2 } = await import('./utils/aria2');
const { schedulePersistFailedTasks, flushFailedDownloadTasks, loadFailedDownloadTasks } = await import(
  './services/failed-downloads'
);
const { createAgentSnapshot } = await import('./services/agent-snapshot');
const { groupDownloads, newDownloadBatch } = await import('./utils/download-batches');
const calls = [];
const make = (id, gid, status, more = {}) => ({
  batch: { id, startedAt: 1800000000000 },
  gid,
  status,
  source: 'twitter',
  fileName: gid + '.jpg',
  dir: 'C:/qa',
  downloadUrl: 'https://test.invalid/' + gid,
  updatedAt: 1,
  completeSize: 5,
  totalSize: 100,
  ariaRetryCountRemains: 3,
  media: { type: 'photo' },
  post: { id: gid, creator: { name: '同一作者', username: 'same', id: '1' } },
  ...more,
});
const sample = [
  make('groupA111111', 'a1', 'active'),
  make('groupA111111', 'a2', 'waiting'),
  make('groupA111111', 'a3', 'error'),
  make('groupA111111', 'a4', 'complete'),
  make('groupB222222', 'b1', 'active'),
  make('groupB222222', 'b2', 'error'),
  make('groupB222222', 'b3', 'paused'),
  make('groupB222222', 'b4', 'complete'),
  make('groupC333333', 'pending-c1', 'waiting', { source: 'pawchive' }),
  make('groupC333333', 'c2', 'active', { source: 'pawchive', isMega: true }),
];
const state = () => queue.getState();
const tasks = () => state().downloadTasks;
queue.setState({ downloadTasks: sample });
Object.defineProperty(aria2, 'ready', { value: true, configurable: true });
aria2.invoke = async (method, param) => {
  calls.push([method, param]);
  if (method === 'aria2.changeGlobalOption') return 'OK';
  if (method === 'aria2.addUri') return 'new-' + param[0].split('/').pop();
  const task = tasks().find((t) => t.gid === param);
  if (method === 'aria2.pause' || method === 'aria2.unpause') {
    if (param === 'fail') throw new Error('mock failure');
    state().updateDownloadTask({
      ...task,
      status: method === 'aria2.pause' ? 'paused' : 'active',
      updatedAt: Date.now(),
    });
    return param;
  }
  throw Error('Unexpected RPC: ' + method);
};
aria2.batchInvoke = async (entries) =>
  entries.map(({ methodName, params }) => [
    methodName === 'aria2.remove' ? params[0] : 'created-' + params[0][0].split('/').pop(),
  ]);
aria2.tellStatus = async (gid) => {
  const info = (id) => {
    const task = tasks().find((t) => t.gid === id);
    return {
      gid: id,
      status: task?.status ?? 'waiting',
      files: [{ path: task?.fileName ?? 'x.jpg', length: '100' }],
      dir: 'C:/qa',
      completedLength: '5',
      totalLength: id === 'created-x2' ? '0' : '100',
      downloadSpeed: '35',
    };
  };
  return Array.isArray(gid) ? Object.fromEntries(gid.map((id) => [id, info(id)])) : info(gid);
};
const { useSubscriptionProgress } = await import('./stores/subscription');
const { useSettingsStore } = await import('./stores/settings');
const { useRouteStore } = await import('./stores/route');
window.qa = {
  intel: (await import('./stores/hpoi-intel')).useHpoiIntelStore,
  figmemo: (await import('./stores/figmemo')).useFigmemoStore,
  moeyo: (await import('./stores/moeyo')).useMoeyoStore,
  imageMenu: await import('./utils/image-menu'),
  liveAction: (await import('./services/agent-live-actions')).handleLiveAction,
  feed: await import('./services/feed'),
  libraryRoots: (await import('./stores/library-roots')).useLibraryRootsStore,
  updates: (await import('./stores/update')).useUpdateStore,
  account: (await import('./stores/app-state')).useAppStateStore,
  aria2,
  subs: useSubscriptionStore,
  progress: useSubscriptionProgress,
  settings: useSettingsStore,
  route: useRouteStore,
  createAgentSnapshot,
  newDownloadBatch,
  state,
  tasks,
  calls,
  make,
  runQueueAction,
  queue,
  groupDownloads,
  schedulePersistFailedTasks,
  flushFailedDownloadTasks,
  loadFailedDownloadTasks,
};
