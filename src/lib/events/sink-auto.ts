/**
 * sink-auto.ts —— 事件关闭自动沉淀的桥（REQ-20261208-001 · S-04）
 *
 * ═══ 为什么需要一个桥 ═══
 * `event-service` 不能直接 import `sink-service`（会成环）。事件服务只暴露三个提交后钩子
 * （关闭 / 重开 / 删除），由这里把它们接到沉淀服务。安装点是**显式**的（HTTP 服务启动时），
 * 不做模块副作用 —— 否则每个 import 了 sink-service 的单测都会在关事件时真去打模型。
 *
 * ═══ 三条语义 ═══
 *   1. 关闭：异步入队，不阻塞流转；同一 `closedAt` 已有产物/在跑则复用（幂等）；
 *   2. 重开：取消在跑的任务，旧产物保留但 `closedAt` 清空（历史一版）；
 *   3. 删除：取消任务 + 删 `.sink.json`；**sink wiki 永久保留**（D15），不随事件删。
 */

import { GovernanceError } from '../governance-errors.js';
import {
  setEventClosedHook,
  setEventDeletedHook,
  setEventReopenedHook,
} from './event-service.js';
import { cancelSinkRun, forgetFinishedSink, recordSinkAutoFailure, startSinkRun } from './sink-service.js';
import { patchSinkDoc, readSinkDoc, removeSinkDoc } from './sink-store.js';
import type { SinkRunnerDeps } from './sink-runner.js';

export interface InstallSinkAutoOptions {
  /** 全局自动开关（默认开）。B7 接入 `prompt-config.sink.autoRun` 后改由配置提供 */
  enabled?: () => boolean;
  /**
   * LLM 是否已配置（REQ-20261224-002，生产安装桥注入 `resolveLlmStatus().enabled`）：
   * 未配置时不自动沉淀（避免界面显示关闭却仍触发、并写出 failed 产物）；
   * 缺省恒 true 保持既有单测与调用方行为不变。
   */
  llmReady?: () => boolean;
  /** 单测注入（真实链路走默认 deps） */
  deps?: SinkRunnerDeps;
}

let installed = false;
let enabledFn: () => boolean = () => true;
let llmReadyFn: () => boolean = () => true;
let runnerDeps: SinkRunnerDeps | undefined;

export function isSinkAutoInstalled(): boolean {
  return installed;
}

/** 调用注入的 llmReady 判定，异常时 fail-open 为 true（不影响事件流转） */
function safeLlmReady(): boolean {
  try {
    return llmReadyFn();
  } catch {
    return true;
  }
}

/** 当前是否真的会触发自动沉淀（配置开关开 且 LLM 已配置）——供关闭事件返回 sinkAutoEnabled 使用 */
export function isSinkAutoEnabled(): boolean {
  return installed && enabledFn() && safeLlmReady();
}

/**
 * 安装桥（幂等）。HTTP 服务启动时调用一次；单测可重复调用以覆盖上一次。
 */
export function installSinkAutoTrigger(opts?: InstallSinkAutoOptions): void {
  enabledFn = opts?.enabled ?? (() => true);
  llmReadyFn = opts?.llmReady ?? (() => true);
  runnerDeps = opts?.deps;

  setEventClosedHook(({ scope, event }) => {
    if (!enabledFn()) return;
    if (!safeLlmReady()) return;
    void startSinkRun(scope, event.id, {
      mode: 'auto',
      actor: 'auto',
      ...(runnerDeps ? { deps: runnerDeps } : {}),
    }).then((res) => {
      if (res.reused) return;
    }).catch((err: unknown) => {
      /*
       * 自动沉淀失败**不能**影响关闭结果（钩子是 fire-and-forget 的），
       * 但必须留下可排查的日志：错误码 + 事件，不打印堆栈里的用户数据。
       * 前置门禁失败（LLM 未配置 / 目标不可写）发生在写 `.sink.json` 之前，
       * 补一条 failed 产物，列表与详情才能显示「沉淀失败」而不是当没触发过。
       */
      const code = err instanceof GovernanceError ? err.code : 'SINK_FAILED';
      console.warn(`[sink] 自动沉淀入队失败 (${scope}/${event.id})：${code} ${(err as Error).message}`);
      void recordSinkAutoFailure(scope, event, err).catch(() => null);
    });
  });

  setEventReopenedHook(({ scope, eventId }) => {
    // 取消在跑的任务（如果有），旧产物保留但脱离当前收口周期
    void cancelSinkRun(scope, eventId).catch(() => false);
    forgetFinishedSink(scope, eventId);
    if (!readSinkDoc(scope, eventId)) return;
    void patchSinkDoc(scope, eventId, 'sink-reopen', (doc) => ({ ...doc, closedAt: null })).catch(() => null);
  });

  setEventDeletedHook(({ scope, eventId }) => {
    void cancelSinkRun(scope, eventId).catch(() => false);
    forgetFinishedSink(scope, eventId);
    // 只删产物登记；sink wiki 是「永久 wiki」，不随事件删除（D15）
    void removeSinkDoc(scope, eventId).catch((err: unknown) => {
      console.warn(`[sink] 删除事件后清理产物失败 (${scope}/${eventId})：${(err as Error).message}`);
    });
  });

  installed = true;
}

/** 单测收尾：卸掉钩子，避免影响后续用例 */
export function resetSinkAutoTrigger(): void {
  installed = false;
  enabledFn = () => true;
  llmReadyFn = () => true;
  runnerDeps = undefined;
  setEventClosedHook(null);
  setEventReopenedHook(null);
  setEventDeletedHook(null);
}
