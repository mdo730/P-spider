import { create } from 'zustand';
import type { ImageMemorySource } from '../services/agent-tasks';

interface AgentImageStore {
  source: ImageMemorySource | null;
  open: (source: ImageMemorySource) => void;
  close: () => void;
}

export const useAgentImageStore = create<AgentImageStore>((set) => ({
  source: null,
  open: (source) => set({ source }),
  close: () => set({ source: null }),
}));
