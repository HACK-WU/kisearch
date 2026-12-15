/**
 * dirAgentsTasks.ts —— 目录描述 AI 生成任务 / 待保存草稿（模块级，关闭抽屉不打断）
 *
 * 为什么放在组件外：生成请求本身没有 AbortSignal，缺的是「跨组件存活的状态接收层」。
 * 原先 `generating` / `draft` 都在 `AiResourcesPanel` 组件 state 里，关闭抽屉重开会被
 * `openDrawer` 重置并覆盖，组件卸载（切分组 / 离开设置页）直接丢；旧请求的 `.then`
 * 还会把上一个目标的结果写进当前打开的目标。这里按目标 key 记录在途任务与待保存草稿，
 * 面板只订阅展示（快照 + listeners + useSyncExternalStore，同 importProgress / Toast）。
 *
 * 生命周期：
 *   · 开始生成：同目标已在途则忽略；不同目标可并行；
 *   · 成功：草稿进 store 并弹全局 toast（带目标名），保存仍需手动点；
 *   · 失败 / 超时：保留生成前草稿，清掉在途标记；
 *   · 移除目标：删条目，晚到响应按 run token 忽略（不 toast、不复活）；
 *   · 登出 / 401：清空全部条目（避免下一账号看到上一账号的路径与草稿）；
 *   · 刷新 / 关标签页：内存态随页面销毁（本 store 不做持久化）。
 */
import { useSyncExternalStore } from 'react';

import { generateDirAgents, type DirAgentsGenerateResponse } from '@/api/aiResourcesApi';
import { toast as globalToast } from '@/components/Toast';
import { AUTH_SIGNED_OUT_EVENT, AUTH_UNAUTHORIZED_EVENT } from './authEvents';

export type DirAgentsKind = 'dir' | 'res';

export interface DirAgentsTarget {
  kind: DirAgentsKind;
  scope: string;
  resource?: string;
}

export interface DirAgentsTask {
  /** 在途生成任务的 token；null = 没有在途任务 */
  runToken: number | null;
  /** AI 生成成功后尚未保存的草稿；null = 没有待保存草稿 */
  draft: string | null;
  /** 草稿正文每次被新生成结果替换时 +1（打开中的抽屉据此回填，不覆盖用户手改） */
  draftRev: number;
  /** 最新草稿对应的生成结果是否因目录树过长被截断 */
  truncated: boolean;
}

export type DirAgentsTasksSnapshot = Readonly<Record<string, DirAgentsTask>>;

export interface DirAgentsGenerateOptions {
  mode: 'generate' | 'revise';
  instruction?: string;
  current?: string;
}

/** 目标 key：scope / resource 做 URI 编码，避免名称里含冒号时不同目标撞 key */
export function dirAgentsKey(kind: DirAgentsKind, scope: string, resource?: string): string {
  return resource
    ? `${kind}:${encodeURIComponent(scope)}:${encodeURIComponent(resource)}`
    : `${kind}:${encodeURIComponent(scope)}`;
}

export function dirAgentsTargetLabel(target: DirAgentsTarget): string {
  const scope = target.scope || '（未命名）';
  return target.kind === 'res' && target.resource ? `${scope} / ${target.resource}` : scope;
}

export function dirAgentsSuccessMessage(
  target: DirAgentsTarget,
  mode: 'generate' | 'revise',
  truncated: boolean,
): string {
  const label = dirAgentsTargetLabel(target);
  if (mode === 'revise') return `「${label}」已按指令更新草稿：确认后保存`;
  return truncated
    ? `「${label}」已生成草稿（目录树较长，只看了前 150 项）：确认后保存`
    : `「${label}」已生成草稿：确认后保存`;
}

export function dirAgentsFailureMessage(
  target: DirAgentsTarget,
  mode: 'generate' | 'revise',
  detail?: string,
): string {
  const label = dirAgentsTargetLabel(target);
  const fallback = mode === 'revise' ? '修改失败' : '生成失败';
  const reason = detail && detail.trim() ? detail.trim() : fallback;
  return `「${label}」${reason}`;
}

let snapshot: DirAgentsTasksSnapshot = {};
let seq = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function writeEntry(key: string, entry: DirAgentsTask | null): void {
  const next: Record<string, DirAgentsTask> = { ...snapshot };
  if (entry === null) {
    if (!(key in next)) return;
    delete next[key];
  } else {
    next[key] = entry;
  }
  snapshot = next;
  emit();
}

function isCurrentRun(key: string, token: number): boolean {
  return snapshot[key]?.runToken === token;
}

export function readDirAgentsTask(key: string): DirAgentsTask | undefined {
  return snapshot[key];
}

export function subscribeDirAgentsTasks(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getDirAgentsTasksSnapshot(): DirAgentsTasksSnapshot {
  return snapshot;
}

export function useDirAgentsTasks(): DirAgentsTasksSnapshot {
  return useSyncExternalStore(subscribeDirAgentsTasks, getDirAgentsTasksSnapshot, getDirAgentsTasksSnapshot);
}

/**
 * 发起一次生成 / 修改（同一目标已在途则忽略，返回 false）。
 * 请求结束后按 run token 判定是否仍是当前任务：目标被移除 / 清空 / 已换新任务时忽略晚到结果。
 */
export function startDirAgentsGenerate(
  target: DirAgentsTarget,
  opts: DirAgentsGenerateOptions,
): boolean {
  const key = dirAgentsKey(target.kind, target.scope, target.resource);
  const prev = snapshot[key];
  if (prev?.runToken != null) return false;

  const token = ++seq;
  const prevDraft = prev?.draft ?? null;
  const prevDraftRev = prev?.draftRev ?? 0;
  const prevTruncated = prev?.truncated ?? false;
  const restorePrev = (): void => {
    writeEntry(
      key,
      prevDraft === null
        ? null
        : { runToken: null, draft: prevDraft, draftRev: prevDraftRev, truncated: prevTruncated },
    );
  };
  writeEntry(key, {
    runToken: token,
    draft: prevDraft,
    draftRev: prevDraftRev,
    truncated: prevTruncated,
  });

  void (async () => {
    let result: DirAgentsGenerateResponse;
    try {
      result = await generateDirAgents(target.scope, {
        ...(target.resource ? { resource: target.resource } : {}),
        ...(opts.instruction ? { instruction: opts.instruction } : {}),
        ...(opts.current ? { current: opts.current } : {}),
      });
    } catch (err) {
      if (!isCurrentRun(key, token)) return;
      restorePrev();
      globalToast.push({
        tone: 'danger',
        text: dirAgentsFailureMessage(target, opts.mode, err instanceof Error ? err.message : undefined),
        autoDismiss: true,
      });
      return;
    }
    if (!isCurrentRun(key, token)) return;
    if (!result.ok) {
      restorePrev();
      globalToast.push({
        tone: 'danger',
        text: dirAgentsFailureMessage(target, opts.mode, result.error),
        autoDismiss: true,
      });
      return;
    }
    const truncated = Boolean(result.truncated);
    writeEntry(key, {
      runToken: null,
      draft: result.content ?? '',
      draftRev: prevDraftRev + 1,
      truncated,
    });
    globalToast.push({
      tone: 'success',
      text: dirAgentsSuccessMessage(target, opts.mode, truncated),
      autoDismiss: true,
    });
  })();

  return true;
}

/**
 * 保存成功后清掉待保存草稿。
 * `expectedDraftRev` 是发起保存那一刻的草稿修订号：保存返回时若草稿已被新生成结果替换，
 * 不再清（否则会把更快返回的新草稿误删）；在途任务也不动。
 */
export function clearDirAgentsDraft(key: string, expectedDraftRev?: number): void {
  const cur = snapshot[key];
  if (!cur || cur.draft === null) return;
  if (cur.runToken !== null) return;
  if (expectedDraftRev !== undefined && cur.draftRev !== expectedDraftRev) return;
  writeEntry(key, null);
}

/** 目标被移除：删除任务与草稿；晚到响应因 run token 不匹配被忽略 */
export function clearDirAgentsTask(key: string): void {
  writeEntry(key, null);
}

/** 配置刷新后清理已不存在的目标（保留仍在配置里的目标的任务/草稿） */
export function pruneDirAgentsTasks(activeKeys: ReadonlySet<string>): void {
  const stale = Object.keys(snapshot).filter((key) => !activeKeys.has(key));
  if (stale.length === 0) return;
  const next: Record<string, DirAgentsTask> = { ...snapshot };
  for (const key of stale) delete next[key];
  snapshot = next;
  emit();
}

/** 登出 / 401：清空全部任务与草稿（避免下一账号看到上一账号的路径与草稿） */
export function clearDirAgentsTasks(): void {
  if (Object.keys(snapshot).length === 0) return;
  snapshot = {};
  emit();
}

if (typeof window !== 'undefined') {
  window.addEventListener(AUTH_UNAUTHORIZED_EVENT, clearDirAgentsTasks);
  window.addEventListener(AUTH_SIGNED_OUT_EVENT, clearDirAgentsTasks);
}
