import { codex, dsh } from './transport';
import { invoke } from '@tauri-apps/api';

export interface ModelChoice {
  model: string;
  effort: string;
}

export type DshProfile = 'acp' | 'ark';

export interface AssistantRequest {
  dshProfile?: DshProfile;
  choice?: ModelChoice;
  sessionId: string;
  text: string;
  signal: AbortSignal;
  mcp: boolean;
  onTool: (tool: string) => void;
  onText: (delta: string) => void;
}

export interface AssistantProvider {
  id: string;
  name: string;
  close: (sessionId: string) => void;
  run: (request: AssistantRequest) => Promise<void>;
}

export const clients: readonly AssistantProvider[] = [codex, dsh];

export async function detectClients(): Promise<string[] | null> {
  try {
    const found = await invoke<unknown>('detect_assistant_clients');
    return Array.isArray(found)
      ? found.filter((value) => typeof value === 'string')
      : null;
  } catch {
    return null;
  }
}
