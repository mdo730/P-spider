import { App, Input, Modal } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { hasImageTaskReceipt, sendImageMemory } from '../services/agent-tasks';
import { useAgentImageStore } from '../stores/agent-image';
import { useSettingsStore } from '../stores/settings';

export function AgentImageDialog() {
  const { message } = App.useApp();
  const source = useAgentImageStore((state) => state.source);
  const close = useAgentImageStore((state) => state.close);
  const directory = useSettingsStore((state) => state.agentSnapshot?.directory);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [delivery, setDelivery] = useState<{
    taskId: string;
    directory: string;
    read: boolean;
  }>();
  const inFlight = useRef(false);

  useEffect(() => setNote(''), [source]);

  useEffect(() => {
    if (!delivery || delivery.read || delivery.directory !== directory) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const start = Date.now();
    let reportedWait = false;
    const poll = async () => {
      const read = await hasImageTaskReceipt(
        delivery.directory,
        delivery.taskId,
      ).catch(() => false);
      if (cancelled) return;
      if (read) {
        setDelivery({ ...delivery, read: true });
        message.success('智能体已读取图片任务');
        return;
      }
      if (!reportedWait && Date.now() - start >= 15000) {
        reportedWait = true;
        message.info('图片任务仍在收件目录等待智能体读取');
      }
      timer = setTimeout(poll, reportedWait ? 10000 : 2000);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [delivery, directory, message]);

  const send = async () => {
    if (!source || !directory || !note.trim() || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    try {
      const { taskId, hasLocalCopy } = await sendImageMemory(
        directory,
        source,
        note,
      );
      setDelivery({ taskId, directory, read: false });
      message.info(
        hasLocalCopy
          ? '图片和想法已入队，等待智能体读取'
          : '图片链接和想法已入队，等待智能体读取',
      );
      close();
    } catch {
      message.error('发送失败，请检查图片或智能体收件目录');
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  return (
    <Modal
      title="把图片和想法交给智能体"
      open={Boolean(source)}
      okText="发送"
      okButtonProps={{ disabled: !directory || !note.trim() }}
      confirmLoading={sending}
      cancelButtonProps={{ disabled: sending }}
      closable={!sending}
      keyboard={!sending}
      maskClosable={!sending}
      onCancel={close}
      onOk={send}
    >
      {directory ? (
        <div className="space-y-2">
          <Input.TextArea
            aria-label="关于这张图片的想法"
            placeholder="例如：这张图的逆光适合做封面参考"
            value={note}
            onChange={(event) => setNote(event.target.value)}
            autoSize={{ minRows: 3, maxRows: 8 }}
            maxLength={4000}
            showCount
            disabled={sending}
          />
          {delivery?.directory === directory && (
            <p aria-live="polite" className="text-sm text-app-text-4">
              上次发送：{delivery.read ? '智能体已读取' : '等待智能体读取'}
            </p>
          )}
        </div>
      ) : (
        '请先在「设置 → 常规 → 智能体」选择收件目录。'
      )}
    </Modal>
  );
}
