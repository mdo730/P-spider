import { LoadingOutlined, SendOutlined } from '@ant-design/icons';
import { App } from 'antd';
import React, { useRef, useState } from 'react';
import type { SnapshotTarget } from '../services/agent-snapshot';
import {
  createAgentSnapshot,
  formatAgentSnapshot,
  writeAgentSnapshot,
} from '../services/agent-snapshot';
import { useSettingsStore } from '../stores/settings';
import { copyTextToClipboard } from '../utils/clipboard';

interface Props {
  page: { id: string; name: string };
  target: React.RefObject<SnapshotTarget | null>;
}

export const AgentSnapshotButton: React.FC<Props> = ({ page, target }) => {
  const { message } = App.useApp();
  const directory = useSettingsStore((state) => state.agentSnapshot?.directory);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const label = directory ? '发送页面快照给智能体' : '复制页面快照给智能体';

  const send = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      const snapshot = createAgentSnapshot(page, target.current ?? undefined);
      if (directory) {
        try {
          await writeAgentSnapshot(directory, snapshot);
          message.success('快照已写入智能体收件目录');
          return;
        } catch {
          await copyTextToClipboard(formatAgentSnapshot(snapshot));
          message.warning('收件目录不可用，快照已复制');
          return;
        }
      }
      await copyTextToClipboard(formatAgentSnapshot(snapshot));
      message.success('快照已复制，可粘贴给智能体');
    } catch {
      message.error('无法交接快照，请检查收件目录或剪贴板权限');
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      title={label}
      data-guide="agent-snapshot"
      aria-label={label}
      disabled={busy}
      onClick={() => void send()}
      className="fixed top-4 right-16 z-[1001] flex h-9 w-9 items-center justify-center rounded-full border-[1px] border-app-border-2 bg-app-surface text-app-text-4 shadow-sm transition-colors hover:border-ant-color-primary hover:text-ant-color-primary disabled:cursor-wait"
    >
      {busy ? <LoadingOutlined /> : <SendOutlined />}
    </button>
  );
};
