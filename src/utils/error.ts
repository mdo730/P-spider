/** 从 unknown 类型的错误中安全提取 message */
export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return String(err);
}

/**
 * 写日志用：把错误展开成可序列化的对象。
 * `Error` 的 message/name 是不可枚举属性，直接 `JSON.stringify(err)` 会得到 `{}`，
 * 导致日志里完全看不出失败原因（订阅检查曾经就这样被吞掉）。
 */
export function errorInfo(err: unknown): {
  name: string;
  message: string;
  stack?: string;
} {
  if (err instanceof Error) {
    const info: { name: string; message: string; stack?: string } = {
      name: err.name || 'Error',
      message: err.message || String(err),
    };
    const frame = err.stack?.split('\n')[1]?.trim();
    if (frame) info.stack = frame;
    return info;
  }
  if (typeof err === 'string') return { name: 'string', message: err };
  try {
    return { name: typeof err, message: JSON.stringify(err) };
  } catch {
    return { name: typeof err, message: String(err) };
  }
}
