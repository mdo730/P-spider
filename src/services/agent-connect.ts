import { fs, path } from '@tauri-apps/api';
import { nanoid } from 'nanoid';
import { useSettingsStore } from '../stores/settings';
import { copyTextToClipboard } from '../utils/clipboard';

export const agentClients = ['Codex', 'OpenCode', 'DSH'] as const;
export type AgentClient = (typeof agentClients)[number];

async function installScript(
  directory: string,
  name: string,
  contents: string,
) {
  const destination = await path.join(directory, name);
  if ((await fs.readTextFile(destination).catch(() => undefined)) === contents)
    return destination;
  const temporary = `${destination}.${nanoid(8)}.tmp`;
  try {
    await fs.writeTextFile(temporary, contents);
    await fs.renameFile(temporary, destination);
  } catch (error) {
    await fs.removeFile(temporary).catch(() => undefined);
    throw error;
  }
  return destination;
}

export function formatAgentSetup(
  client: AgentClient,
  entry: string,
  directory: string,
) {
  const args = JSON.stringify([entry, directory]);
  const clientSetup: Record<AgentClient, string> = {
    Codex: [
      '按当前 Codex 版本配置本机 stdio MCP。优先用 codex mcp add，或将下面的单个条目合并进本机 Codex 的 config.toml。command 请填实际可运行的 Node.js 路径。',
      '```toml',
      '[mcp_servers.p-spider]',
      'command = "node"',
      `args = ${args}`,
      '```',
      '用 codex mcp get p-spider 或客户端 MCP 列表核对配置。更新 P-Spider 后，先打开新版 P-Spider。如果当前 Codex 会话仍显示旧工具，重新连接 MCP，或重启 Codex 后新开会话。',
    ].join('\n'),
    OpenCode: [
      '按已安装的 OpenCode 版本添加本机 MCP。若支持 opencode mcp add，可用它将 Node.js 命令及以下两项参数保存到用户配置。也可以将条目合并进现有配置：新版本使用 mcp.servers，旧版本使用 mcp。',
      '```json',
      JSON.stringify(
        { 'p-spider': { type: 'local', command: ['node', entry, directory] } },
        null,
        2,
      ),
      '```',
      '用 opencode mcp list 或客户端 MCP 列表核对，提示我何时需要重新加载 OpenCode。',
    ].join('\n'),
    DSH: [
      '按当前 DeepSeek Harness 的本机配置方式添加这个 stdio 服务。若当前版本通过 Cordis 启动，合并到我正在使用的本机 DSH 配置层，例如该 profile 的 cordis.patch.yml。只新增或更新 p-spider 这一项。',
      '```yaml',
      '- insert:',
      '    - id: p-spider-mcp',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: p-spider',
      '        transport: stdio',
      '        command: node',
      `        args: ${args}`,
      '```',
      '如果当前 DSH 版本通过设置管理 stdio 服务，使用同名服务和相同命令、参数。用当前客户端支持的 MCP 检查方式核对，提示我何时需要重新加载 DSH。',
    ].join('\n'),
  };

  return [
    `请帮我在这台运行 P-Spider 的电脑上，把 P-Spider 的本地 MCP 接到当前的 ${client}。我授权你新增或更新当前客户端的 p-spider MCP 配置，保留其他配置。`,
    '请直接完成配置和核对。先检查本机可用的 Node.js，可用时优先使用其绝对路径。这个服务需要 Node.js 20 或更新版本。如果你没有本机配置权限，或者找不到可用的 Node.js，请告诉我具体缺什么。',
    clientSetup[client],
    '上面的两个参数依次是 MCP 脚本绝对路径和 P-Spider 收件目录。把它们作为独立的参数值传递，确保中文或空格路径能正常使用。',
    '若当前会话已经加载了工具，请调用 get_mcp_runtime_info 查看客户端实际加载的 MCP 版本和工具列表，再调用 get_app_guide 查看说明书。此版应显示 MCP 1.3.0 或更新版本。实时读取和操作由 P-Spider 的「设置 → 常规 → 智能体」控制，请保留现有权限。',
  ].join('\n\n');
}

async function installAgentRuntime(runtime: string) {
  const [server, tools, guide] = await Promise.all([
    import('../../scripts/agent-mcp.mjs?raw'),
    import('../../scripts/agent-mcp-tools.mjs?raw'),
    import('../../scripts/agent-mcp-guide.mjs?raw'),
  ]);
  await fs.createDir(runtime, { recursive: true });
  await installScript(runtime, 'agent-mcp-guide.mjs', guide.default);
  await installScript(runtime, 'agent-mcp-tools.mjs', tools.default);
  return installScript(runtime, 'agent-mcp.mjs', server.default);
}

export async function refreshInstalledAgentRuntime() {
  const runtime = await path.join(await path.appDataDir(), 'agent-mcp');
  if (await fs.exists(await path.join(runtime, 'agent-mcp.mjs')))
    await installAgentRuntime(runtime);
}

export async function copyAgentSetup(client: AgentClient) {
  const appData = await path.appDataDir();
  const runtime = await path.join(appData, 'agent-mcp');
  const entry = await installAgentRuntime(runtime);

  let directory = useSettingsStore.getState().agentSnapshot?.directory;
  if (!directory) {
    const fallback = await path.join(appData, 'agent-inbox');
    await fs.createDir(fallback, { recursive: true });
    const settings = useSettingsStore.getState();
    directory = settings.agentSnapshot?.directory || fallback;
    if (!settings.agentSnapshot?.directory) {
      settings.update({
        ...settings,
        agentSnapshot: { directory },
      });
    }
  }
  // The stdio process verifies that the directory already exists before it can answer initialize.
  await fs.readDir(directory);
  await copyTextToClipboard(formatAgentSetup(client, entry, directory));
}
