import { nanoid } from 'nanoid';
import { useEffect, useRef, useState } from 'react';
import { useSettingsStore } from '../stores/settings';
import type { AssistantProvider, DshProfile, ModelChoice } from './providers';

interface Turn {
  question: string;
  answer: string;
  notice?: string;
  newContext?: boolean;
}

// The dock owns one in-memory conversation. Closing it only hides the view.
export function useAssistantSession(
  provider: AssistantProvider,
  choice: ModelChoice | undefined,
  dshProfile: DshProfile,
) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const access = useSettingsStore((s) => s.assistantAccess);
  const external = useSettingsStore((s) =>
    s.agentSnapshot?.allowLiveAccess ? s.agentSnapshot.directory : undefined,
  );
  const [tool, setTool] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const sessionId = useRef('');
  const active = useRef<AbortController | null>(null);

  const close = provider.close;
  useEffect(
    () => () => {
      const controller = active.current;
      active.current = null;
      controller?.abort();
      if (sessionId.current) close(sessionId.current);
      sessionId.current = '';
    },
    [close],
  );

  const update = (patch: (turn: Turn) => Turn) => {
    setTurns((prev) =>
      prev.length ? [...prev.slice(0, -1), patch(prev[prev.length - 1])] : prev,
    );
  };

  const stop = () => {
    if (!active.current) return;
    const controller = active.current;
    active.current = null;
    controller.abort();
    setTool('');
    close(sessionId.current);
    sessionId.current = '';
    setBusy(false);
    update((turn) => ({
      ...turn,
      notice: '已停止，下次发送将开启新会话。',
    }));
  };

  const reset = (keepDraft = false) => {
    stop();
    if (sessionId.current) close(sessionId.current);
    sessionId.current = '';
    setTurns([]);
    if (!keepDraft) setDraft('');
  };

  // Revoke the live session even if the dock is hidden.
  useEffect(() => {
    reset(true);
  }, [access, access ? external : undefined]);

  const submit = async () => {
    const text = draft.trim();
    if (
      !text ||
      access === undefined ||
      active.current ||
      (provider.id === 'codex' && !choice)
    )
      return;
    const controller = new AbortController();
    active.current = controller;
    const newContext = !sessionId.current && turns.length > 0;
    sessionId.current ||= nanoid();
    setBusy(true);
    setDraft('');
    setTurns((prev) => [...prev, { question: text, answer: '', newContext }]);
    try {
      await provider.run({
        sessionId: sessionId.current,
        text,
        mcp: access === true,
        onTool(name) {
          if (active.current === controller) setTool(name);
        },
        choice,
        dshProfile,
        signal: controller.signal,
        onText(delta) {
          if (active.current === controller) {
            update((turn) => ({ ...turn, answer: turn.answer + delta }));
          }
        },
      });
      if (active.current === controller) {
        update((turn) =>
          turn.answer ? turn : { ...turn, notice: '未收到回复' },
        );
      }
    } catch (error) {
      if (active.current === controller) {
        close(sessionId.current);
        sessionId.current = '';
        const notice =
          error instanceof Error
            ? error.message + ' 下次发送将开启新会话。'
            : '查询失败，请稍后重试。';
        update((turn) => ({ ...turn, notice }));
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setTool('');
        setBusy(false);
      }
    }
  };

  return {
    turns,
    draft,
    setDraft,
    busy,
    submit,
    stop,
    reset,
    tool,
  };
}
