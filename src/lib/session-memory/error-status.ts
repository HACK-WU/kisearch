/**
 * 会话记忆错误码归类（Web `/api/session-memory/*` 与 `/open/v1/session/*` 共用同一张表）。
 * 取码优先 `err.code`，其次 `err.message`（会话记忆内部多数抛 `Error('CODE')`）。
 */
export function sessionMemoryErrorCode(err: unknown): string {
  const e = err as { code?: unknown; message?: unknown } | undefined;
  if (typeof e?.code === 'string' && e.code) return e.code;
  if (typeof e?.message === 'string' && e.message) return e.message;
  return String(err);
}

export function sessionMemoryHttpStatus(code: string): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'INVALID_SCOPE':
    case 'EMPTY_SCOPE':
    case 'INVALID_TEMPLATE':
    case 'MISSING_INPUT':
    case 'INVALID_STEP':
    case 'UNKNOWN_VERSION':
    case 'INVALID_MEMORY':
    case 'MEMORY_VALIDATION':
    case 'SESSION_CONSENT_INVALID':
    case 'SESSION_TOKEN_REQUIRED':
    case 'INVALID_TIMEOUT':
      return 400;
    case 'FORBIDDEN_SCOPE':
    case 'TOKEN_FORBIDDEN':
    case 'SESSION_DENIED':
    case 'SESSION_NOT_AUTHORIZED':
    case 'SCOPE_READONLY':
    case 'OPS_WRITE_REQUIRED':
    case 'VIEW_NOT_WRITABLE':
      return 403;
    case 'TOKEN_NOT_FOUND':
    case 'UNKNOWN_THREAD':
    case 'UNKNOWN_MEMORY':
    case 'SESSION_SCOPE_MISSING':
    case 'MEMORY_NOT_FOUND':
      return 404;
    case 'PROMPT_CONFLICT':
    case 'SETTINGS_CONFLICT':
    case 'MEMORY_CONFLICT':
    case 'THREAD_CONFLICT':
    case 'INACTIVE_MEMORY':
    case 'IMMUTABLE_MEMORY':
    case 'SESSION_CONSENT_REQUIRED':
    case 'SESSION_LINK_FAILED':
    case 'SESSION_CWD_UNMAPPED':
    case 'SCOPE_OPERATION_BUSY':
      return 409;
    default:
      return 500;
  }
}
