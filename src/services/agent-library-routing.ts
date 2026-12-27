import { invoke, path } from "@tauri-apps/api";
import type { PlatformSource } from "../platforms";
import { useDownloadStore } from "../stores/download";
import { normalizePath } from "../stores/download-history";
import { DEFAULT_ROOT_ID, resolveRootPath } from "../stores/library-roots";
import { AriaStatus } from "../utils/aria2";
import { authorHistory } from "./agent-library";
import type { LibraryArgs } from "./agent-library";
import type { ActionResult } from "./agent-live-actions";
import { routedDownloadDir } from "./download-routing";

interface SavedRoute {
  platform: PlatformSource | null;
  keyType: "id" | "un" | "folder";
  value: string;
  accountId: string | null;
  targetFolder: string;
}

interface RouteSnapshot {
  routes: SavedRoute[];
  truncated: boolean;
}

export async function queryLibraryDownloadRoute(
  args: LibraryArgs & { id?: string },
): Promise<ActionResult> {
  const root = resolveRootPath(DEFAULT_ROOT_ID);
  if (!root) return { status: "failed", message: "默认下载目录尚未设置。" };
  const tasks = useDownloadStore.getState().downloadTasks;
  const exact = args.id && tasks.find((task) => task.gid === args.id);
  if (args.id && !exact)
    return { status: "failed", message: "找不到当前下载任务 ID。" };
  const platform = args.platform ?? (exact ? exact.source : undefined);
  const creator = exact ? exact.post.creator : undefined;
  const accountId = args.accountId ?? creator?.id;
  const username = args.username ?? creator?.username;
  const requestedFolder = args.folderName;
  if (!requestedFolder && !accountId && !username && !exact)
    return {
      status: "failed",
      message: "请提供作者目录、账号 ID、用户名或下载任务 ID。",
    };
  if ((args.accountId || args.username) && !platform)
    return { status: "failed", message: "按账号查询时请提供来源平台。" };
  if (
    exact &&
    ((args.platform && args.platform !== exact.source) ||
      (args.accountId && args.accountId !== creator?.id) ||
      (args.username &&
        args.username.toLowerCase() !== creator?.username?.toLowerCase()))
  )
    return { status: "failed", message: "提供的账号或平台与任务记录不一致。" };
  const rootPrefix = `${normalizePath(root).replace(/\\+$/, "")}\\`;
  const topFolder = (dir: string) => {
    const normalized = normalizePath(dir);
    return normalized.startsWith(rootPrefix)
      ? normalized.slice(rootPrefix.length).split("\\")[0]
      : "";
  };
  const folderName =
    requestedFolder || (exact ? topFolder(exact.dir) : undefined);
  const resolved = await invoke<RouteSnapshot>("agent_library_route_snapshot", {
    root,
    query: { folderName, platform, accountId, username },
  });
  const historyFolders = [
    ...new Set([
      ...(folderName ? [folderName] : []),
      ...resolved.routes.map(({ targetFolder }) => targetFolder),
    ]),
  ].slice(0, 12);
  const rawHistory = historyFolders.length
    ? await authorHistory(root, historyFolders, false, true)
    : {};
  const history = Object.fromEntries(
    Object.entries(rawHistory).map(([name, authors]) => [
      name,
      {
        accountCount: authors.length,
        accounts: authors.slice(0, 10).map((author) => ({
          ...author,
          displayNames: author.displayNames.slice(0, 8),
          usernames: author.usernames.slice(0, 8),
        })),
      },
    ]),
  );
  const selected = exact
    ? [exact]
    : tasks.filter((task) => {
        if (platform && task.source !== platform) return false;
        if (accountId) return task.post.creator?.id === accountId;
        if (username)
          return (
            task.post.creator?.username?.toLowerCase() ===
            username.toLowerCase()
          );
        return Boolean(
          folderName && topFolder(task.dir) === folderName.toLowerCase(),
        );
      });
  const queue = await Promise.all(
    selected.slice(0, 12).map(async (task) => {
      const beforeSubmission = task.gid.startsWith("pending-");
      const retry =
        task.status === AriaStatus.Error || task.gid.startsWith("failed-");
      const nextSubmissionDir =
        beforeSubmission || retry
          ? await routedDownloadDir(
              root,
              task.dir,
              task.source,
              task.post.creator,
            )
          : undefined;
      return {
        id: task.gid,
        source: task.source,
        status: task.status,
        accountId: task.post.creator?.id,
        username: task.post.creator?.username,
        channel: task.subscriptionId ? "subscription" : "manual",
        recordedDirectory: task.dir,
        nextSubmissionDir,
        directoryState: beforeSubmission
          ? "pending_submission"
          : retry
            ? "failed_retry"
            : "submitted",
      };
    }),
  );
  const inputDirectory = requestedFolder
    ? await path.join(root, requestedFolder)
    : (exact || undefined)?.dir;
  let resolution;
  if (platform) {
    const directory = await routedDownloadDir(
      root,
      inputDirectory ?? root,
      platform,
      {
        id: accountId ?? "",
        username: username ?? "",
      },
    );
    const kind = inputDirectory
      ? "directory_with_account"
      : normalizePath(directory) === normalizePath(root)
        ? "no_account_override"
        : "account_override";
    resolution = {
      platform,
      inputDirectory,
      kind,
      resolvedDirectory: kind === "no_account_override" ? undefined : directory,
    };
  }
  return {
    status: "done",
    data: {
      rootId: DEFAULT_ROOT_ID,
      ...resolved,
      resolution,
      history,
      queue,
      queuedMatches: selected.length,
    },
  };
}
