/**
 * 通用 Hook 三阶段欠账闭环引擎（由 HostHookAdapter 驱动；core 不含具体宿主名称/事件键）。
 *
 * 铁律：
 * - 永不抛出异常、永不写 stderr，返回值恒为单一合法 JSON 字符串；
 * - 网络 HTTP 请求一律在文件锁外执行；欠账清除用标记 token 比对（慢请求绝不清掉新压缩的欠账）。
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

import { readConfig, resolveConfigPath } from '../../config.js';
import { resolveRemote } from '../../remote.js';
import { fetchContextPackage } from '../../commands/context.js';
import { buildContextForBudget, DEFAULT_HOOK_MAX_BYTES, stringifyHookJson, stripBom } from './format.js';
import { appendHookLog } from './log.js';
import { readJsonFile, sessionStateFileName } from './paths.js';
import {
  markSessionDebt,
  peekSessionDebt,
  readDebtToken,
  removeDebtMarker,
  withSessionState,
  writeDebtMarkerToken,
  type HookLastRunInfo,
  type HookSessionState,
} from './state.js';
import type { HostHookAdapter, HookStage } from './types.js';

const DUPLICATE_START_MS = 2000;
const DEFAULT_REQUEST_TIMEOUT_MS = 3000;
const MAX_REQUEST_TIMEOUT_MS = 6000;

export interface InstallConfigFile {
  remote?: string;
  maxBytes?: number;
  timeoutMs?: number;
  mode?: 'plugin' | 'settings';
  /** Stop 受控续跑开关（false = 关闭；缺省/true = 允许；也可用环境变量 KI_HOOK_STOP_CONTINUE=0 关闭） */
  stopContinue?: boolean;
}

export function installConfigPath(agentHome: string): string {
  return path.join(agentHome, 'install.json');
}

export function readInstallConfig(agentHome: string): InstallConfigFile {
  const data = readJsonFile<InstallConfigFile>(installConfigPath(agentHome));
  if (!data || typeof data !== 'object') return {};
  return {
    ...(typeof data.remote === 'string' && data.remote.trim() ? { remote: data.remote.trim() } : {}),
    ...(typeof data.maxBytes === 'number' && data.maxBytes > 0 ? { maxBytes: Math.floor(data.maxBytes) } : {}),
    ...(typeof data.timeoutMs === 'number' && data.timeoutMs >= 50
      ? { timeoutMs: Math.min(MAX_REQUEST_TIMEOUT_MS, Math.floor(data.timeoutMs)) }
      : {}),
    ...(data.mode === 'settings' || data.mode === 'plugin' ? { mode: data.mode } : {}),
    ...(typeof data.stopContinue === 'boolean' ? { stopContinue: data.stopContinue } : {}),
  };
}

export interface RunHookEventDeps {
  configPath?: string;
  now?: () => number;
}

export function hookRemote(home: string, configPath?: string) {
  const name = process.env.KI_REMOTE?.trim() || readInstallConfig(home).remote;
  return resolveRemote(readConfig(resolveConfigPath(configPath)), name || undefined);
}

export function bindingKey(remote: ReturnType<typeof hookRemote>, cwd: string, scope: string): string {
  return createHash('sha256').update(JSON.stringify([remote.name, remote.url, remote.token, cwd, scope])).digest('hex');
}

type FetchOutcome =
  | { kind: 'matched'; text: string; scope: string; binding?: string; deliveryV2?: boolean; sessionHosts?: string[] }
  | { kind: 'unmatched' }
  | { kind: 'error'; code: string; message: string };

async function doFetchOutsideLock(
  adapter: HostHookAdapter,
  payload: Record<string, unknown>,
  agentHome: string,
  timeoutMs: number,
  maxBytes: number,
  deps?: RunHookEventDeps,
): Promise<FetchOutcome> {
  try {
    const cwd = adapter.resolveWorkspaceDir(payload);
    const remote = hookRemote(agentHome, deps?.configPath);
    const fetched = await fetchContextPackage(remote, { cwd }, { timeoutMs, precheck: false });
    if (fetched.kind === 'unmatched') return { kind: 'unmatched' };
    const text = buildContextForBudget({ scope: fetched.scope, block: fetched.block, sections: fetched.sections, maxBytes });
    const binding = fetched.raw.sessionProtocol === 1 && fetched.raw.ok && fetched.raw.source === 'cwd' && fetched.scope
      ? bindingKey(remote, cwd, fetched.scope) : undefined;
    const deliveryV2 = binding !== undefined && fetched.raw.sessionDelivery === 2;
    const rawHosts = fetched.raw.sessionHosts;
    const sessionHosts = binding !== undefined && Array.isArray(rawHosts)
      ? rawHosts.filter((x): x is string => typeof x === 'string') : undefined;
    return { kind: 'matched', text, scope: fetched.scope, binding, ...(deliveryV2 ? { deliveryV2 } : {}), ...(sessionHosts ? { sessionHosts } : {}) };
  } catch (err) {
    // DOMException（如读 body 阶段 abort）的 code 可能是数字（legacy code 20），归一成字符串契约
    const rawCode = (err as { code?: unknown })?.code;
    const errName = (err as { name?: unknown })?.name;
    const code = typeof rawCode === 'string' && rawCode ? rawCode : errName === 'AbortError' ? 'REMOTE_UNREACHABLE' : 'ERROR';
    return {
      kind: 'error',
      code,
      message: String((err as Error)?.message ?? err ?? '').slice(0, 300),
    };
  }
}

function safePayload(rawStdin: string): Record<string, unknown> | null {
  const text = stripBom(rawStdin || '').trim();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // 非合法 JSON 对象不猜测事件语义，交由上层 fail-open 返回空输出
  }
  return null;
}

export async function runHookEventWithAdapter(
  adapter: HostHookAdapter,
  agentHome: string,
  argvHint: string,
  rawStdin: string,
  deps?: RunHookEventDeps,
): Promise<string> {
  const startedAt = Date.now();
  const empty = () => stringifyHookJson(adapter.emptyOutputObj());
  try {
    const now = deps?.now ?? (() => Date.now());
    const stateDir = path.join(agentHome, 'state');
    const payload = safePayload(rawStdin);
    if (!payload) return empty();
    const stage = adapter.resolveStage(argvHint, payload);
    if (!stage) {
      // 不记录原始事件名或输入内容，避免把用户提问等宿主数据写入日志。
      appendHookLog(agentHome, { outcome: 'invalid-stage', hasHint: !!argvHint, hasEvent: payload.hook_event_name !== undefined });
      return empty();
    }
    const sessionId = adapter.extractSessionId(payload);

    // 1) 只记欠账不注入：标记文件原子落盘，绝不因锁超时丢欠账
    if (stage === 'pre-compact' || (stage === 'start' && adapter.classifyStartSource(payload) === 'defer')) {
      const ok = await markSessionDebt(stateDir, sessionId, {
        at: new Date(now()).toISOString(),
        stage,
        outcome: 'debt-marked',
      }, { nowMs: now() });
      if (!ok) appendHookLog(agentHome, { event: stage, outcome: 'debt-mark-failed' });
      return empty();
    }

    // 2) prompt 快路径：内部续写、无 session_id 或无欠账 → 零网络零锁放行
    if (stage === 'prompt') {
      if (adapter.isInternalContinuation(payload)) return empty();
      if (peekSessionDebt(stateDir, sessionId) !== true) return empty();
    }

    const installCfg = readInstallConfig(agentHome);
    const timeoutMs = installCfg.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const maxBytes = installCfg.maxBytes ?? DEFAULT_HOOK_MAX_BYTES;
    const nowMs = now();
    const hasValidSession = sessionStateFileName(sessionId) !== null;

    // 无有效 session_id 的 startup：降级为无状态直查注入（不丢启动上下文，审查 Q4）
    if (!hasValidSession) {
      const res = await doFetchOutsideLock(adapter, payload, agentHome, timeoutMs, maxBytes, deps);
      appendHookLog(agentHome, { event: stage, outcome: `stateless-${res.kind}` });
      if (res.kind === 'matched' && res.text) {
        return stringifyHookJson(adapter.contextOutputObj(adapter.outputEventName(stage), res.text));
      }
      return empty();
    }

    // 3) 极短锁内做启动去重/在途占位与欠账 token 快照（绝不在锁内发网络；跳过重试不刷新 lastStartupAt 防饿死）
    const inflightStaleMs = Math.min(9000, Math.max(5000, timeoutMs + 2000));
    const snapshot = await withSessionState<{ skip: boolean; token: string | null; inflightAt: number }>(stateDir, sessionId, async (current) => {
      const tokenBefore = readDebtToken(stateDir, sessionId);
      if (stage === 'start') {
        const inflightFresh = typeof current.startupInflightAt === 'number'
          && nowMs - current.startupInflightAt >= 0 && nowMs - current.startupInflightAt < inflightStaleMs;
        const inStartWindow = current.lastStartupAt > 0
          && nowMs - current.lastStartupAt >= 0 && nowMs - current.lastStartupAt < DUPLICATE_START_MS;
        if (inflightFresh || inStartWindow) {
          return {
            next: { ...current, lastRun: { at: new Date(nowMs).toISOString(), stage, outcome: inflightFresh ? 'startup-inflight' : 'duplicate-start' } },
            value: { skip: true, token: tokenBefore, inflightAt: 0 },
          };
        }
      }
      return {
        next: {
          ...current,
          ...(stage === 'start' ? { lastStartupAt: nowMs, startupInflightAt: nowMs } : {}),
        },
        value: { skip: false, token: tokenBefore, inflightAt: stage === 'start' ? nowMs : 0 },
      };
    }, { waitMs: 800 });
    if (snapshot.locked && snapshot.value?.skip === true) return empty();

    // 4) 锁外执行网络拉取与预算裁剪（token 快照必须在拉取之前读取，避免拉取后快照吞掉期间的新欠账）
    const tokenBefore = snapshot.value ? snapshot.value.token : readDebtToken(stateDir, sessionId);
    if (stage === 'prompt' && tokenBefore === null) return empty();
    const startInflightAt = snapshot.value ? snapshot.value.inflightAt : 0;
    const res = await doFetchOutsideLock(adapter, payload, agentHome, timeoutMs, maxBytes, deps);

    // 5) 短锁内严格按欠账 token 相等结算（一笔欠账最多被消费投递一次；同伴已消费时不投也不因失败复活欠账）
    const finalized = await withSessionState(stateDir, sessionId, async (current) => {
      const currentToken = readDebtToken(stateDir, sessionId);
      const baseInfo = { at: new Date(now()).toISOString(), stage, durationMs: Date.now() - startedAt };
      const clearOwnStartInflight = (next: HookSessionState): HookSessionState => {
        if (stage !== 'start' || startInflightAt <= 0 || next.startupInflightAt !== startInflightAt) return next;
        const copy: HookSessionState = { ...next };
        delete copy.startupInflightAt;
        return copy;
      };

      // ① 拉取期间发生了新的 PreCompact / 欠账标记：保留新欠账，也不投递压缩前的旧结果
      if (currentToken !== null && currentToken !== tokenBefore) {
        const next: HookSessionState = {
          ...current,
          profileStale: true,
          lastRun: { ...baseInfo, outcome: 'superseded-by-new-debt' },
        };
        appendHookLog(agentHome, { event: stage, outcome: 'superseded-by-new-debt' });
        return { next: clearOwnStartInflight(next), value: adapter.emptyOutputObj() };
      }

      // ② 拉取前那笔欠账已被并发同伴消费清除：不重复投递，也不因本轮报错复活欠账（不覆盖同伴 lastRun 展示）
      if (tokenBefore !== null && currentToken === null) {
        const next: HookSessionState = clearOwnStartInflight({ ...current, profileStale: false });
        appendHookLog(agentHome, { event: stage, outcome: 'debt-already-consumed' });
        return { next, value: adapter.emptyOutputObj() };
      }

      // ③ 走到这里 currentToken === tokenBefore（同一笔欠账仍在，或本次 startup 初始无欠账且仍无新欠账）
      if (res.kind === 'error') {
        if (currentToken === null) writeDebtMarkerToken(stateDir, sessionId, `${now()}-${process.pid}-err`);
        // 瞬时拉取失败保留投递状态（含待确认回执 / 续跑与中断标记），下次事件/重试仍可用；确定未绑定时才清空
        const next: HookSessionState = {
          ...current,
          profileStale: true,
          lastRun: { ...baseInfo, outcome: 'error', errorCode: res.code, detail: res.message.slice(0, 200) },
        };
        appendHookLog(agentHome, { event: stage, outcome: 'error', errorCode: res.code, error: res.message });
        return { next: clearOwnStartInflight(next), value: adapter.emptyOutputObj() };
      }

      // unmatched（确定性未绑定）或 matched 成功响应：清欠账
      removeDebtMarker(stateDir, sessionId);
      if (res.kind === 'unmatched') {
        const next: HookSessionState = { ...current, delivery: undefined, profileStale: false, lastRun: { ...baseInfo, outcome: 'unmatched' } };
        appendHookLog(agentHome, { event: stage, outcome: 'unmatched' });
        return { next: clearOwnStartInflight(next), value: adapter.emptyOutputObj() };
      }

      const outcomeLabel = res.text ? 'injected' : 'empty-block';
      // 与同一绑定的旧投递状态合并：协商到 v2 时标记 version，降级时去掉 version（未发完的回执保留但不发送）
      const prevDelivery = res.binding && current.delivery?.binding === res.binding ? current.delivery : undefined;
      const nextDelivery = res.binding
        ? (() => {
            if (prevDelivery) {
              const { version: _v, hosts: _h, ...rest } = prevDelivery;
              return {
                ...rest,
                ...(res.deliveryV2 ? { version: 2 as const } : {}),
                ...(res.sessionHosts ? { hosts: res.sessionHosts } : {}),
              };
            }
            return {
              scope: res.scope, binding: res.binding, epoch: 'initial', hashes: [],
              ...(res.deliveryV2 ? { version: 2 as const } : {}),
              ...(res.sessionHosts ? { hosts: res.sessionHosts } : {}),
            };
          })()
        : undefined;
      const next: HookSessionState = {
        ...current,
        profileStale: false,
        delivery: nextDelivery,
        lastRun: {
          ...baseInfo,
          outcome: outcomeLabel,
          scope: res.scope,
          ...(res.text ? { bytes: Buffer.byteLength(res.text, 'utf8') } : {}),
        },
      };
      appendHookLog(agentHome, { event: stage, outcome: outcomeLabel, scope: res.scope, durationMs: Date.now() - startedAt });
      return {
        next: clearOwnStartInflight(next),
        value: res.text ? adapter.contextOutputObj(adapter.outputEventName(stage), res.text) : adapter.emptyOutputObj(),
      };
    }, { waitMs: 1000 });

    if (!finalized.locked || finalized.value === undefined) {
      // 极端锁异常下宁可保守不投也不误清欠账（标记文件未被清除）
      appendHookLog(agentHome, { event: stage, outcome: 'finalize-lock-timeout' });
      return empty();
    }
    return stringifyHookJson(finalized.value);
  } catch (err) {
    appendHookLog(agentHome, { outcome: 'uncaught-guard', error: ((err as Error)?.message ?? String(err)).slice(0, 200) });
    return empty();
  }
}

export type { HookLastRunInfo, HookStage };
