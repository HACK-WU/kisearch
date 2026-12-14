/**
 * resource-name.ts —— 「关联资源」名字的唯一校验点（2026-12-14 · R3）
 *
 * 为什么单独成文件：这个名字同时是**知识库 group 名**（描述落 `<资源名>/KIAGENTS.md`）与
 * **fs_* 的 root 标签**，三处都要校验。放在 `dir-agents.ts` 会让 `prompt-config.ts`
 * 为了一个正则去依赖「读文档 / 写文档 / 同步关系」整条重链路（以及它的循环依赖风险）。
 *
 * 规则（改动前先读）：
 * · 单段目录名：不含 `/`、`\`、`..`，不以 `.` 开头/结尾，不含空白与控制字符；
 * · 禁用保留键 `__root__`（根目录的表达方式）与 `assets`（group 级附件目录名，撞名会把
 *   图片和描述混进同一个目录）；
 * · 长度上限 48：它同时是磁盘目录名与提示里的根标签，太长两边都难读。
 */

/** 资源名长度上限 */
export const RESOURCE_NAME_MAX_CHARS = 48;

/**
 * 规范化并校验资源名；非法返回 `null`（调用方负责给出各自的错误文案）。
 */
export function resourceGroupName(name: string): string | null {
  const v = name.trim();
  if (!v || v.length > RESOURCE_NAME_MAX_CHARS) return null;
  if (v.includes('/') || v.includes('\\') || v.includes('..')) return null;
  if (v.startsWith('.') || v.endsWith('.')) return null;
  if (v === '__root__' || v === 'assets') return null;
  if (/[\u0000-\u001f\s]/.test(v)) return null;
  return v;
}
