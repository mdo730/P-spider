import { CopyOutlined } from '@ant-design/icons';
import { App, Button } from 'antd';
import { useRef, useState } from 'react';
import { agentClients, copyAgentSetup } from '../../services/agent-connect';
import type { AgentClient } from '../../services/agent-connect';

export function AgentConnectButtons() {
  const { message } = App.useApp();
  const inFlight = useRef(false);
  const [pending, setPending] = useState<AgentClient>();

  const copy = async (client: AgentClient) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(client);
    try {
      await copyAgentSetup(client);
      message.success(`接入指令已复制，粘贴到 ${client} 对话发送即可`);
    } catch {
      message.error('无法准备接入指令。请在桌面版检查收件目录和剪贴板权限。');
    } finally {
      inFlight.current = false;
      setPending(undefined);
    }
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-2">
        {agentClients.map((client) => (
          <Button
            key={client}
            size="small"
            icon={<CopyOutlined />}
            loading={pending === client}
            disabled={Boolean(pending) && pending !== client}
            onClick={() => void copy(client)}
          >
            复制给 {client}
          </Button>
        ))}
      </div>
      <p className="text-xs text-app-text-4">
        把接入指令粘贴到智能体的本机对话，让它帮你完成配置。
      </p>
    </div>
  );
}
