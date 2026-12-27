import { invoke } from "@tauri-apps/api";
import type { PlatformCreator, PlatformSource } from "../platforms";

let writes = 0;
let finished: Promise<void> | undefined;

export async function withDownloadWrite<T>(run: () => Promise<T>): Promise<T> {
  while (finished) await finished;
  writes++;
  try {
    return await run();
  } finally {
    writes--;
  }
}

export async function withoutDownloadWrites<T>(
  run: () => Promise<T>,
): Promise<T | undefined> {
  if (writes || finished) return undefined;
  let release!: () => void;
  finished = new Promise((resolve) => {
    release = resolve;
  });
  try {
    return await run();
  } finally {
    finished = undefined;
    release();
  }
}

export function routedDownloadDir(
  root: string,
  dir: string,
  platform: PlatformSource,
  creator?: Pick<PlatformCreator, "id" | "username">,
): Promise<string> {
  if (!root || !("__TAURI__" in window || "__TAURI_INTERNALS__" in window))
    return Promise.resolve(dir);
  return invoke("agent_library_download_dir", {
    root,
    dir,
    platform,
    id: creator?.id ?? "",
    username: creator?.username ?? "",
  });
}
