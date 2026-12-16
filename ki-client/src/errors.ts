/**
 * 客户端错误码（与服务的 `OPEN_API_*` 分开：那一层是服务端契约，这一层是本工具自己的判定）。
 *
 * 约定：**code 给程序分支，message 给人看，hint 给出路**。
 * 任何 fail-loud 的判定都必须同时给 hint，否则用户只知道"失败了"。
 */

export type ClientErrorCode =
  /** `--remote` / `KI_REMOTE` 指的名字不在配置里 */
  | 'UNKNOWN_REMOTE'
  /** 配了多个源，但这次没指定用哪个（本工具刻意不设默认源） */
  | 'NO_REMOTE_SPECIFIED'
  /** 连不上、超时、DNS 失败等传输层问题 */
  | 'REMOTE_UNREACHABLE'
  /** 该源没有可用 token（配置里没有，环境变量也没有） */
  | 'TOKEN_MISSING'
  /** 服务端契约版本过低（或字段缺失视为 0），缺少本命令需要的能力 */
  | 'CONTRACT_TOO_OLD'
  /** 配置文件解析失败 / 形状不合法 / 权限异常 */
  | 'CONFIG_INVALID'
  /** 服务端返回了非 2xx 且无法归类 */
  | 'SERVER_ERROR'
  /** 落盘时目标已存在且没给 --overwrite */
  | 'FILE_EXISTS'
  /** 本地 git 仓库读取失败（非仓库 / detached HEAD / 无 origin / 命令失败等） */
  | 'GIT_ERROR'
  /** 命令行用法错误 */
  | 'USAGE';

export class ClientError extends Error {
  readonly code: ClientErrorCode;
  readonly hint?: string;
  /**
   * 服务端返回的 `OPEN_API_*` 码（本地判定错误为 undefined）。
   *
   * 为什么单独立字段而不是塞进 message：契约要求「程序按 code 分支、不匹配文案」。
   * 例如 `events` 查一个不存在的事件时，要能区分 `OPEN_API_EVENT_NOT_FOUND`（打印可用清单）
   * 与别的 404（直接失败），不能靠 `message.includes(...)`。
   */
  readonly serverCode?: string;
  /**
   * 服务端错误响应里除 `ok` / `code` / `error` / `hint` 之外的附加字段。
   *
   * 典型是事件不存在时的 `available`（可用事件清单）——它本身就是要给用户看的出路。
   */
  readonly details?: Record<string, unknown>;

  constructor(
    code: ClientErrorCode,
    message: string,
    hint?: string,
    extra?: { serverCode?: string; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
    if (hint !== undefined) this.hint = hint;
    if (extra?.serverCode !== undefined) this.serverCode = extra.serverCode;
    if (extra?.details !== undefined) this.details = extra.details;
  }
}

/** 统一出口：把 ClientError 渲染成 `错误码 + 文案 + 出路`，其他异常原样抛给上层兜底 */
export function formatError(err: unknown): string {
  if (err instanceof ClientError) {
    const lines = [`错误 ${err.code}：${err.message}`];
    if (err.hint) lines.push(`出路：${err.hint}`);
    return lines.join('\n');
  }
  return `未预期错误：${(err as Error)?.message ?? String(err)}`;
}
