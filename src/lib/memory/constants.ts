/**
 * 记忆域常量（REQ-20261224-004 · P-01~P-10 已拍板口径）
 *
 * 零依赖模块：供 import-path / sync-relation / store / bulk-store / wiki-sync / export /
 * import 等模块引用，不拉起任何存储或引擎依赖（避免循环依赖与启动耗时上升）。
 *
 * 口径（与前端 `web/src/lib/memoryModel.ts` 逐项对齐，后端永远是校验防线）：
 * - 内部 Group 键 `__memory__` → 展示名「记忆」→ wiki 目录 `memories/`（P-04）；
 * - 内置专属标签 `ki-mem-internal-v1`：普通写入通道显式携带一律报错 RESERVED_TAG_FORBIDDEN（P-02）；
 * - 字段限额：title ≤100、content ≤2000、anchor 必填 ≤50 且禁 `】`/换行、
 *   keywords 0~10 个单个 ≤30 字、单记忆关联 ≤50 篇（P-01）。
 */

export const MEMORY_GROUP_KEY = '__memory__';
export const MEMORY_DIR_NAME = 'memories';
export const MEMORY_DISPLAY_NAME = '记忆';
/** 面向用户的记忆维护入口文案（多处提示复用，避免改名漂移） */
export const MEMORY_UI_HINT = '「知识治理 → 记忆」页';
export const MEMORY_DIR_MARKER_FILE = '_memory-dir.json';
export const MEMORY_DIR_MARKER_KIND = 'ki-memory-directory';

/** 内置专属标签（全小写冷门名，避免与用户标签撞名；普通写入通道禁止显式携带） */
export const MEMORY_TAG = 'ki-mem-internal-v1';

/** 锚点索引标签前缀（标签值会经 normalizeTag 转小写；锚点原值另存于元数据） */
export const MEMORY_ANCHOR_TAG_PREFIX = 'm-anchor:';

export const MEMORY_LIMITS = {
  title: 100,
  content: 2000,
  anchor: 50,
  kwCount: 10,
  kwLen: 30,
  relCount: 50,
} as const;

/** 错误码（与 governance-errors 登记一致；本模块零依赖故用常量字符串） */
export const MEMORY_ERR_RESERVED_TAG = 'RESERVED_TAG_FORBIDDEN';
export const MEMORY_ERR_GROUP_RESERVED = 'MEMORY_GROUP_RESERVED';
export const MEMORY_ERR_IMMUTABLE = 'MEMORY_IMMUTABLE';
export const MEMORY_ERR_NOT_FOUND = 'MEMORY_NOT_FOUND';
export const MEMORY_ERR_VALIDATION = 'MEMORY_VALIDATION';

/**
 * 锚点编码 tag：`m-anchor:<encodeURIComponent(anchor)>` 全小写。
 *
 * 为什么必须编码且全小写：
 * - 标签在 FTS / 向量层经 `parseContentTags` / `normalizeTag` 统一转小写，
 *   中文锚点若不编码会带出空格/逗号/】等字符——逗号会破坏 `--tags` 分隔与过滤器表达式；
 * - `encodeURIComponent` 不编码 `!'()*~`，这些在过滤器单引号/表达式里可能出问题，统一转 %XX；
 * - 格式稳定：同一锚点（区分大小写原文）得到同一 tag；大小写不同的锚点仅检索 tag 相同，
 *   精确锚点过滤时再用元数据 `anchor` 二次确认（见 memory/service）。
 */
export function anchorTag(anchor: string): string {
  const encoded = encodeURIComponent(anchor.trim())
    .replace(/[!'()*~]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
  return `${MEMORY_ANCHOR_TAG_PREFIX}${encoded}`.toLowerCase();
}

/** 是否为记忆内部 Group 键（含其子组路径，防御性判断） */
export function isMemoryGroup(group: string | undefined | null): boolean {
  if (!group) return false;
  const g = String(group).replace(/^\/+|\/+$/g, '');
  return g === MEMORY_GROUP_KEY || g.startsWith(`${MEMORY_GROUP_KEY}/`);
}

/**
 * 普通写入通道的保留标签校验：显式携带内置记忆标签一律报错（P-02）。
 *
 * 注意：**不得**静默丢弃标签后继续成功（会把用户误导成"已打标"）；
 * 记忆服务内部写入走受信通道（`internalMemoryWrite`）不经过本校验。
 */
export function assertNoReservedMemoryTags(tags: readonly string[] | undefined | null): void {
  if (!tags || tags.length === 0) return;
  for (const t of tags) {
    if (String(t).trim().toLowerCase() === MEMORY_TAG) {
      throw Object.assign(
        new Error(
          `标签「${MEMORY_TAG}」是系统记忆专属标签，不能通过普通写入通道使用`
            + `（记忆由「知识治理 → 记忆」页或记忆目录导入维护）`,
        ),
        { code: MEMORY_ERR_RESERVED_TAG },
      );
    }
  }
}
