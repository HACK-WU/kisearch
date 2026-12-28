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
import { cancelSinkRun, forgetFinishedSink, getSinkDoc, recordSinkAutoFailure, startSinkRun } from './sink-service.js';
import { patchSinkDoc, readSinkDoc, removeSinkDoc } from './sink-store.js';
import type { SinkRunnerDeps } from './sink-runner.js';
import type { EventRecord } from './types.js';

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

/**
 * 批量关闭的自动沉淀串行队列（REQ-20261228-002 · D-2 = B）。
 *
 * 批量关闭 N 条事件会逐条触发关闭钩子；若全部立即并发启动，会一次排 N 个 LLM 任务
 * 把模型额度与后台并发打满。批量上下文里钩子只把入队函数放进本队列，一次只跑一个：
 * 前一个沉淀进入终态（ready / skipped / failed / cancelled）后再启动下一个。
 * 单条关闭不经过队列（保持原有 fire-and-forget 语义不变）。
 *
 * 失败/取消不阻塞后续项；队列项在完成后再按终态轮询判断结束。
 */
const SERIAL_POLL_MS = 400;

interface SerialSinkTask {
  scope: string;
  event: EventRecord;
  deps?: SinkRunnerDeps;
}

const serialQueue: SerialSinkTask[] = [];
let serialRunning = false;

/** 串行队列长度上限：防持续批量关闭把内存堆高（超出部分丢弃并告警，用户可在事件详情手动沉淀） */
const SERIAL_QUEUE_MAX = 200;
/** 等待单条沉淀到终态的上限：超时后放弃等待继续下一项，防止一条卡死阻塞整队 */
const SERIAL_MAX_WAIT_MS = 30 * 60 * 1000;

/** 把一条自动沉淀放进串行队列（批量关闭钩子调用）：按 scope+eventId 去重并限长 */
export function enqueueAutoSinkSerial(scope: string, event: EventRecord, deps?: SinkRunnerDeps): void {
  const key = `${scope}\u0000${event.id}`;
  if (serialQueue.some((t) => `${t.scope}\u0000${t.event.id}` === key)) return;
  if (serialQueue.length >= SERIAL_QUEUE_MAX) {
    console.warn(`[sink] 批量关闭自动沉淀队列已满（${SERIAL_QUEUE_MAX} 条），丢弃 ${scope}/${event.id}`);
    return;
  }
  serialQueue.push({ scope, event, deps });
  void pumpAutoSinkSerial();
}

async function pumpAutoSinkSerial(): Promise<void> {
  if (serialRunning) return;
  serialRunning = true;
  const gen = serialGeneration;
  try {
    while (serialQueue.length > 0 && gen === serialGeneration) {
      const task = serialQueue.shift()!;
      const eventId = task.event.id;
      // 出队时复核门禁：队列可能延迟几分钟，期间用户可能关掉自动沉淀 / LLM 配置失效
      if (!enabledFn() || !safeLlmReady()) continue;
      try {
        await startSinkRun(task.scope, eventId, {
          mode: 'auto',
          actor: 'auto',
          ...(task.deps ? { deps: task.deps } : {}),
        });
      } catch (err) {
        const code = err instanceof GovernanceError ? err.code : 'SINK_FAILED';
        console.warn(`[sink] 批量关闭自动沉淀入队失败 (${task.scope}/${eventId})：${code} ${(err as Error).message}`);
        await recordSinkAutoFailure(task.scope, task.event, err).catch(() => null);
        continue;
      }
      // 等该条沉淀到终态再启动下一个（不阻塞关闭响应，只串行后台队列）
      await waitSinkSettled(task.scope, eventId);
    }
  } finally {
    if (gen === serialGeneration) serialRunning = false;
  }
}

async function waitSinkSettled(scope: string, eventId: string): Promise<void> {
  const deadline = Date.now() + SERIAL_MAX_WAIT_MS;
  for (;;) {
    let doc: ReturnType<typeof getSinkDoc>;
    try {
      doc = getSinkDoc(scope, eventId);
    } catch {
      return; // 读盘失败不阻塞后续项
    }
    if (!doc || (doc.status !== 'queued' && doc.status !== 'running')) return;
    if (Date.now() >= deadline) {
      console.warn(`[sink] 批量关闭串行队列等待终态超时（${SERIAL_MAX_WAIT_MS}ms），跳过 ${scope}/${eventId}`);
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, SERIAL_POLL_MS));
  }
}

/** 测试用：清空串行队列（代际自增让进行中的 pump 在下一轮退出，不直接改 serialRunning 制造并发） */
let serialGeneration = 0;
export function resetAutoSinkSerialQueue(): void {
  serialQueue.length = 0;
  serialGeneration += 1;
  // 不直接清 serialRunning：进行中的 pump 在下一轮检查代际后自行退出并在 finally 复位，
  // 直接置 false 会让新的 pump 与仍在 await 的旧 pump 并发，破坏串行保证
}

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

  setEventClosedHook(({ scope, event, batchClose }) => {
    if (!enabledFn()) return;
    if (!safeLlmReady()) return;
    if (batchClose) {
      enqueueAutoSinkSerial(scope, event, runnerDeps);
      return;
    }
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
  resetAutoSinkSerialQueue();
  setEventClosedHook(null);
  setEventReopenedHook(null);
  setEventDeletedHook(null);
}
