export interface PendingAgentConfirmation {
  id: string;
  title: string;
  expiresAt: number;
}

export interface ConfirmationFailure {
  status: "denied" | "timed_out";
  message: string;
  data: {
    reason: "user_declined" | "confirmation_timeout" | "connection_closed";
  };
}

export function confirmationFailure(result: boolean | ConfirmationFailure) {
  if (result === true) return undefined;
  return (
    result || {
      status: "denied" as const,
      message: "用户取消了此次操作。",
      data: { reason: "user_declined" as const },
    }
  );
}
