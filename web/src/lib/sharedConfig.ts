/**
 * sharedConfig.ts —— 「AI 资源」共用配置域的读取口径与目录路径校验。
 *
 * 从 `PromptConfigLayer.tsx` 抽出，供记忆页「本地工作空间」与 AI 资源页共用：
 *   · `sharedConfigOf`：唯一读取口径（`shared` → 旧 `analysis.targetDirs/scopeLinks` → 空映射）；
 *   · `dirPathIssue`：与后端 `validateTargetDirString` 对齐的本地校验（绝对路径 / 空字符 / 系统路径）；
 *   · `planMappingWrite`：在现有映射上计算一次「新增 / 覆盖映射」的结果与校验错误。
 */
import type { PromptConfig, SharedConfig } from '@/api/chatContract';

/**
 * 「AI 资源」共用域的**唯一读取口径**（2026-12-14）。
 *
 * 回落顺序：`shared` → 旧 `analysis.targetDirs` / `analysis.scopeLinks` → 空映射。
 * 为什么前端也要回落：设置页由 daemon 提供，回滚到旧版本后页面仍要能显示目录（fail-open）。
 * 写入一律进 `shared`（服务端再镜像到 `analysis`，供旧版本回滚读取）。
 */
export function sharedConfigOf(cfg: PromptConfig | null | undefined): SharedConfig {
  if (cfg?.shared !== undefined) return cfg.shared;
  const legacy = cfg?.analysis;
  return {
    targetDirs: legacy?.targetDirs ?? { byScope: {} },
    ...(legacy?.scopeLinks !== undefined ? { scopeLinks: legacy.scopeLinks } : {}),
  };
}

/** 系统路径黑名单（与后端 `prompt-config.ts` 的 `FORBIDDEN_TARGET_ROOTS` 同口径） */
const FORBIDDEN_DIR_ROOTS = ['/proc', '/sys', '/dev'];

/**
 * 分析目标目录的本地校验：返回错误文案，`null` = 通过。
 *
 * 与后端 `validateTargetDirString` 对齐（绝对路径 / 空字符 / 系统路径），
 * 目的只是让用户点「保存」时当场看到原因（后端 400 的文案不落在这一行，
 * 用户很难对上号）；真正的强约束仍在后端。
 */
export function dirPathIssue(raw: string): string | null {
  const v = raw.trim();
  if (!v) return '目录路径不能为空';
  if (v.includes('\0')) return '目录路径不能包含空字符';
  if (!v.startsWith('/')) return '目录路径必须是绝对路径（以 / 开头）';
  const norm = v.length > 1 ? v.replace(/\/+$/, '') : v;
  if (norm === '/' || FORBIDDEN_DIR_ROOTS.some((r) => norm === r || norm.startsWith(`${r}/`))) {
    return `不允许使用系统路径（${norm}）`;
  }
  return null;
}

/** 目录归一（与后端写入时 `path.resolve` 同口径的简化版：去尾部斜杠） */
export function normalizeTargetDir(raw: string): string {
  const v = raw.trim();
  return v.length > 1 ? v.replace(/\/+$/, '') : v;
}

export interface MappingWritePlan {
  ok: boolean;
  error?: string;
  /** 新映射表（仅 ok 时有意义） */
  byScope: Record<string, string>;
  /** 该 scope 原有目录（覆盖时回传） */
  previous?: string;
  overwritten: boolean;
}

/**
 * 计算一次「scope ↔ 目录」写入的结果（纯函数，供弹窗校验与单测）：
 *   · scope / dir 必填且 dir 通过 `dirPathIssue`；
 *   · 同一目录已被其它 scope 占用 → 拒绝（与后端 `/open/v1/context/mapping` 冲突口径一致）；
 *   · 同 scope 再次写入 = 覆盖（保留旧值 previous）。
 */
export function planMappingWrite(
  current: Record<string, string> | undefined,
  scopeRaw: string,
  dirRaw: string,
): MappingWritePlan {
  const byScope = { ...(current ?? {}) };
  const scope = scopeRaw.trim();
  const dir = dirRaw.trim();
  if (!scope) return { ok: false, error: '请选择知识库', byScope, overwritten: false };
  const issue = dirPathIssue(dir);
  if (issue) return { ok: false, error: issue, byScope, overwritten: false };
  const normDir = normalizeTargetDir(dir);
  for (const [other, existing] of Object.entries(byScope)) {
    if (other === scope) continue;
    if (normalizeTargetDir(existing) === normDir) {
      return { ok: false, error: `该目录已被其它库占用：${other}（同一路径只能配给一个库）`, byScope, overwritten: false };
    }
  }
  const previous = byScope[scope];
  const overwritten = previous !== undefined;
  byScope[scope] = dir;
  return { ok: true, byScope, ...(previous !== undefined ? { previous } : {}), overwritten };
}
