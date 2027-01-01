import { invoke, path } from "@tauri-apps/api";
import { nanoid } from "nanoid";
import MediaType from "../enums/MediaType";
import type { PlatformSource } from "../platforms";
import { confirmationFailure } from "./agent-confirmation";
import { useDownloadStore } from "../stores/download";
import { normalizePath } from "../stores/download-history";
import {
  DEFAULT_ROOT_ID,
  resolveRootPath,
  useLibraryRootsStore,
} from "../stores/library-roots";
import { useSettingsStore } from "../stores/settings";
import { probeTwitterAccount } from "../twitter/api";
import type { TwitterAccountProbe } from "../twitter/api";
import { aria2, AriaStatus } from "../utils/aria2";
import { resolveVariables } from "../utils/file-name-template";
import { invalidateLibraryVisualCache } from "./library-visual";
import { invalidateTraceCache } from "../utils/library/trace";
import {
  agentLibraryPermission,
  authorHistory,
  authorNameAliases,
  authorNameKey,
  getNativeFolders,
  onAgentLibraryChanged,
  scanAuthors,
  suggestDuplicates,
} from "./agent-library";
import type { AuthorHistory, LibraryArgs } from "./agent-library";
import type { ActionContext, ActionResult } from "./agent-live-actions";
import { routedDownloadDir, withoutDownloadWrites } from "./download-routing";
import { lookupUserFolderName } from "./user-folders";

interface Folder {
  rootId: string;
  name: string;
  root: string;
  history: AuthorHistory[];
}

interface MergeSummary {
  token: string;
  fileCount: number;
  renamedCount: number;
  identicalCount: number;
  bytesToCopy: number;
  examples: {
    from: string;
    to: string;
    disposition: "identical" | "rename" | "copy";
  }[];
}

interface Decision {
  kind: "account_replacement" | "migration" | "manual";
  explanation: string;
  source: Folder;
  target: Folder;
  probes?: TwitterAccountProbe[][];
  needsSharedFile?: boolean;
}

interface Plan extends Decision {
  summary: MergeSummary;
  expires: number;
}

interface Applied {
  removedSource: boolean;
  remainingFiles: number;
  warnings: string[];
}

const plans = new Map<string, Plan>();
const applying = new Set<string>();
const nonAuthorNames = new Set(["fig-memo", "moeyo", "hpoi", "p-spider-wd14"]);
const norm = (value: string) => normalizePath(value).replace(/\\+$/, "");
const pathIn = (parent: string, child: string) =>
  norm(child) === norm(parent) || norm(child).startsWith(`${norm(parent)}\\`);

async function readFolder(
  rootId: string | undefined,
  name: string | undefined,
): Promise<Folder> {
  if (!rootId || !name || nonAuthorNames.has(name.toLowerCase()))
    throw new Error("请从本地库清单中选择作者目录。");
  const root = resolveRootPath(rootId);
  if (
    !root ||
    !(await getNativeFolders(root)).some((folder) => folder.name === name)
  )
    throw new Error("作者目录已不存在，或不属于已配置的库根。");
  const history = await authorHistory(root, [name], true, true);
  return {
    rootId,
    root,
    name,
    history: Object.prototype.hasOwnProperty.call(history, name)
      ? history[name]
      : [],
  };
}

function identityKeys(folder: Folder) {
  return folder.history
    .map((entry) => [
      entry.platform,
      entry.userId,
      [...entry.usernames].sort().map((name) => name.toLowerCase()),
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function matchName(a: string[], b: string[]) {
  const keys = new Set(
    a
      .map(authorNameKey)
      .filter((name) =>
        /[\p{Script=Han}\p{Script=Hiragana}]/u.test(name)
          ? name.length >= 2
          : name.length >= 4,
      ),
  );
  return b.some((name) => keys.has(authorNameKey(name)));
}

async function boundToCurrentFolder(folder: Folder, account: AuthorHistory) {
  if (folder.rootId !== DEFAULT_ROOT_ID || !account.userId) return false;
  if (!["twitter", "pixiv"].includes(account.platform)) return false;
  const source = account.platform as PlatformSource;
  const ids = { id: account.userId, username: account.usernames[0] ?? "" };
  const pinned = await lookupUserFolderName(source, ids);
  const template = useSettingsStore.getState().download.dirTemplate ?? "";
  // Only infer the top folder when its template is entirely account based.
  const first = template.split(/[\\/]/)[0];
  if (
    !first ||
    !pinned ||
    !/%USER_(?:NAME|SCREEN_NAME)(?:,[^%]*)?%/i.test(first) ||
    first.replace(/%USER_(?:NAME|SCREEN_NAME)(?:,[^%]*)?%/gi, "").includes("%")
  ) {
    return false;
  }
  const specified = resolveVariables(first, {
    post: {
      id: "",
      creator: { ...ids, name: pinned, avatar: "" },
      medias: [],
      tags: [],
      links: [],
    },
    media: { id: "", type: MediaType.Photo },
  });
  const usual = await path.join(folder.root, specified);
  const actual = await routedDownloadDir(folder.root, usual, source, ids);
  return norm(actual) === norm(await path.join(folder.root, folder.name));
}

async function probe(account: AuthorHistory): Promise<TwitterAccountProbe[]> {
  if (account.usernames.length > 4) {
    return [
      {
        state: "unknown",
        detail: "记录包含过多历史用户名，需要用户核对账号身份。",
        username: "",
      },
    ];
  }
  const results: TwitterAccountProbe[] = [];
  const handles = new Set(account.usernames.map((name) => name.toLowerCase()));
  for (const handle of handles) {
    const result = await probeTwitterAccount(handle, account.userId);
    results.push(result);
    if (result.state === "present") break;
  }
  return results;
}

function accountState(probes: TwitterAccountProbe[]) {
  if (probes.some((result) => result.state === "present")) return "present";
  if (probes.length && probes.every((result) => result.state === "absent"))
    return "absent";
  return "unknown";
}

function report(folder: Folder) {
  return {
    rootId: folder.rootId,
    folderName: folder.name,
    accountCount: folder.history.length,
    accounts: folder.history.slice(0, 10).map((entry) => ({
      ...entry,
      usernames: entry.usernames.slice(0, 8),
      displayNames: entry.displayNames.slice(0, 8),
    })),
  };
}

async function decide(
  a: Folder,
  b: Folder,
  mode: LibraryArgs["mode"],
): Promise<
  Decision | { explanation: string; probes?: TwitterAccountProbe[][] }
> {
  if (mode === "manual") {
    return {
      kind: "manual",
      explanation: "使用用户指定的合并方向，执行前由 P-Spider 确认。",
      source: a,
      target: b,
    };
  }
  const [left] = a.history;
  const [right] = b.history;
  if (
    a.history.length !== 1 ||
    b.history.length !== 1 ||
    !left?.userId ||
    !right?.userId
  ) {
    if (mode === "migration") {
      // A copied archive may have no download records under its new path.
      // Require a matching name and a shared file in addition to target use.
      const [legacy, current] = a.history.length === 0 ? [a, b] : [b, a];
      const [account] = current.history;
      if (
        legacy.history.length === 0 &&
        current.history.length === 1 &&
        account.userId &&
        current.rootId === DEFAULT_ROOT_ID &&
        (account.lastLocalDownloadAt ||
          (await boundToCurrentFolder(current, account))) &&
        matchName(
          [legacy.name, ...authorNameAliases(legacy.name)],
          [current.name, ...authorNameAliases(current.name)],
        )
      ) {
        return {
          kind: "migration",
          source: legacy,
          target: current,
          needsSharedFile: true,
          explanation:
            "目录名吻合，目标有本机下载使用证据，且在两个目录的相同路径核对到内容一致的文件。",
        };
      }
    }
    return {
      explanation:
        "下载记录不足，或目录关联多个账号。请用户核对作者和目标目录。",
    };
  }
  const sameAccount =
    left.platform === right.platform && left.userId === right.userId;
  if (sameAccount) {
    const [leftBound, rightBound] = await Promise.all([
      boundToCurrentFolder(a, left),
      boundToCurrentFolder(b, right),
    ]);
    // A local download receipt is generated by this installation. Imported
    // timestamps are deliberately excluded from automatic decisions.
    const [leftLocal, rightLocal] = [
      Boolean(left.lastLocalDownloadAt),
      Boolean(right.lastLocalDownloadAt),
    ];
    const binding = leftBound !== rightBound ? (leftBound ? a : b) : undefined;
    const local = leftLocal !== rightLocal ? (leftLocal ? a : b) : undefined;
    const target =
      binding && local && binding !== local ? undefined : binding ?? local;
    if (target?.rootId === DEFAULT_ROOT_ID) {
      return {
        kind: "migration",
        source: target === a ? b : a,
        target,
        explanation: binding
          ? "两目录记录指向同一平台账号，目标命中本机现行下载目录绑定。"
          : "两目录记录指向同一平台账号，只有目标有本机记录的实际下载。",
      };
    }
    return {
      explanation:
        "两个目录属于同一账号，但现有绑定和本机下载记录未能唯一确定当前使用的目录。",
    };
  }
  if (left.platform !== "twitter" || right.platform !== "twitter")
    return {
      explanation:
        "两个目录属于不同账号，缺少可用于自动判断的 X 账号状态证据。",
    };
  const probes = [await probe(left), await probe(right)];
  const [leftState, rightState] = probes.map(accountState);
  if (leftState === "present" && rightState === "present")
    return {
      explanation: "两个历史账号仍有效。请用户决定是否合并并指定保留的目录。",
      probes,
    };
  if (leftState === "absent" && rightState === "absent")
    return {
      explanation:
        "两个历史账号均已不可用。请用户决定是否合并并指定保留的目录。",
      probes,
    };
  if (leftState === "unknown" || rightState === "unknown")
    return {
      explanation: "X 账号状态未能全部核验，请用户判断或稍后重试。",
      probes,
    };
  if (mode === "migration")
    return {
      explanation: "两个目录的历史账号 ID 不同，无法按同一账号迁移自动合并。",
      probes,
    };
  const folderNames = (folder: Folder) => [
    folder.name,
    ...authorNameAliases(folder.name),
  ];
  if (
    !matchName(left.displayNames, right.displayNames) ||
    !matchName(folderNames(a), folderNames(b))
  ) {
    return {
      explanation:
        "账号状态不同，但目录名和历史作者显示名未同时提供同一作者的佐证。",
      probes,
    };
  }
  const target = leftState === "present" ? a : b;
  return {
    kind: "account_replacement",
    source: target === a ? b : a,
    target,
    probes,
    explanation:
      "两目录的名称及历史作者显示名吻合，X 仅核验到一个仍有效的账号。",
  };
}

function nativeFolders({ source, target }: Decision) {
  return {
    root: source.root,
    name: source.name,
    targetRoot: target.root,
    targetName: target.name,
  };
}

function containsExistingDownloads(
  source: Folder,
  target: Folder,
  directories: string[],
) {
  return directories.some(
    (dir) =>
      pathIn(`${source.root}/${source.name}`, dir) ||
      pathIn(`${target.root}/${target.name}`, dir),
  );
}

async function hasDownloads(source: Folder, target: Folder) {
  const dirs = useDownloadStore
    .getState()
    .downloadTasks.filter(
      ({ status, gid }) =>
        !gid.startsWith("pending-") &&
        [AriaStatus.Active, AriaStatus.Waiting, AriaStatus.Paused].includes(
          status,
        ),
    )
    .map(({ dir }) => dir);
  if (containsExistingDownloads(source, target, dirs)) return true;
  if (!aria2.ready) return false;
  const active = (await aria2.invoke("aria2.tellActive", ["dir"])) as {
    dir: string;
  }[];
  if (
    containsExistingDownloads(
      source,
      target,
      active.map(({ dir }) => dir),
    )
  )
    return true;
  for (let offset = 0; ; offset += 256) {
    const queued = (await aria2.invoke("aria2.tellWaiting", offset, 256, [
      "dir",
    ])) as { dir: string }[];
    if (
      containsExistingDownloads(
        source,
        target,
        queued.map(({ dir }) => dir),
      )
    )
      return true;
    if (queued.length < 256) return false;
  }
}

async function checkDownloads(source: Folder, target: Folder) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      hasDownloads(source, target),
      new Promise<boolean>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("下载队列核查超时，请稍后重新执行合并。")),
          8_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function routePlatforms(...folders: Folder[]) {
  return [
    ...new Set(
      folders.flatMap(({ history }) =>
        history.map(({ platform }) => platform).filter(Boolean),
      ),
    ),
  ];
}

async function verifyDestination({ source, target }: Decision) {
  if (target.rootId !== DEFAULT_ROOT_ID)
    throw new Error("要保持后续下载落点，请选择当前默认下载库中的目标目录。");
  const defaultFolders = await getNativeFolders(target.root);
  if (
    norm(source.root) !== norm(target.root) &&
    source.name.toLowerCase() !== target.name.toLowerCase() &&
    defaultFolders.some(
      ({ name }) => name.toLowerCase() === source.name.toLowerCase(),
    )
  ) {
    throw new Error(
      "默认下载库中另有同名旧目录，无法安全建立旧名称的下载映射。",
    );
  }
  const targetPath = await path.join(target.root, target.name);
  const sourcePath = await path.join(target.root, source.name);
  const [platform] = routePlatforms(source, target);
  for (const dir of platform ? [sourcePath, targetPath] : []) {
    const current = await routedDownloadDir(
      target.root,
      dir,
      platform as PlatformSource,
    );
    if (norm(current) !== norm(dir) && norm(current) !== norm(targetPath))
      throw new Error("该目录已有指向其他作者目录的下载映射。");
    if (dir === targetPath && norm(current) !== norm(targetPath))
      throw new Error("目标目录已经转向其他目录，请重新选择目标。");
  }
  for (const entry of [...source.history, ...target.history]) {
    if (!entry.userId) continue;
    const current = await routedDownloadDir(
      target.root,
      sourcePath,
      entry.platform as PlatformSource,
      {
        id: entry.userId,
        username: entry.usernames[0] ?? "",
      },
    );
    if (
      ![sourcePath, targetPath].some(
        (allowed) => norm(current) === norm(allowed),
      )
    )
      throw new Error("现有账号映射指向第三个目录，请先由用户核对下载落点。");
  }
}

function routeAccounts({ source, target }: Decision) {
  // Mixed-author folders can be merged by the user, but a mixed history is
  // insufficient authority to change any of those accounts' download routing.
  const owners = [source, target].flatMap(({ history }) =>
    history.length === 1 ? history : [],
  );
  const unique = new Map<
    string,
    { platform: string; id: string; usernames: string[] }
  >();
  for (const { platform, userId, usernames } of owners) {
    if (!userId) continue;
    const key = `${platform}:${userId}`;
    const already = unique.get(key);
    const safeNames = usernames.filter(
      (name) =>
        !owners.some(
          (other) =>
            platform === other.platform &&
            userId !== other.userId &&
            other.usernames.some(
              (handle) => handle.toLowerCase() === name.toLowerCase(),
            ),
        ),
    );
    unique.set(key, {
      platform,
      id: userId,
      usernames: [
        ...new Set([
          ...(already?.usernames ?? []),
          ...safeNames.map((name) => name.toLowerCase()),
        ]),
      ],
    });
  }
  return [...unique.values()];
}

async function planMerge(
  args: LibraryArgs,
  context: ActionContext,
): Promise<ActionResult> {
  const [a, b] = await Promise.all([
    readFolder(args.rootId, args.folderName),
    readFolder(args.destinationRootId, args.destinationName),
  ]);
  if (norm(a.root) === norm(b.root) && a.name === b.name)
    return { status: "failed", message: "请选择两个不同的作者目录。" };
  const platforms = routePlatforms(a, b);
  if (platforms.length > 1)
    return {
      status: "done",
      data: {
        decision: "needs_user_choice",
        folders: [report(a), report(b)],
        platforms,
        explanation:
          "下载历史涉及多个平台。请按下载来源分别保留目录，核对并分开混合记录后再规划。",
      },
    };
  const decision = await decide(a, b, args.mode);
  if (!("kind" in decision))
    return {
      status: "done",
      data: {
        decision: "needs_user_choice",
        ...decision,
        folders: [report(a), report(b)],
      },
    };
  await verifyDestination(decision);
  const { token, ...details } = await invoke<MergeSummary>(
    "agent_library_merge_plan",
    {
      folders: nativeFolders(decision),
    },
  );
  if (decision.needsSharedFile && details.identicalCount === 0) {
    return {
      status: "done",
      data: {
        decision: "needs_user_choice",
        folders: [report(a), report(b)],
        explanation:
          "旧目录没有历史账号记录，文件核对也未发现同路径同内容的文件。请用户确认作者和目标目录。",
      },
    };
  }
  if (!context.active())
    return { status: "denied", message: "实时连接已关闭。" };
  const id = nanoid();
  const expires = Date.now() + 10 * 60_000;
  for (const [key, plan] of plans)
    if (plan.expires <= Date.now()) plans.delete(key);
  if (plans.size >= 20) plans.delete(plans.keys().next().value!);
  plans.set(id, { ...decision, expires, summary: { token, ...details } });
  return {
    status: "done",
    data: {
      planId: id,
      expiresAt: new Date(expires).toISOString(),
      decision: decision.kind,
      explanation: decision.explanation,
      probes: decision.probes,
      source: report(decision.source),
      target: report(decision.target),
      files: details,
      routes: routeAccounts(decision),
      routePlatform: platforms[0] ?? null,
      policy: {
        samePathSameContent:
          "保留目标副本，旧副本进入 Windows 回收站，历史仍可从目标路径查询。",
        samePathDifferentContent:
          "保留两个文件，为合入的文件分配「合并 N」后缀。",
        differentPaths: "保留原有目录结构及不同路径下的文件。",
        confirmationRequired:
          decision.kind === "manual" || agentLibraryPermission() === "confirm",
      },
    },
  };
}

async function applyMerge(
  args: LibraryArgs,
  context: ActionContext,
): Promise<ActionResult> {
  const permission = agentLibraryPermission();
  if (permission === "read")
    return { status: "denied", message: "本地库权限为只读。" };
  const id = args.planId ?? "";
  const conflict = (message: string) =>
    ({ status: "conflict", message, data: { planId: id } }) as const;
  const plan = plans.get(id);
  if (!plan || plan.expires <= Date.now())
    return conflict("合并方案不存在或已过期，请重新规划。");
  if (applying.has(id)) return conflict("该方案正在执行，请查询原操作状态。");
  applying.add(id);
  try {
    if (permission === "confirm" || plan.kind === "manual") {
      const files = plan.summary;
      const names = (folder: Folder) =>
        folder.history
          .slice(0, 4)
          .map(
            (entry) =>
              `${entry.platform} ${
                entry.usernames
                  .slice(0, 4)
                  .map((name) => "@" + name)
                  .join("、") || entry.userId
              }`,
          )
          .join("、") || "无已记录账号";
      const text =
        `将「${plan.source.name}」（${names(plan.source)}）合入「${plan.target.name}」（${names(plan.target)}）。` +
        ` ${plan.explanation} 共检查 ${files.fileCount} 个文件，${files.renamedCount} 个路径改名，` +
        `${files.identicalCount} 个旧副本进入回收站。后续下载使用保留目录。`;
      const refused = confirmationFailure(
        await context.confirm("合并作者目录", text),
      );
      if (refused) return refused;
    }
    await context.progress("running");
    const folders = await Promise.all([
      readFolder(plan.source.rootId, plan.source.name),
      readFolder(plan.target.rootId, plan.target.name),
    ]).catch(() => null);
    if (!folders) return conflict("库根或作者目录已变化，请重新规划。");
    const [source, target] = folders;
    if (
      [source, target].some((folder, i) => {
        const previous = [plan.source, plan.target][i];
        return (
          previous.root !== folder.root ||
          JSON.stringify(identityKeys(previous)) !==
            JSON.stringify(identityKeys(folder))
        );
      })
    )
      return conflict("库根或作者证据已变化，请重新规划。");
    if (plan.kind !== "manual") {
      const current = await decide(
        source,
        target,
        plan.kind === "migration" ? "migration" : "auto",
      );
      if (
        !("kind" in current) ||
        current.kind !== plan.kind ||
        current.target !== target
      )
        return conflict(`账号或下载证据已变化。 ${current.explanation}`);
    }
    await verifyDestination({ ...plan, source, target });
    const result = await withoutDownloadWrites(async () => {
      if (await checkDownloads(source, target))
        return conflict("目录内还有等待、暂停或正在写入的下载，请处理后重试。");
      if (
        !context.active() ||
        Date.now() >= plan.expires ||
        agentLibraryPermission() !== permission ||
        resolveRootPath(source.rootId) !== source.root ||
        resolveRootPath(target.rootId) !== target.root
      ) {
        return {
          status: "denied",
          message: "权限、连接或库路径已变化，请重新发起。",
        } as const;
      }
      const applied = await invoke<Applied | null>(
        "agent_library_merge_apply",
        {
          folders: nativeFolders(plan),
          token: plan.summary.token,
          accounts: routeAccounts(plan),
          platform: routePlatforms(source, target)[0] ?? "",
        },
      );
      return applied
        ? ({ status: "done", applied } as const)
        : conflict("文件或同名冲突已变化，请重新生成合并方案。");
    });
    if (!result)
      return conflict("有下载正在提交或整理任务正在运行，请稍后重试。");
    if (result.status !== "done") return result;
    plans.delete(id);
    invalidateTraceCache();
    invalidateLibraryVisualCache();
    const affected =
      source.rootId === target.rootId ? [target] : [source, target];
    onAgentLibraryChanged.emit({
      rootIds: affected.map(({ rootId }) => rootId),
      removed: result.applied.removedSource
        ? { rootId: source.rootId, folderName: source.name }
        : undefined,
    });
    let duplicateCheck: object;
    try {
      const roots = [
        DEFAULT_ROOT_ID,
        ...useLibraryRootsStore.getState().roots.map(({ id }) => id),
      ];
      const scans = await Promise.allSettled(
        roots.map((id) => scanAuthors(id, resolveRootPath(id))),
      );
      const scanned = scans.flatMap((scan) =>
        scan.status === "fulfilled" ? scan.value : [],
      );
      const remaining = suggestDuplicates(scanned).filter((group) =>
        group.folders.some(
          (folder) =>
            folder.rootId === target.rootId && folder.name === target.name,
        ),
      );
      duplicateCheck = {
        status: scans.some(({ status }) => status === "rejected")
          ? "incomplete"
          : "done",
        unavailableRootIds: roots.filter(
          (_, index) => scans[index].status === "rejected",
        ),
        relatedGroups: remaining.length,
        groups: remaining
          .slice(0, 5)
          .map((group) => ({ ...group, folders: group.folders.slice(0, 12) })),
      };
    } catch {
      duplicateCheck = {
        status: "failed",
        message: "合并已写入，自动复查失败。请重新查询重复作者。",
      };
    }
    const data = {
      ...result.applied,
      source: report(source),
      target: report(target),
      fileCount: plan.summary.fileCount,
      renamedCount: plan.summary.renamedCount,
      identicalCount: plan.summary.identicalCount,
      routes: routeAccounts(plan),
      duplicateCheck,
    };
    return result.applied.removedSource
      ? { status: "done", data }
      : {
          status: "failed",
          message: "合入文件和下载映射已保存，旧目录仍有内容或被占用。",
          data,
        };
  } finally {
    applying.delete(id);
  }
}

export async function handleAgentLibraryMerge(
  method: string,
  args: LibraryArgs,
  context: ActionContext,
) {
  if (method === "apply_library_author_merge") return applyMerge(args, context);
  await context.progress("running");
  return planMerge(args, context);
}
