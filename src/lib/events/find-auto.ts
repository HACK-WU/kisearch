/**
 * find-auto.ts —— 新建事件后自动查找的桥（2026-12-10）
 *
 * ═══ 为什么是桥 ═══
 * 「事件创建」在 `event-service`，查找在 `find-service`；后者要读事件、refs、模型配置，
 * 直接反向 import 会形成环。事件服务只暴露一个**提交后**的 created 钩子，由这里接到查找。
 *
 * ═══ 三条语义 ═══
 *   1. **创建后触发一次**：只在 `created` 钩子触发，不对重开/手动查找生效；
 *   2. **启动同步、执行异步**：`startEventFind` 只写 running 并返回 runId，模型循环在后台；
 *      钩子 await 到 running 落盘，事件页的 `meta=1` 探测才不会漏掉“查找中”；
 *   3. **失败不影响创建**：这里吞掉所有异常，只写一条 `lastFind` 失败汇总与日志。
 *
 * 2026-12-22（REQ-20261222-003 · S-02）：钩子按三种结局返回结构化触发结果
 * （`started` / `skipped` / `failed`），`notifyEventCreated` 回填到 `CreateEventOutcome.autoFind`；
 * MCP `ki_event_create` 据此决定「不等待 / 等待本轮查找终态 / 直接报未触发或启动失败」。
 *
 * 自动加入（前 10 篇）由 `startEventFind({ autoAdd })` 在后台终态完成，不在此文件轮询。
 */

import { invalidateConfigFreshness, loadConfig } from '../config.js';
import { readPromptConfig } from '../chat/prompt-config.js';
import { GovernanceError } from '../governance-errors.js';
import { findEventIn, readAllEvents } from './store.js';
import { saveLastFind } from './refs-store.js';
import { setEventCreatedHook, type EventCreatedHookResult } from './event-service.js';
import { startEventFind, type FindServiceDeps, type StartFindOptions } from './find-service.js';

export interface InstallFindAutoOptions {
  /** 全局自动开关（默认读 `prompt-config.find.autoRun`，缺省开） */
  enabled?: () => boolean;
  /**
   * LLM 是否已配置（REQ-20261224-002，生产安装桥注入 `resolveLlmStatus().enabled`）：
   * 未配置时返回 `skipped` + `reason: 'llm-not-ready'`，不写失败汇总，调用方也不等待；
   * 缺省恒 true 保持既有单测与调用方行为不变。
   */
  llmReady?: () => boolean;
  /** 单测注入（真实链路走默认 deps） */
  deps?: FindServiceDeps;
}

let enabledFn: () => boolean = () => true;
let llmReadyFn: () => boolean = () => true;
let runnerDeps: FindServiceDeps | undefined;

/** 调用注入的 llmReady 判定，异常时 fail-open 为 true（不误阻断任务、也不落入失败汇总分支） */
function safeLlmReady(): boolean {
  try {
    return llmReadyFn();
  } catch {
    return true;
  }
}

/** 安装桥（幂等）。HTTP 服务启动时调用一次；单测可重复调用以覆盖上一次。 */
export function installFindAutoTrigger(opts?: InstallFindAutoOptions): void {
  enabledFn = opts?.enabled ?? (() => true);
  llmReadyFn = opts?.llmReady ?? (() => true);
  runnerDeps = opts?.deps;

  setEventCreatedHook(async ({ scope, event, authScopes }): Promise<EventCreatedHookResult> => {
    if (!enabledFn()) return { autoFind: { status: 'skipped', reason: 'disabled' } };
    if (!safeLlmReady()) return { autoFind: { status: 'skipped', reason: 'llm-not-ready' } };
    try {
      const started = await startEventFind(scope, event.id, {
        // 自动查找的起点恒为事件所在库；跨库由模型按 authScopes 逐次鉴权
        targets: [scope],
        ...(authScopes !== undefined ? { authScopes } : {}),
        autoAdd: { max: 10 },
        origin: 'auto',
        ...(runnerDeps ? { deps: runnerDeps } : {}),
      } satisfies StartFindOptions);
      const runId = started.view?.runId;
      return {
        autoFind: {
          status: 'started',
          ...(runId ? { runId } : {}),
          reused: started.reused,
        },
      };
    } catch (err) {
      /*
       * 启动阶段失败（模型未配置 / 未确认外发 / 工具全关 / 事件刚被删）：
       * 事件创建已经成功，不能冒泡；写一条汇总让详情页能解释“为什么没查”。
       * 事件已删除时不再写，避免孤儿 refs 文件。
       */
      const code = err instanceof GovernanceError ? err.code : 'FIND_AUTO_FAILED';
      const message = (err as Error)?.message ?? String(err);
      console.warn(`[find-auto] 自动查找启动失败 (${scope}/${event.id})：${code} ${message}`);
      try {
        if (findEventIn(readAllEvents(scope), event.id)) {
          await saveLastFind(scope, event.id, {
            summary: `自动查找失败：${message}；事件已正常创建`,
            origin: 'auto',
            at: Date.now(),
          });
        }
      } catch {
        /* 失败汇总本身失败不再冒泡 */
      }
      return { autoFind: { status: 'failed', code, message } };
    }
  });
}

/** 单测收尾：卸掉钩子，避免影响后续用例 */
export function resetFindAutoTrigger(): void {
  enabledFn = () => true;
  llmReadyFn = () => true;
  runnerDeps = undefined;
  setEventCreatedHook(null);
}

/** 生产安装用的默认开关读取（配置读取失败按默认开，与 AI 沉淀同口径） */
export function readFindAutoEnabledFromConfig(): boolean {
  try {
    invalidateConfigFreshness();
    return readPromptConfig(loadConfig()).config.find?.autoRun !== false;
  } catch {
    return true;
  }
}
