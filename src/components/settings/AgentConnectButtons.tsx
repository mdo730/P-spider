import { CopyOutlined, DownOutlined } from '@ant-design/icons';
import { App, Button, Dropdown } from 'antd';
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
    <Dropdown
      trigger={['click']}
      disabled={Boolean(pending)}
      menu={{
        items: agentClients.map((client) => ({
          key: client,
          label: '复制给 ' + client,
          onClick: () => void copy(client),
        })),
      }}
    >
      <Button size="small" icon={<CopyOutlined />} loading={Boolean(pending)}>
        复制 MCP 接入指令 <DownOutlined />
      </Button>
    </Dropdown>
  );
}
