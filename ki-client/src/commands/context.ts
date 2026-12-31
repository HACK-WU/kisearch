/**
 * `ki-client context` —— 取某个物理库的「启动注入上下文」（REQ-20261222-002 · S-04）
 *
 * 三种用法：
 *   · `context --scope <库>`            读上下文（`scope` 显式优先，不做 cwd 反查）
 *   · `context --cwd <路径>`            读上下文（缺省 = 当前目录；服务端按 targetDirs 精确匹配反查）
 *   · `context --cwd <路径> --set-scope <库>`     把路径写进映射（POST /open/v1/context/mapping）
 *   · `context --create-scope <新库>`             显式建库（POST /open/v1/context/scope；可与 --set-scope 同给）
 *
 * 输出契约（已拍板）：**默认 JSON**（给 Agent / hook 消费）；`--raw` 只输出 `block` 纯文本。
 * `--cwd` 未匹配（`unmatched: true`）：stdout 仍打印响应 JSON，stderr 打修复提示，退出码 1。
 */

import process from 'node:process';

import type { ParsedArgs } from '../args.js';
import { ClientError } from '../errors.js';
import { assertContextCapability, getJson, pingRemote, postJson } from '../http.js';
import type { ResolvedRemote } from '../remote.js';

export interface ContextReadResponse {
  sessionProtocol?: number;
  sessionDelivery?: number;
  sessionHosts?: string[];
  ok: boolean;
  scope?: string;
  source?: 'scope' | 'cwd';
  block?: string;
  views?: Array<{ view: string; members: string[] }>;
  sections?: { scope?: string; rules: string; links: string; resources: string; events: string; views: string };
  unmatched?: boolean;
  cwd?: string;
  conflict?: string[];
  available?: Array<{ scope: string; dir: string }>;
  hint?: string;
}

export interface ContextSections {
  /** 首部 scope 声明块（恒非空；旧服务端无该字段时为空串） */
  scope: string;
  rules: string;
  links: string;
  resources: string;
  events: string;
  views: string;
}

export type ContextFetchResult =
  | { kind: 'matched'; scope: string; block: string; sections: ContextSections; raw: ContextReadResponse }
  | { kind: 'unmatched'; raw: ContextReadResponse };

export interface FetchContextOptions {
  /** 单次 HTTP 请求超时（毫秒）；不传则不设置超时 */
  timeoutMs?: number;
  /** 是否做 tryPingCapability 预检；缺省 true（CLI 行为），Hook 传 false 单次直打端点 */
  precheck?: boolean;
}

/**
 * `/open/v1/context` 纯读函数（CLI `runContext` 与 Hook 共用）。
 *
 * 不打印任何 stdout/stderr：unmatched 以 `{ kind: 'unmatched', raw }` 返回（退出码由 CLI 外壳决定），
 * 网络/超时/HTTP 错误抛 `ClientError`（404 `OPEN_API_NOT_FOUND` 已映射为 `CONTRACT_TOO_OLD`）。
 */
export async function fetchContextPackage(
  remote: ResolvedRemote,
  query: { scope?: string; cwd?: string },
  opts?: FetchContextOptions,
): Promise<ContextFetchResult> {
  const scopeArg = query.scope?.trim() ?? '';
  const cwd = query.cwd?.trim() || process.cwd();
  const finalQuery: Record<string, string> = scopeArg ? { scope: scopeArg } : { cwd };

  if (opts?.precheck !== false) {
    const precheck = await tryPingCapability(remote, scopeArg || undefined, 'read');
    if (precheck === 'unsupported') {
      assertContextCapability({ contractVersion: 0, capabilities: { context: { read: false, mapping: false } } } as never, 'read', remote.name);
    }
  }

  let data: ContextReadResponse;
  try {
    data = await getJson<ContextReadResponse>(
      remote,
      '/open/v1/context',
      finalQuery,
      opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : undefined,
    );
  } catch (err) {
    throw mapContextCallError(err, remote.name, 'read');
  }

  if (data.unmatched) return { kind: 'unmatched', raw: data };
  const s = data.sections;
  return {
    kind: 'matched',
    scope: data.scope ?? scopeArg,
    block: data.block ?? '',
    sections: {
      scope: typeof s?.scope === 'string' ? s.scope : '',
      rules: typeof s?.rules === 'string' ? s.rules : '',
      links: typeof s?.links === 'string' ? s.links : '',
      resources: typeof s?.resources === 'string' ? s.resources : '',
      events: typeof s?.events === 'string' ? s.events : '',
      views: typeof s?.views === 'string' ? s.views : '',
    },
    raw: data,
  };
}

export async function runContext(args: ParsedArgs, remote: ResolvedRemote): Promise<number> {
  const scopeArg = args.string('scope')?.trim() ?? '';
  const cwdArg = args.string('cwd')?.trim() ?? '';
  const setScope = args.string('set-scope')?.trim() ?? '';
  const createScope = args.string('create-scope')?.trim() ?? '';
  const raw = args.bool('raw');

  const hasWrite = setScope.length > 0 || createScope.length > 0;

  // 能力位预检说明：`ping` 不带 --scope 时按 default 库判权（`ping.ts:37`），只授权了
  // 非 default 库的 Token 会让 ping 403 —— 所以 context 命令**不先 ping**，而是直接打
  // 对应端点，把「旧服务端 / 开关关闭」的 404 翻成 CONTRACT_TOO_OLD（与 ping 的 403 区分开）。
  // 若恰好也能 ping 通（Token 含 default 或 all）则用能力位给出更准确的提示。

  // ── 写路径：显式建库 / 上传映射（需可写 Token）──
  if (hasWrite) {
    const precheck = await tryPingCapability(remote, setScope || createScope, 'mapping');
    if (precheck === 'unsupported') {
      assertContextCapability({ contractVersion: 0, capabilities: { context: { read: false, mapping: false } } } as never, 'mapping', remote.name);
    }

    // 1) 先建库（若给了 --create-scope）
    if (createScope) {
      const created = await postScopeWithCompat(remote, createScope);
      console.log(JSON.stringify({ ...created, remote: remote.name }, null, 2));
    }

    // 2) 再写映射（若给了 --set-scope；cwd 缺省 = 当前目录）
    if (setScope) {
      const cwd = cwdArg || process.cwd();
      const saved = await postMappingWithCompat(remote, setScope, cwd);
      console.log(JSON.stringify({ ...saved, remote: remote.name }, null, 2));
    }

    return 0;
  }

  // ── 读路径：--scope 优先；否则 --cwd（缺省 = 当前目录）──
  const cwd = cwdArg || process.cwd();
  const result = await fetchContextPackage(remote, scopeArg ? { scope: scopeArg } : { cwd });

  if (result.kind === 'unmatched') {
    const data = result.raw;
    console.log(JSON.stringify({ ...data, remote: remote.name }, null, 2));
    const candidates = (data.available ?? []).map((a) => `${a.scope} → ${a.dir}`).join('\n  ');
    const lines = [
      `错误 SCOPE_UNRESOLVED：目录 ${data.cwd ?? cwd} 未匹配到任何库的映射`
        + (data.conflict?.length ? `（命中多个库：${data.conflict.join(', ')}，请检查映射冲突）` : ''),
      candidates ? `已配置映射：\n  ${candidates}` : '尚无已配置的映射。',
      data.hint ?? '可用 --set-scope <库> 上传映射，或用 --create-scope <新库> 新建',
    ];
    console.error(lines.join('\n'));
    return 1;
  }

  if (raw) {
    console.log(result.block);
    return 0;
  }
  console.log(JSON.stringify({ ...result.raw, remote: remote.name }, null, 2));
  return 0;
}


/**
 * 尽力做一次能力位预检（不把它当门槛）。
 *
 * 为什么不强制 ping：`ping` 不带 scope 时按 `default` 库判权（`ping.ts:37`），只授权了
 * 非 default 库的 Token 会让 ping 403 —— 那不是「服务端不支持」，不能据此拒绝。
 * 返回：
 *   · `'unsupported'` = ping 通且能力位明确为 false（服务端旧或开关关闭）
 *   · `'ok'`          = ping 通且能力位为 true
 *   · `'unknown'`     = ping 本身失败（权限/网络）→ 交给真实端点决定
 */
async function tryPingCapability(
  remote: ResolvedRemote,
  scope: string | undefined,
  need: 'read' | 'mapping',
): Promise<'ok' | 'unsupported' | 'unknown'> {
  try {
    const info = await pingRemote(remote, scope);
    return info.capabilities.context[need] ? 'ok' : 'unsupported';
  } catch {
    return 'unknown';
  }
}

/** 把「旧服务端 / 开关关闭」的 404 翻成 CONTRACT_TOO_OLD（与「库不存在」「路由写错」区分开） */
function mapContextCallError(err: unknown, remoteName: string, need: 'read' | 'mapping'): unknown {
  if (err instanceof ClientError && err.serverCode === 'OPEN_API_NOT_FOUND') {
    const what = need === 'read' ? '读取上下文' : '上传映射 / 建库';
    return new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remoteName}" 的服务端不支持${what}（缺少 /open/v1/context${need === 'mapping' ? '/*' : ''} 或对应开关已关闭）`,
      need === 'read'
        ? '升级 ki 服务端到包含 GET /open/v1/context 的版本，并确认 downloadApi 开启'
        : '升级 ki 服务端到包含 POST /open/v1/context/mapping 与 /context/scope 的版本，并确认 uploadApi 开启',
    );
  }
  return err;
}

async function postMappingWithCompat(
  remote: ResolvedRemote,
  scope: string,
  cwd: string,
): Promise<{ ok: boolean; scope?: string; cwd?: string; previous?: string }> {
  try {
    return await postJson<{ ok: boolean; scope?: string; cwd?: string; previous?: string }>(
      remote,
      '/open/v1/context/mapping',
      { scope, cwd },
    );
  } catch (err) {
    throw mapContextCallError(err, remote.name, 'mapping');
  }
}

async function postScopeWithCompat(
  remote: ResolvedRemote,
  scope: string,
): Promise<{ ok: boolean; scope?: string; created?: boolean }> {
  try {
    return await postJson<{ ok: boolean; scope?: string; created?: boolean }>(
      remote,
      '/open/v1/context/scope',
      { scope },
    );
  } catch (err) {
    throw mapContextCallError(err, remote.name, 'mapping');
  }
}
