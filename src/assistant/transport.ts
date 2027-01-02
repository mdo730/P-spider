import { invoke } from '@tauri-apps/api';
import { appWindow } from '@tauri-apps/api/window';
import { nanoid } from 'nanoid';
import type { AssistantProvider } from './providers';

function provider(id: 'codex' | 'dsh', name: string): AssistantProvider {
  return {
    id,
    name,
    close(sessionId) {
      void invoke('assistant_close', { sessionId }).catch(() => undefined);
    },
    async run({
      sessionId,
      text,
      signal,
      onText,
      onTool,
      mcp,
      choice,
      dshProfile,
    }) {
      if (id === 'codex' && !choice)
        throw new Error('请先选择模型和推理强度。');
      const requestId = nanoid();
      let streamed = '';
      const unlisten = await appWindow.listen<string | { tool: string }>(
        'assistant-delta-' + requestId,
        ({ payload }) => {
          if (signal.aborted) return;
          if (typeof payload !== 'string') {
            onTool(payload.tool);
            return;
          }
          streamed += payload;
          onText(payload);
        },
      );
      try {
        if (signal.aborted) return;
        const answer = await invoke<string>('assistant_send', {
          sessionId,
          requestId,
          provider: id,
          choice: id === 'codex' ? choice : null,
          dshProfile: id === 'dsh' ? dshProfile : null,
          text,
          mcp,
        });
        // The command result can arrive before the final webview event.
        if (answer.length > streamed.length && answer.startsWith(streamed))
          onText(answer.slice(streamed.length));
      } catch (err) {
        // Only display the backend's short, fixed messages. Never surface raw RPC data.
        const safe =
          typeof err === 'string' &&
          err.length < 80 &&
          /^(DSH |P-Spider MCP |Codex |当前 Codex|请先在本机|未找到 Codex|无法启动 Codex|请输入不超过)/.test(
            err,
          );
        throw new Error(safe ? err : name + ' 连接失败，请检查本机客户端。');
      } finally {
        unlisten();
      }
    },
  };
}
export const codex = provider('codex', 'Codex');
export const dsh = provider('dsh', 'DSH');
