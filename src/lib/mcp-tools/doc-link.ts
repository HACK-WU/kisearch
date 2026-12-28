/**
 * doc-link.ts —— 把「某篇文档」换算成 Web 端的可点开地址（REQ-20261123-003 · S-01）。
 *
 * 产出形如 `http://127.0.0.1:7433/browse?scope=..&group=..&relation=..`，读取侧契约见
 * `web/src/pages/BrowsePage.tsx`（scope 必需；group + relation 必须成对；relation 是**名称**）。
 *
 * ═══ 四条硬约定（改本文件前先读）═══
 * 1. 编码**只准**走 `URLSearchParams`：中文 / `#` / `&` / 空格 / `+` 都由它处理，
 *    手工拼串会让 `#` 截断、`?` 注入。
 * 2. URL **不含任何凭证**：只有 scope / group / relation，不带 Token、会话或用户标识。
 * 3. 生成失败一律**吞掉**返回 undefined：调用它的写操作已经成功落盘，
 *    不能因为「算不出链接」把成功结果变成失败。
 * 4. 取不到可靠地址时**不输出字段**（调用方用 `withUrl` 合并），绝不产出空串或占位地址。
 *
 * ═══ 取址顺序与理由（REQ-20261214-001 起改为「启动身份」驱动）═══
 * - 配了 `mcp.http.publicUrl` → 整段以它为准（显式覆盖，含子路径，最高优先）。
 * - 否则用启动 `--host` 推导的 `publicBase`（`http://<host>:<port>`，由 `host-identity` 给出）。
 *   为什么不再看请求头：同一个实例被不同客户端从不同地址连进来时，按 Host 推导会让「写工具
 *   返回的链接」各说各话——`--host www.example.com` 起服务、从 127.0.0.1 调工具就会拿到
 *   `http://127.0.0.1:7433`，用户点开是错的机器。对外身份必须是**单一来源**。
 * - 两者都没有（`--host localhost` / `0.0.0.0` / `::`，或未开 `--web`）→ 不输出链接。
 * - 子路径仍只来自 `publicUrl`：`base` 恒无路径，否则 `new URL(base).pathname = '/browse'`
 *   会把 `/ki` 整段覆盖掉（真实踩坑，见错误库同名条目）。
 */

import { getWebRuntime, type WebRuntime } from '../mcp-runtime.js';

export interface DocTarget {
  scope: string;
  group: string;
  relation: string;
}

/** SDK 下发的请求上下文（`extra.requestInfo`）；stdio 会话为 undefined */
export interface DocLinkContext {
  requestInfo?: { headers: Record<string, string | string[] | undefined> };
}

/** 取址结果：`base` 恒无路径，`basePath` 为空串或 `/xxx`（去尾 `/`） */
export interface ResolvedBase {
  base: string;
  basePath: string;
}

/**
 * 生成可点开的绝对地址。无法确定时返回 `undefined` —— 调用方**不得**输出空串或占位地址。
 *
 * @param runtime 可选：覆盖进程级快照（仅测试用，避免并行测试互相污染）
 */
export function docUrl(
  target: DocTarget,
  ctx: DocLinkContext,
  runtime?: WebRuntime,
): string | undefined {
  try {
    const { scope, group, relation } = target;
    // 三者任一为空都拼不出可打开的地址（group 为空说明没归一，根目录应是 __root__）
    if (!scope || !group || !relation) return undefined;
    const resolved = resolveBase(ctx, runtime);
    if (!resolved) return undefined;
    const url = new URL(resolved.base);
    url.pathname = `${resolved.basePath}/browse`;
    url.search = new URLSearchParams({ scope, group, relation }).toString();
    return url.toString();
  } catch {
    // 任何异常（非法 Host 字符、URL 构造失败）都按「没有链接」处理
    return undefined;
  }
}

/**
 * 生成记忆页的深链（REQ-20261225-003 · S-02/S-04）：
 * `<base>/governance/memories?scope=<物理库>&id=<memoryId>`，前端 MemoryPage 按 `scope` + `id`
 * 切换顶栏库并自动打开对应记忆详情抽屉。
 * 取址规则与 docUrl 完全一致（同一 resolveBase）；取不到返回 undefined（不输出字段）。
 */
export function memoryUrl(
  target: { scope: string; id: string },
  ctx?: DocLinkContext,
  runtime?: WebRuntime,
): string | undefined {
  try {
    const { scope, id } = target;
    if (!scope || !id) return undefined;
    const resolved = resolveBase(ctx ?? {}, runtime);
    if (!resolved) return undefined;
    const url = new URL(resolved.base);
    url.pathname = `${resolved.basePath}/governance/memories`;
    url.search = new URLSearchParams({ scope, id }).toString();
    return url.toString();
  } catch {
    return undefined;
  }
}

/** 便捷合并：`url` 为 undefined 时结果里不出现该字段 */
export function withUrl<T extends object>(result: T, url: string | undefined): T & { url?: string } {
  return url ? { ...result, url } : result;
}

/**
 * 解析取址根。**仅供单测**直接验证判据（生产代码经 `docUrl` 使用）。
 *
 * @param runtime 可选：覆盖进程级快照（仅测试用）
 * @param _ctx 已废弃：自 REQ-20261214-001 起取址不再看请求头（对外身份是启动时定下的单一来源）。
 *   保留参数是为了不改 3 处工具调用与既有单测的调用形状。
 */
export function resolveBase(
  _ctx: DocLinkContext,
  runtime?: WebRuntime,
): ResolvedBase | null {
  const rt = runtime ?? getWebRuntime();
  // ① 没有前端页面就不可能有可打开的**页面**链接。
  if (!rt.webEnabled) return null;

  // ② 显式配置：整段以它为准（含子路径），不再看启动身份
  if (rt.publicUrl) {
    try {
      const url = new URL(rt.publicUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return { base: url.origin, basePath: url.pathname.replace(/\/+$/, '') };
    } catch {
      return null;
    }
  }

  // ③ 启动身份推导出的基址（域名 / 具体 IP / 127.0.0.1）；`localhost` 与通配为 null
  const publicBase = typeof rt.publicBase === 'string' ? rt.publicBase.trim() : '';
  if (!publicBase) return null;
  try {
    const url = new URL(publicBase);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return { base: url.origin, basePath: url.pathname.replace(/\/+$/, '') };
  } catch {
    return null;
  }
}

