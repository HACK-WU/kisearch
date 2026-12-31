/**
 * scope-policy.ts — scope 只读门禁（REQ-20261029-001）
 *
 * 语义：只读 scope **禁止逐条写入正文/分类/归属/事件**（Web / MCP / CLI 单条），但批量更新
 * （`ki import`、数据源同步）、运维通道（clear/delete/restore/rebuild）与本地黑名单屏蔽元数据
 * （`doc-block` / `doc-unblock`）不受限，读侧（检索/浏览/导出/备份）完全不受影响。
 *
 * 两段式挂点（**刻意不是单点**）：
 *   ① HTTP 入口层（本文件 `assertHttpChannelWritable`）：只挡"Web 用户通道"的接口。
 *      —— 因为 `import` op 被三条路径共用：CLI `ki import`（src/import.ts:187）、
 *         Web `/api/import/run`（lib/mcp-http-api.ts:3046）、数据源同步（lib/datasource.ts:1222），
 *         都进 `withScopeWriteLock(scope,'import')`（lib/import.ts:677）。
 *         第二段若拦 `import`，数据源同步会被一并废掉；只做第二段又挡不住 Web。
 *   ② `withScopeWriteLock` 内（本文件 `assertOperationWritable`）：默认拦 + 例外表放行，
 *      覆盖 CLI / MCP / daemon 的全部写路径；判定在**取锁之前**（fail-fast，不排队）。
 *
 * ⚠️ `scope-readonly` 这个 op 本身**不得**经过 `withScopeWriteLock`：
 *    它写的是配置文件（策略本身），若被自身门禁拦下，只读库将永远无法解除（自锁死锁）。
 */

import { loadConfig, isScopeReadonly, scopeReadonlyReason, type KiConfig, type ScopeReadonlyReason } from './config.js';
import { isViewName, getViewMembers } from './scope-view.js';

/** 统一错误码（HTTP body / MCP 文本 / CLI 输出共用） */
export const SCOPE_READONLY = 'SCOPE_READONLY' as const;

export type OperationPolicy = 'exempt' | 'block' | 'unknown';

/**
 * 只读下**仍放行**的 op：批量更新通道 + 数据源管理 + 运维。
 *
 * ⚠️ `import` 必须在列：数据源同步内部即走 `handleDirectImport`（lib/datasource.ts:1222）。
 * Web 的 `/api/import/*` 由第一段（HTTP 通道判定）单独挡。
 */
export const EXEMPT_OPS: ReadonlySet<string> = new Set([
  // 只读库允许撤销会话记忆授权（只清理 consent/线程，不改知识库内容）。
  // 产品口径（2026-12-29 用户确认）：任何具备该库 knowledge.write 的用户均可撤销；覆盖见 test/scope-readonly.test.ts。
  'session-memory-revoke',
  // 批量更新通道
  'import',
  // 数据源（同步/登记/计划/待删候选清理）
  'datasource-sync',
  'datasource-add',
  'datasource-add-remote',
  'datasource-update',
  'datasource-remove',
  'datasource-schedule',
  'datasource-schedule-reset',
  // 数据源待删候选清理（REQ-20261222-001）：数据源 scope 自动只读后，清理必须仍可执行
  'datasource-prune',
  // 运维
  'scope-delete',
  'scope-clear',
  'restore-snapshot',
  'rebuild-vector',
  'migrate-relation-cache',
  // 删除前的只读预检（2026-11-13）：只回答「源文件会不会一起没 / 有没有草稿」，不写任何东西。
  // 只读库在 UI 上已置灰删除按钮，这里放行是为了「同一份代码在只读库也能解释清楚为什么不能删」。
  'doc-delete-precheck',
  // 文档黑名单屏蔽 / 解除（REQ-20261223-001，拍板 2=B、D1=A）：只写本地 group cache 黑名单元数据
  // 并摘/补索引，不改正文与源文件。只读禁的是知识内容变更，不是本地检索黑名单；HTTP/MCP 统一走
  // withScopeWriteLock('doc-block'/'doc-unblock') 触发本豁免与视图门禁。解除仅人工 Web 入口
  // （MCP 无 unblock 工具），仍受 knowledge.write 权限与只读 Token 门禁约束。
  'doc-block',
  'doc-unblock',
  // 知识治理（REQ-20261113-004）：回收站的**彻底删除**与**过期清理**属于垃圾回收——
  // 文档早已不在知识库里，清站不改变"知识库只读"的语义。若一并拦死，只读库的回收站
  // 只会无限增长（用户拍板 2026-11-15）。
  'trash-purge',
  'purge-expired',
  // 索引重建跟随 rebuild-vector（已在放行集）：只读库允许重建索引以修复可见性缺口
  'visibility-rebuild',
]);

/**
 * 只读下**拦截**的 op：逐条写入。
 *
 * 与 {@link EXEMPT_OPS} 一起构成"写入通道登记表"：单测断言两者并集覆盖
 * `withScopeWriteLock` 的全部 op 字面量，新增写通道未登记即测试红（D14）。
 */
export const BLOCKED_OPS: ReadonlySet<string> = new Set([
  'store',
  'bulk-store',
  'sync-relation',
  'bulk-sync-relation',
  'edit-relation',
  'delete-relation',
  'batch-delete',
  'group-create',
  'group-delete',
  'doc-delete',
  'doc-edit-write',
  // 文档移动（REQ-20261112-002）：只读库同样不许搬动归属
  'doc-move-write',
  // 文档删除（2026-11-13）：只读库同样不许删 —— 删除比移动更不可逆
  'doc-relation-delete',
  // AI 沉淀处置的删除（既有通道，2026-12-10 补登记）：同样是删除，只读库拦截
  'sink-disposition-delete',
  // 回写 Wiki（2026-12-07）：覆盖 wiki 仓库里的文件，是"改库内容"的写操作，只读库一律拦
  'doc-wiki-writeback',
  // 知识治理（REQ-20261113-004）：只读库不许改治理状态与文档生命周期
  'event-create',
  'event-update',
  'event-delete',
  'event-transition',
  'event-reopen',
  'event-terminate',
  'event-continue',
  'event-archive',
  'event-auto-archive',
  'event-type-write',
  'trash-move',
  'trash-restore',
  'trash-settings',
  // 档位切换只由 event-transition / 删除链路触发（二者已拦），单独登记防止被直接调用绕过
  'visibility-apply',
  // 外部结论上传（REQ-20261123-009 · S-01）：写事件分析产物，只读库同样不许改结论
  'analysis-import',
  /**
   * 图集安装/卸载（2026-11-25 补登记）。
   *
   * `atlas-upload` / `atlas-remove` 自 2026-11-24 起就在 `/api/atlas/package` 使用，
   * 但漏登记 —— 登记表覆盖单测（scope-readonly.test.ts）因此一直有一条红。
   * `atlas-upload-api` 是 `/open/v1/atlas/package` 的远程通道同款。
   * 三条都属「改库内容」而非批量更新，只读库一律拦。
   */
  'atlas-upload',
  'atlas-remove',
  'atlas-upload-api',
  /**
   * 事件追问记录（2026-11-25 补登记）。
   *
   * `analysis-ask` 写事件的追问 sidecar 文档（追加 / 删除 / 清空轮次），
   * 锁 key 虽是 `askLockKey(scope, eventId)`，写的仍是该库内的数据；只读库必须拦。
   */
  'analysis-ask',
  /**
   * 事件钉住（2026-11-25 补登记）。
   *
   * `event-pin` 修改事件记录的 `pinnedAt` 字段。它刻意不走 `updateEvent`（那条路径带
   * revision 乐观锁），但"改事件"的性质不变，只读库同样不许改。
   */
  'event-pin',
  /**
   * 事件标记（2026-12-28 补登记）。
   *
   * `event-mark` 修改事件记录的 `markedAt` 字段，与 `event-pin` 同性质：改的是库内事件数据，
   * 只读库必须拦（漏登记会被单测判 unknown 报警）。
   */
  'event-mark',
  // 知识治理 · 记忆（REQ-20261224-004）：只读库同禁止逐条写记忆
  'memory-save',
  'session-memory',
  'memory-delete',
  'memory-import',
  // 知识治理 · 记忆锚点（事件 #28 · T02）：锚点注册 / 改期 / 变更与待确认复核
  'memory-anchor',
]);

/** 判定某 op 的归属；`unknown` = 未登记（按拦截处理，并由单测报警） */
export function describeOperationPolicy(operation: string): OperationPolicy {
  if (EXEMPT_OPS.has(operation)) return 'exempt';
  if (BLOCKED_OPS.has(operation)) return 'block';
  return 'unknown';
}

/**
 * 只读写入被拒。
 *
 * message 需**自解释**：MCP 客户端（AI）与脚本只看到这段文本，
 * 必须能据此决定"换库 / 告知用户 / 解除只读"，而不是反复重试。
 */
export class ScopeReadonlyError extends Error {
  readonly code: typeof SCOPE_READONLY = SCOPE_READONLY;
  readonly scope: string;
  readonly action: string;
  /** 只读原因（REQ-20261222-001）：`datasource` = 有数据源锁定；`manual` = 手工只读名单 */
  readonly reason: ScopeReadonlyReason;

  constructor(scope: string, action: string, reason: ScopeReadonlyReason = 'manual') {
    super(readonlyErrorMessage(scope, action, reason));
    this.name = 'ScopeReadonlyError';
    this.scope = scope;
    this.action = action;
    this.reason = reason;
  }
}

/**
 * 解锁出路文案（按原因，REQ-20261222-001）：
 * 数据源锁定 → 先移除数据源，再手动解除或配置 wiki 回写；手动只读 → `ki scope readonly <scope> --off`。
 */
export function readonlyUnlockHint(scope: string, reason: ScopeReadonlyReason = 'manual'): string {
  if (reason === 'datasource') {
    return `先移除数据源（ki datasource remove --scope ${scope} --yes）；移除后可手动解除只读，或配置 wiki 回写自动解除`;
  }
  return `ki scope readonly ${scope} --off`;
}

/**
 * 只读错误文案（按原因分流，REQ-20261222-001）：
 * - 数据源锁定：数据源存在期间禁止解除，给「移除数据源」+「手动解除 / 配置 wiki 回写」两条出路；
 * - 手动只读：保留既有 `ki scope readonly <scope> --off` 出路。
 *
 * 数据源锁定场景**不得**给出可执行的 `--off` 命令（该命令在有数据源时会被拒绝）。
 */
export function readonlyErrorMessage(scope: string, action: string, reason: ScopeReadonlyReason = 'manual'): string {
  if (reason === 'datasource') {
    return `scope "${scope}" 为只读（配置了数据源，数据源存在期间禁止逐条写入；operation=${action}）。`
      + `如确需写入：先移除数据源（ki datasource remove --scope ${scope} --yes），`
      + `移除后可手动解除只读，或配置 wiki 回写自动解除。`;
  }
  return `scope "${scope}" 为只读（operation=${action}）。如确需写入，先执行：ki scope readonly ${scope} --off`;
}

/** 类型守卫：HTTP 层据此映射 409，MCP 层据此透传文案 */
export function isScopeReadonlyError(err: unknown): err is ScopeReadonlyError {
  if (err instanceof ScopeReadonlyError) return true;
  return (err as { code?: string })?.code === SCOPE_READONLY;
}

/**
 * 该 scope 是否只读（展示/门禁用）。
 *
 * ⚠️ 读配置失败时返回 false 并告警：`loadConfig` 自身会沿用 last-known-good
 * （其 `scopeReadonly` 仍是上次成功解析的名单），因此常规情况下保护**不会**因
 * 配置损坏而放开；走到 catch 只可能是"进程启动即无配置"这类极端情形。
 */
export function isScopeReadonlySafe(scope: string, config?: KiConfig): boolean {
  const name = scope?.trim() || 'default'; // 与 resolveScope 口径一致
  try {
    return isScopeReadonly(config ?? loadConfig(), name);
  } catch (err) {
    process.stderr.write(`警告：只读判定读取配置失败，按可写处理：${(err as Error).message}\n`);
    return false;
  }
}

/**
 * 只读原因（安全读配置）：读失败按 `null`（可写）处理，与 {@link isScopeReadonlySafe} 同口径。
 */
export function scopeReadonlyReasonSafe(scope: string, config?: KiConfig): ScopeReadonlyReason | null {
  const name = scope?.trim() || 'default';
  try {
    return scopeReadonlyReason(config ?? loadConfig(), name);
  } catch {
    return null;
  }
}

/**
 * 第二段门禁：op 级判定（在 `withScopeWriteLock` 内、**取锁之前**调用）。
 *
 * @param config 可选，传入可避免重复 `loadConfig()`（每次调用含一次 statSync）
 */
export function assertOperationWritable(scope: string, operation: string, config?: KiConfig): void {
  if (describeOperationPolicy(operation) === 'exempt') return;
  const name = scope?.trim() || 'default';
  const reason = scopeReadonlyReasonSafe(name, config);
  if (!reason) return;
  throw new ScopeReadonlyError(name, operation, reason);
}

/**
 * 第一段门禁：HTTP 通道级判定（**只用于 Web 用户通道的接口**）。
 *
 * 用于 `/api/import/*` 与 `POST /api/doc/edit`。数据源与运维接口不调用此函数。
 * `action` 用于文案（如 `http:/api/import/run`）。
 */
export function assertHttpChannelWritable(scope: string, action: string, config?: KiConfig): void {
  const name = scope?.trim() || 'default';
  const reason = scopeReadonlyReasonSafe(name, config);
  if (!reason) return;
  throw new ScopeReadonlyError(name, action, reason);
}

/** HTTP 409 响应体（三处 handler 共用，避免文案漂移） */
export function scopeReadonlyBody(err: ScopeReadonlyError): {
  ok: false;
  code: typeof SCOPE_READONLY;
  scope: string;
  error: string;
  hint: string;
  reason: ScopeReadonlyReason;
} {
  const reason: ScopeReadonlyReason = err.reason ?? 'manual';
  if (reason === 'datasource') {
    return {
      ok: false,
      code: SCOPE_READONLY,
      scope: err.scope,
      reason,
      error: `该知识库配置了数据源，数据源存在期间为只读，禁止写入与导入。`
        + `如确需写入：先移除数据源（ki datasource remove --scope ${err.scope} --yes），`
        + `移除后可手动解除只读，或配置 wiki 回写自动解除。`,
      hint: '只读库仍可通过数据源同步或 ki import 更新',
    };
  }
  return {
    ok: false,
    code: SCOPE_READONLY,
    scope: err.scope,
    reason,
    error: `该知识库为只读，禁止写入与导入。如确需写入：ki scope readonly ${err.scope} --off`,
    hint: '只读库仍可通过数据源同步或 ki import 更新',
  };
}

// ─── 视图门禁（REQ-20261104-003 / S-03） ───

/**
 * 视图不是知识库：写路径一律拒绝（VIEW_NOT_WRITABLE）。
 *
 * 与只读正交——只读是「这个库不让改」，这里是「这根本不是库」。因此
 * **不参与 `EXEMPT_OPS` / `BLOCKED_OPS` 体系**：只读库的 `import` 放行，
 * 但视图的 `import` 一律拒绝。
 *
 * 为什么必须拦：视图名能通过 `SCOPE_PATTERN` 字符校验，会一路带到
 * `getScopeDataDir()` —— 不拦就会凭空建出 `dataDir/<视图名>/` 并写入。
 */
export class ScopeViewWriteError extends Error {
  readonly code = 'VIEW_NOT_WRITABLE';
  readonly view: string;
  readonly members: string[];
  readonly action: string;

  constructor(view: string, members: string[], action: string, message?: string) {
    super(message ?? ScopeViewWriteError.buildMessage(view, members, action));
    this.name = 'ScopeViewWriteError';
    this.view = view;
    this.members = members;
    this.action = action;
  }

  /** 产物是 per-scope 目录的操作：列出逐库命令，而不是「换一个成员」 */
  private static readonly PRODUCT_CMD: Record<string, string> = {
    'export': 'ki export',
    'backup': 'ki backup',
    'restore': 'ki restore',
    'restore-snapshot': 'ki restore',
    'wiki-backfill': 'ki wiki-backfill',
    'index-optimize': 'ki index-optimize',
    'migrate-relation-cache': 'ki migrate-relation-cache',
  };

  /** 落点是单个知识库的操作：给一个可以直接复制执行的示例 */
  private static readonly WRITE_CMD: Record<string, string> = {
    'store': 'ki store',
    'bulk-store': 'ki bulk-store',
    'sync-relation': 'ki sync-relation',
    'bulk-sync-relation': 'ki sync-relation',
    'edit-relation': 'ki sync-relation',
    'delete-relation': 'ki delete-relation',
    'group-create': 'ki group create "<Group 路径>"',
    'group-delete': 'ki group delete "<Group 路径>"',
    'doc-delete': 'ki doc delete',
    'import': 'ki import',
    'scope-delete': 'ki scope delete',
    'scope-clear': 'ki scope clear',
    'rebuild-vector': 'ki restore <scope> --rebuild-vector',
    'datasource-add': 'ki datasource add',
    'datasource-add-remote': 'ki datasource add',
    'datasource-sync': 'ki datasource sync',
    'datasource-remove': 'ki datasource remove',
    'datasource-schedule': 'ki datasource schedule',
    'datasource-update': 'ki datasource',
  };

  private static buildMessage(view: string, members: string[], action: string): string {
    const product = ScopeViewWriteError.PRODUCT_CMD[action];
    if (product) {
      const lines = members.map((m) => `    ${product} ${m}`).join('\n');
      return `视图 ${view} 暂不支持 ${action}（产物是每个知识库一套目录）。\n`
        + '  请逐库执行：\n' + lines;
    }

    const cmd = ScopeViewWriteError.WRITE_CMD[action];
    const example = cmd ? `\n  请改用其中一个成员，例如：\n    ${cmd} --scope ${members[0]}` : '';
    return `视图 ${view} 是只读聚合，不是知识库，不能作为写入目标（operation=${action}）。\n`
      + (members.length > 0 ? `  它的成员：${members.join('、')}${example}` : '  该视图没有成员。');
  }
}

export function isScopeViewWriteError(err: unknown): err is ScopeViewWriteError {
  return err instanceof ScopeViewWriteError
    || (err as { code?: string })?.code === 'VIEW_NOT_WRITABLE';
}

/**
 * 写路径门禁：`scope` 是视图名则抛 {@link ScopeViewWriteError}。
 *
 * 挂点只有两处，不逐个命令改：
 *   ① `scope-write-lock.ts`（覆盖 CLI / MCP / daemon 的全部写 op）
 *   ② 不经写锁的 CLI 读导出类命令（export / backup / restore / wiki-backfill 等）
 *
 * @param config 可选，传入可复用 `loadConfig()`
 */
export function assertNotScopeView(scope: string, operation: string, config?: KiConfig): void {
  if (!scope) return;
  const cfg = config ?? loadConfig();
  if (!isViewName(cfg, scope)) return;
  // 成员读取失败（如 views.json 损坏）时退化为空列表，不阻断门禁本身
  let members: string[] = [];
  try {
    members = getViewMembers(cfg, scope);
  } catch {
    members = [];
  }
  throw new ScopeViewWriteError(scope, members, operation);
}

/**
 * CLI 入口专用：命中视图名时打印并退出（1），避免每个命令各写一段 try/catch。
 * ⚠️ 含 `process.exit`，**仅供 CLI 命令文件调用**；MCP / HTTP / daemon 用
 * {@link assertNotScopeView}（需要把错误码透传给调用方）。
 */
export function assertNotScopeViewCli(scope: string, operation: string, config?: KiConfig): void {
  try {
    assertNotScopeView(scope, operation, config);
  } catch (err) {
    if (isScopeViewWriteError(err)) {
      process.stderr.write(`错误：${err.message}\n  错误码：${err.code}\n`);
      process.exit(1);
    }
    throw err;
  }
}
