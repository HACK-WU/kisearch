/**
 * route-permissions.ts —— `/api/*` 能力注册表（REQ-20261103-001 · S-03）
 *
 * 白名单 + 默认拒绝：
 * - 只有本表命中的路径才会进入 handler；
 * - 命中但 principal 缺少 capability → 403；
 * - 未命中 → 404（与既有“路径不存在”语义一致）。
 *
 * 新增 `/api` 路由必须同时在本表登记；覆盖率测试会枚举 handler 路由字面量并断言覆盖。
 */

import type { Capability } from './capabilities.js';

export type RouteKind = 'public' | 'authenticated' | 'permission';

export interface RouteMatch {
  kind: RouteKind | 'unknown';
  capability?: Capability;
  /**
   * 该路由用 `?scope=` 指定库，`/api` 闸门需按 query scope 做越权校验（R-04）。
   *
   * 为什么挂在**路由**上而不是 handler 里：此前闸门维护一份路径清单
   * （`mcp-http-api.ts` 的 `p === '/tags' || p === '/doc/list' || …`），与路由表是两份，
   * 新增路由漏改就静默不受 scope 校验（fail-open）。现在从本表派生，标记即唯一来源。
   */
  scopeInQuery?: true;
  /**
   * 会触发**上游模型调用**的路由（#96 · 与 `/mcp` 的 `TOKEN_MODEL_FORBIDDEN` 同口径）。
   *
   * 与「写能力」是两条正交的维度：发起 AI 追问不写数据，但会消耗模型额度并外发知识库片段，
   * 只读 Token 一律拒绝。标记挂在路由上而不是能力上 —— `knowledge.ask` 同时覆盖
   * 「发起 / 停止 / 读记录」，只有**发起**两个（含 SSE）消耗模型，按能力判会连停止与读记录一起拦掉。
   */
  modelConsuming?: true;
  /**
   * 仅管理员本人可调（本机回环 local-admin 或 admin 账号登录会话）。
   *
   * 与 `ops.write` 能力正交：`TOKEN_CAPABILITIES` 保留 `ops.write` 且 token 身份不带
   * owner role，按能力判会放行 Token。`/api` 闸门在能力校验前用它调
   * `isAdminPrincipal`，非管理员（含所有 Token）一律 403 `ADMIN_ONLY`。
   */
  adminOnly?: true;
}

interface Rule {
  method: string;
  test: (path: string) => boolean;
  kind: RouteKind;
  capability?: Capability;
  scopeInQuery?: true;
  modelConsuming?: true;
  adminOnly?: true;
}

function exact(method: string, path: string, kind: RouteKind, capability?: Capability): Rule {
  return { method, test: (p) => p === path, kind, ...(capability ? { capability } : {}) };
}

function pattern(method: string, regex: RegExp, kind: RouteKind, capability?: Capability): Rule {
  return { method, test: (p) => regex.test(p), kind, ...(capability ? { capability } : {}) };
}

/**
 * 带 `?scope=` 的精确路由：登记 + `scopeInQuery` 标记（R-04）。
 * 只用于「按 query scope 取数、需做越权校验」的只读端点。
 */
function queryScoped(method: string, path: string, capability: Capability): Rule {
  return {
    method,
    test: (p) => p === path,
    kind: 'permission',
    capability,
    scopeInQuery: true,
  };
}

/** 带 `?scope=` 的模式路由：登记 + `scopeInQuery` 标记（只读单资源端点） */
function patternScoped(method: string, regex: RegExp, capability: Capability): Rule {
  return {
    method,
    test: (p) => regex.test(p),
    kind: 'permission',
    capability,
    scopeInQuery: true,
  };
}

/** 仅管理员本人可调的路由：`permission` + 指定能力 + `adminOnly` 标记 */
function adminRoute(method: string, path: string, capability: Capability): Rule {
  return {
    method,
    test: (p) => p === path,
    kind: 'permission',
    capability,
    adminOnly: true,
  };
}

/** 仅管理员本人可调的模式路由（动态段） */
function adminPattern(method: string, regex: RegExp, capability: Capability): Rule {
  return {
    method,
    test: (p) => regex.test(p),
    kind: 'permission',
    capability,
    adminOnly: true,
  };
}

/** 仅管理员本人可调且按 `?scope=` 取数的只读路由 */
function adminQueryScoped(method: string, path: string, capability: Capability): Rule {
  return {
    method,
    test: (p) => p === path,
    kind: 'permission',
    capability,
    scopeInQuery: true,
    adminOnly: true,
  };
}

/** 模型消耗型路由：`permission` + 指定能力 + `modelConsuming` 标记 */
function modelRoute(method: string, regex: RegExp, capability: Capability): Rule {
  return {
    method,
    test: (p) => regex.test(p),
    kind: 'permission',
    capability,
    modelConsuming: true,
  };
}

const RULES: Rule[] = [
  // ── 认证（gate 之前已处理；登记用于覆盖率与 public 语义）──
  exact('POST', '/auth/login', 'public'),
  exact('GET', '/auth/me', 'public'),
  exact('POST', '/auth/logout', 'public'),
  exact('POST', '/auth/password', 'authenticated'),

  // ── 任务（动态路径先于通配）──
  exact('GET', '/tasks', 'permission', 'tasks.read'),
  pattern('GET', /^\/tasks\/[^/]+\/log$/, 'permission', 'tasks.read'),
  pattern('GET', /^\/tasks\/[^/]+$/, 'permission', 'tasks.read'),
  pattern('DELETE', /^\/tasks\/[^/]+$/, 'permission', 'tasks.delete'),

  // ── 自己的 MCP Token（所有登录角色可用；Token principal 不在能力表内）──
  { method: '*', test: (p) => p === '/me/tokens' || p.startsWith('/me/tokens/'), kind: 'permission', capability: 'tokens.self' },

  // ── 用户管理（S-04 实现；当前 admin 命中后由分发器 404）──
  { method: '*', test: (p) => p === '/users' || p.startsWith('/users/'), kind: 'permission', capability: 'users.manage' },

  // ── 对话：全局提示词配置 admin-only；清空全部会话 admin-only；其余 chat 路由 chat.use ──
  exact('PUT', '/chat/prompt-config', 'permission', 'ops.write'),
  exact('DELETE', '/chat/conversations', 'permission', 'ops.write'),
  { method: '*', test: (p) => p === '/chat' || p.startsWith('/chat/'), kind: 'permission', capability: 'chat.use' },

  // ── 知识读 ──
  exact('GET', '/health', 'permission', 'knowledge.read'),
  exact('GET', '/search-config', 'permission', 'knowledge.read'),
  /*
   * 带 `?scope=` 的只读路由：`queryScoped` = 路由登记 + `scopeInQuery` 标记。
   * 标记是 `/api` 闸门做 scope 越权校验的**唯一来源**（R-04，2026-12-11）——
   * 此前那里的路径清单是第二份硬编码表，新增路由漏改就静默不受校验。
   * ⚠️ 新增「按 query scope 取数」的只读接口时，必须用 `queryScoped` 登记。
   */
  queryScoped('GET', '/tags', 'knowledge.read'),
  queryScoped('GET', '/doc/list', 'knowledge.read'),
  queryScoped('GET', '/doc/get', 'knowledge.read'),
  queryScoped('GET', '/doc/edit', 'knowledge.read'),
  // AI 资源 · 目录描述（KIAGENTS.md，2026-12-14）：按 query scope 取数，读与写入同文档口径
  queryScoped('GET', '/ai-resources/agents', 'knowledge.read'),
  // 目录 git 同步状态（切片 5）：只读；不 fetch，纯本地状态
  queryScoped('GET', '/ai-resources/sync', 'knowledge.read'),
  // AI 资源 · 上下文注入预览（REQ-20261222-002 · S-05）：按 query scope 取数，与 agents 同口径
  queryScoped('GET', '/ai-resources/context-preview', 'knowledge.read'),
  queryScoped('GET', '/asset', 'knowledge.read'),
  queryScoped('GET', '/import/config', 'knowledge.read'),
  exact('GET', '/import/upload-status', 'permission', 'knowledge.read'),
  exact('GET', '/import/status', 'permission', 'knowledge.read'),
  queryScoped('GET', '/import/incomplete', 'knowledge.read'),
  queryScoped('GET', '/vector/status', 'knowledge.read'),
  // 图集（REQ-20261120-003）：一期只读两端点；写入口是 CLI（不经 HTTP）。
  // 未登记即 404 —— 漏这两行的表现是「页面一直空态 + 路由覆盖率单测转红」。
  queryScoped('GET', '/atlas/status', 'knowledge.read'),
  queryScoped('GET', '/atlas/view', 'knowledge.read'),
  exact('GET', '/embedding/summary', 'permission', 'knowledge.read'),
  exact('POST', '/vector/status/refresh', 'permission', 'knowledge.read'),

  // ── 知识写 ──
  exact('POST', '/doc/edit', 'permission', 'knowledge.write'),
  // 写入目录描述 = 写知识库文档（executeSyncRelation，含向量），与编辑文档同级
  exact('POST', '/ai-resources/agents', 'permission', 'knowledge.write'),
  // 立即同步 / 保存计划 / 删除计划：都改本地工作区或调度台账，写能力同级
  exact('POST', '/ai-resources/sync', 'permission', 'knowledge.write'),
  // REQ-20261214-001：用户显式切换目录分支（改本地工作区 HEAD，与立即同步同级）
  exact('POST', '/ai-resources/sync/branch', 'permission', 'knowledge.write'),
  exact('POST', '/ai-resources/sync/schedule', 'permission', 'knowledge.write'),
  exact('POST', '/ai-resources/sync/unschedule', 'permission', 'knowledge.write'),
  // 文档移动（REQ-20261112-002）：与写入同级。未登记的路由默认 404，漏登记既是"功能不可用"
  // 也会让路由覆盖率单测转红。
  exact('POST', '/doc/move', 'permission', 'knowledge.write'),
  // 文档删除（2026-11-13）：写操作，与写入/移动同级。预检也走同一路由（body.dryRun），
  // 因为它读的是「这篇文档的当前状态」，与 `knowledge.read` 的语义不同（且调用方一定有写权限）。
  exact('POST', '/doc/delete', 'permission', 'knowledge.write'),
  /** 屏蔽文档（REQ-20261210-002）：阅读器 ⋯ 菜单入口；解除在治理侧 /governance/docs/unblock */
  exact('POST', '/doc/block', 'permission', 'knowledge.write'),
  // 回写 Wiki（2026-12-07）：预检只读（不写盘），执行是覆盖写 → knowledge.write。
  // ⚠ 两条都要登记：未登记的路由默认 404，漏一条的表现是「按钮永远弹不出预检」。
  queryScoped('GET', '/doc/wiki-writeback', 'knowledge.read'),
  exact('POST', '/doc/wiki-writeback', 'permission', 'knowledge.write'),
  // AI 修复图表源码（2026-12-11）：不写库但会调用上游模型（外发该块源码），
  // 与写能力同级 + 标记 modelConsuming（只读 Token 一律拒绝）。
  modelRoute('POST', /^\/doc\/fix-diagram$/, 'knowledge.write'),
  // AI 生成/修改目录描述（R2，2026-12-14）：会烧模型额度，与图表修复同级；只产草稿不写库
  modelRoute('POST', /^\/ai-resources\/agents\/generate$/, 'knowledge.write'),
  // 模型配置保存前检查（2026-12-17 · REQ-20261217-001）：不写库但会调用上游模型；
  // 权限与保存 prompt-config 同档（ops.write），只读角色不可调用
  modelRoute('POST', /^\/ai-resources\/model\/check$/, 'ops.write'),
  // 图集（REQ-20261120-003 S-06）：分片上传与卸载都属写入；scope 判定在 handler 内按 body/query 做
  exact('POST', '/atlas/package', 'permission', 'knowledge.write'),
  exact('DELETE', '/atlas/package', 'permission', 'knowledge.write'),
  exact('POST', '/import/upload', 'permission', 'knowledge.write'),
  exact('POST', '/import/run', 'permission', 'knowledge.write'),
  exact('POST', '/import/preflight', 'permission', 'knowledge.write'),
  exact('POST', '/import/retry-incomplete', 'permission', 'knowledge.write'),

  // ── 数据源 ──
  exact('GET', '/datasource/list', 'permission', 'datasource.read'),
  exact('GET', '/datasource/detail', 'permission', 'datasource.read'),
  exact('POST', '/datasource/sync', 'permission', 'datasource.write'),
  exact('POST', '/datasource/schedule', 'permission', 'datasource.write'),
  exact('POST', '/datasource/add-remote', 'permission', 'datasource.write'),
  exact('POST', '/datasource/update', 'permission', 'datasource.write'),
  exact('POST', '/datasource/remove', 'permission', 'datasource.delete'),
  exact('POST', '/datasource/prune', 'permission', 'datasource.delete'),
  exact('POST', '/import/prune', 'permission', 'datasource.delete'),

  // ── 知识视图（REQ-20261104-004 / D2、D6）──
  // 读：所有登录角色（团队共享，D1）；写：所有登录角色，**创建者过滤在 handler 里做**。
  // ⚠ 写不能用 knowledge.write：viewer 也要能建自己的视图（D6）。
  exact('GET', '/views', 'permission', 'views.read'),
  exact('GET', '/views/impact', 'permission', 'views.read'),
  exact('POST', '/views', 'permission', 'views.write'),
  pattern('PATCH', /^\/views\/[^/]+$/, 'permission', 'views.write'),
  pattern('DELETE', /^\/views\/[^/]+$/, 'permission', 'views.write'),

  // ── 知识治理（REQ-20261113-004 · S-06）：30 条，读用 knowledge.read / 写用 knowledge.write ──
  exact('GET', '/governance/lifecycle/list', 'permission', 'knowledge.read'),
  exact('POST', '/governance/lifecycle/apply', 'permission', 'knowledge.write'),
  exact('POST', '/governance/lifecycle/batch-apply', 'permission', 'knowledge.write'),
  exact('GET', '/governance/lifecycle/presets', 'permission', 'knowledge.read'),
  exact('POST', '/governance/lifecycle/presets', 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/lifecycle\/presets\/[^/]+$/, 'permission', 'knowledge.write'),
  exact('GET', '/governance/event-types', 'permission', 'knowledge.read'),
  exact('POST', '/governance/event-types', 'permission', 'knowledge.write'),
  pattern('PATCH', /^\/governance\/event-types\/[^/]+$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/event-types\/[^/]+$/, 'permission', 'knowledge.write'),
  queryScoped('GET', '/governance/event-pack/export', 'knowledge.read'),
  exact('POST', '/governance/event-pack/import', 'permission', 'knowledge.write'),
  exact('GET', '/governance/events', 'permission', 'knowledge.read'),
  exact('POST', '/governance/events', 'permission', 'knowledge.write'),
  // 子路径必须先于单段短路（否则 /events/:id 会先命中）
  // 正在跑分析的事件 id 清单（2026-11-19）：列表行「分析中」标记；漏登记同样是 404
  exact('GET', '/governance/events/running', 'permission', 'knowledge.read'),
  // 事件批量操作（REQ-20261228-002）：必须排在 /events/:id 子路径规则之前；漏登记 = 404
  exact('POST', '/governance/events/batch', 'permission', 'knowledge.write'),
  // 事件归档 / 取消归档（REQ-20261228-002）：写操作；漏登记 = 404
  pattern('POST', /^\/governance\/events\/[^/]+\/archive$/, 'permission', 'knowledge.write'),
  // 关联文档增删（REQ-20261116-004）：漏登记会直接 404（matchRoute 未命中 = unknown = 404）
  // 置顶 / 取消置顶（2026-11-19）：漏登记同样是 404，不是 403
  pattern('POST', /^\/governance\/events\/[^/]+\/pin$/, 'permission', 'knowledge.write'),
  // 标记 / 取消标记（2026-12-28）：漏登记同样是 404，不是 403
  pattern('POST', /^\/governance\/events\/[^/]+\/mark$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/members$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/events\/[^/]+\/members$/, 'permission', 'knowledge.write'),
  // 行内改档（REQ-20261207-001）：写操作；漏登记 = 404，与上面两条同一坑
  pattern('PATCH', /^\/governance\/events\/[^/]+\/members$/, 'permission', 'knowledge.write'),
  // Issue 删除（REQ-20261215-003）：页面行内二次确认后的写操作；漏登记 = 404
  pattern('DELETE', /^\/governance\/events\/[^/]+\/issues\/[^/]+$/, 'permission', 'knowledge.write'),
  // 提交记录删除（REQ-20261215-003 · v6）：单条删除 + 清空全部；漏登记 = 404
  pattern('DELETE', /^\/governance\/events\/[^/]+\/commits\/[^/]+$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/events\/[^/]+\/commits$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/refs\/search$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/governance\/events\/[^/]+\/stage$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/reopen$/, 'permission', 'knowledge.write'),
  // 终止事件 / 继续事件（REQ-20261217-004）：写操作；漏登记 = 404
  pattern('POST', /^\/governance\/events\/[^/]+\/terminate$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/continue$/, 'permission', 'knowledge.write'),
  pattern('GET', /^\/governance\/events\/[^/]+\/refs$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/governance\/events\/[^/]+\/refs$/, 'permission', 'knowledge.write'),
  // 上传文件并挂为参考文档（REQ-20261118-001）：写操作；漏登记 = 404
  pattern('POST', /^\/governance\/events\/[^/]+\/refs\/upload$/, 'permission', 'knowledge.write'),
  // 「AI 查找」结论的固定 / 回读（2026-11-19）：漏登记同 upload —— 曾静默 404「总结未能固定」
  pattern('GET', /^\/governance\/events\/[^/]+\/refs\/find-summary$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/governance\/events\/[^/]+\/refs\/find-summary$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/events\/[^/]+\/refs$/, 'permission', 'knowledge.write'),
  // AI 沉淀（REQ-20261208-001）：启动/停止/确认删除都是写操作；查询状态是读。
  // 确认删除的服务端权限口径是 `knowledge.write` 或 `ops.write`；路由层取更严的
  // `knowledge.write`（`ops.write` 账号在生产都是管理员，未被这条挡住）。
  pattern('POST', /^\/governance\/events\/[^/]+\/sink$/, 'permission', 'knowledge.write'),
  pattern('GET', /^\/governance\/events\/[^/]+\/sink$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/governance\/events\/[^/]+\/sink\/cancel$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/sink\/deletions\/confirm$/, 'permission', 'knowledge.write'),
  /*
   * AI 查找后台运行（2026-12-10）：启动 / 状态 / 停止。
   * 与旧 `refs/search` 同档 `knowledge.read` —— 只读账号也能发起查找（检索是读），
   * 「加入所选」才需要 `knowledge.write`（由 refs 端点门禁）。
   */
  pattern('POST', /^\/governance\/events\/[^/]+\/find$/, 'permission', 'knowledge.read'),
  pattern('GET', /^\/governance\/events\/[^/]+\/find$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/governance\/events\/[^/]+\/find\/cancel$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/governance\/events\/[^/]+\/analyze$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/analysis\/cancel$/, 'permission', 'knowledge.write'),
  pattern('GET', /^\/governance\/events\/[^/]+\/analysis$/, 'permission', 'knowledge.read'),
  // 追问（B2）：提问与读记录都要 knowledge.ask（viewer 有该能力）；
  // 清空是写操作，要求 knowledge.write。
  // 发起追问是**模型消耗型**（#96）：不写数据但会调上游模型 + 外发库内片段，只读 Token 拒绝，
  // 与 `/mcp` 对 `ki_ask` 返回 `TOKEN_MODEL_FORBIDDEN` 同口径。
  modelRoute('POST', /^\/governance\/events\/[^/]+\/analysis\/ask$/, 'knowledge.ask'),
  // 流式追问（SSE）：与普通 POST 同权限，同属模型消耗型
  modelRoute('POST', /^\/governance\/events\/[^/]+\/analysis\/ask\/stream$/, 'knowledge.ask'),
  /*
   * 停止追问（2026-11-24）：与**发起**同权限，而不是跟分析停止一样要 `knowledge.write`。
   * 理由：能发起就能收回 —— viewer 有 `knowledge.ask`，若这里要写权限，
   * 他发起的追问就只能等超时。分析停止之所以要 write，是因为发起分析本身就要 write。
   * ★ 不标 `modelConsuming`：停止不调模型（#96 只拦"发起"，否则连收回都做不到）。
   */
  pattern('POST', /^\/governance\/events\/[^/]+\/analysis\/ask\/cancel$/, 'permission', 'knowledge.ask'),
  // 读追问记录：纯读，不调模型
  pattern('GET', /^\/governance\/events\/[^/]+\/analysis\/ask$/, 'permission', 'knowledge.ask'),
  pattern('DELETE', /^\/governance\/events\/[^/]+\/analysis\/ask$/, 'permission', 'knowledge.write'),
  pattern('POST', /^\/governance\/events\/[^/]+\/analysis\/confirm$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/events\/[^/]+\/analysis\/draft$/, 'permission', 'knowledge.write'),
  // 人工校正三块产物（2026-11-23 · REQ-20261123-001）：整块提交，写操作 → knowledge.write。
  // 与 GET /analysis 同路径不同方法，正则不冲突。
  pattern('PATCH', /^\/governance\/events\/[^/]+\/analysis$/, 'permission', 'knowledge.write'),
  // 整份重置分析（2026-11-23）：清草稿 + 已确认位置 + 断点 + 追问记录，属写操作。
  // 与上面 `/analysis/draft` 并列，正则互斥（一个带 `/draft` 段、一个不带），顺序无关。
  pattern('DELETE', /^\/governance\/events\/[^/]+\/analysis$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/events\/[^/]+\/analysis\/confirmed\/[^/]+$/, 'permission', 'knowledge.write'),
  // 任务计划（事件 #26）：读计划 / 变更历史走 read，提交批量操作走 write；漏登记 = 404
  pattern('GET', /^\/governance\/events\/[^/]+\/plan$/, 'permission', 'knowledge.read'),
  pattern('PATCH', /^\/governance\/events\/[^/]+\/plan$/, 'permission', 'knowledge.write'),
  pattern('GET', /^\/governance\/events\/[^/]+\/plan\/history$/, 'permission', 'knowledge.read'),
  pattern('GET', /^\/governance\/events\/[^/]+$/, 'permission', 'knowledge.read'),
  pattern('PATCH', /^\/governance\/events\/[^/]+$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/events\/[^/]+$/, 'permission', 'knowledge.write'),
  exact('GET', '/governance/docs', 'permission', 'knowledge.read'),
  exact('GET', '/governance/docs/search', 'permission', 'knowledge.read'),
  /** 解除文档屏蔽（REQ-20261210-002）：人工写操作，只在页面侧提供（MCP 无此能力） */
  exact('POST', '/governance/docs/unblock', 'permission', 'knowledge.write'),
  /** 查看已屏蔽文档正文（REQ-20261210-002）：只有能解除的人（写权限）可核对内容 */
  exact('GET', '/governance/docs/content', 'permission', 'knowledge.write'),
  exact('GET', '/governance/trash', 'permission', 'knowledge.read'),
  // 回收站条目的正文快照（2026-11-23）：读操作，与列表同档；漏登记 = 404「接口不存在」
  exact('GET', '/governance/trash/content', 'permission', 'knowledge.read'),
  exact('POST', '/governance/trash/restore', 'permission', 'knowledge.write'),
  exact('POST', '/governance/trash/purge', 'permission', 'knowledge.write'),
  exact('POST', '/governance/trash/sweep', 'permission', 'knowledge.write'),
  exact('GET', '/governance/trash/settings', 'permission', 'knowledge.read'),
  exact('PUT', '/governance/trash/settings', 'permission', 'knowledge.write'),
  exact('GET', '/governance/diagnostics', 'permission', 'knowledge.read'),
  exact('GET', '/governance/counts', 'permission', 'knowledge.read'),
  // ── 知识治理 · 记忆（REQ-20261224-004）：6 条，读 knowledge.read / 写 knowledge.write ──
  exact('GET', '/governance/memories', 'permission', 'knowledge.read'),
  exact('POST', '/governance/memories', 'permission', 'knowledge.write'),
  // 记忆详情打开计数（REQ-20261225-003 · S-04）：只写使用计数元数据，读能力即可
  pattern('POST', /^\/governance\/memories\/[^/]+\/use$/, 'permission', 'knowledge.read'),
  pattern('PATCH', /^\/governance\/memories\/(?!activities$|wiki-candidates$)[^/]+$/, 'permission', 'knowledge.write'),
  pattern('PUT', /^\/governance\/memories\/(?!activities$|wiki-candidates$)[^/]+$/, 'permission', 'knowledge.write'),
  pattern('DELETE', /^\/governance\/memories\/(?!activities$|wiki-candidates$)[^/]+$/, 'permission', 'knowledge.write'),
  exact('GET', '/governance/memories/activities', 'permission', 'knowledge.read'),
  exact('GET', '/governance/memories/wiki-candidates', 'permission', 'knowledge.read'),
  // 记忆导入 / 导出（2026-12-25）：导出读，导入写（knowledge.write）
  queryScoped('GET', '/governance/memories/export', 'knowledge.read'),
  exact('POST', '/governance/memories/import', 'permission', 'knowledge.write'),
  // 记忆单条读取（深链 ?scope=&id= 用）：读权限，按 query scope 鉴权
  // 负向前瞻排除子资源，避免未来新增 GET 子路由被这条单段规则先命中
  patternScoped('GET', /^\/governance\/memories\/(?!activities$|wiki-candidates$|export$|import$)[^/]+$/, 'knowledge.read'),

  // ── Wiki 回写一键开启（REQ-20261223-001）：仅管理员本人（admin 会话 / local-admin），Token 一律 403 ──
  adminQueryScoped('GET', '/wiki-sync/preview', 'knowledge.read'),
  adminRoute('POST', '/wiki-sync/enable', 'ops.write'),
  adminRoute('POST', '/wiki-sync/export', 'ops.write'),

  // ── 运维 / 任务取消 ──
  exact('POST', '/restore/run', 'permission', 'ops.write'),
  exact('GET', '/restore/status', 'permission', 'tasks.read'),
  exact('POST', '/restore/cancel', 'permission', 'tasks.cancel'),
  exact('POST', '/vector/optimize', 'permission', 'ops.write'),
  exact('POST', '/import/cancel', 'permission', 'tasks.cancel'),

  // ── 会话记忆（REQ-20261228-001 · R1/R3/R7/R8/R10）：读 knowledge.read / 写 knowledge.write ──
  // ⚠️ 写路由的 scope 来自 body（非 query），无法标 scopeInQuery：scope 授权由 handler 内的
  //    resolveScopeArg(..., ctx.authScopes) 承担（见 session-memory/http.ts）；mcp-http-api 必须继续透传 authScopes。
  // 知识治理 · 记忆锚点（事件 #28 · T02）：锚点注册 / 改期 / 停用 / 合并 / 撤销仅管理员；
  // review（确认 / 驳回待确认记忆）按记忆维护者开放（用户拍板：不升级为仅管理员）。
  queryScoped('GET', '/governance/anchors', 'knowledge.read'),
  adminRoute('POST', '/governance/anchors', 'ops.write'),
  adminPattern('PATCH', /^\/governance\/anchors\/(?!defaults$|memories$|changes$|review$)[^/]+$/, 'ops.write'),
  queryScoped('GET', '/governance/anchors/memories', 'knowledge.read'),
  queryScoped('GET', '/governance/anchors/defaults', 'knowledge.read'),
  adminRoute('PUT', '/governance/anchors/defaults', 'ops.write'),
  queryScoped('GET', '/governance/anchors/changes', 'knowledge.read'),
  adminRoute('POST', '/governance/anchors/changes/preview', 'ops.write'),
  adminRoute('POST', '/governance/anchors/changes/apply', 'ops.write'),
  adminPattern('POST', /^\/governance\/anchors\/changes\/[^/]+\/undo$/, 'ops.write'),
  exact('POST', '/governance/anchors/review', 'permission', 'knowledge.write'),
  queryScoped('GET', '/session-memory', 'knowledge.read'),
  queryScoped('GET', '/session-memory/consent', 'knowledge.read'),
  exact('PUT', '/session-memory/consent', 'permission', 'knowledge.write'),
  exact('DELETE', '/session-memory/consent', 'permission', 'knowledge.write'),
  queryScoped('GET', '/session-memory/threads', 'knowledge.read'),
  exact('POST', '/session-memory/input-debug', 'permission', 'knowledge.write'),
  exact('POST', '/session-memory/retry', 'permission', 'knowledge.write'),
  exact('POST', '/session-memory/control', 'permission', 'knowledge.write'),
  queryScoped('GET', '/session-memory/memories', 'knowledge.read'),
  pattern('POST', /^\/session-memory\/memories\/[^/]+$/, 'permission', 'knowledge.write'),
  exact('GET', '/session-memory/settings', 'permission', 'knowledge.read'),
  adminRoute('PUT', '/session-memory/settings', 'ops.write'),
  exact('GET', '/session-memory/prompts', 'permission', 'knowledge.read'),
  pattern('PUT', /^\/session-memory\/prompts\/[^/]+$/, 'permission', 'ops.write'),
  pattern('POST', /^\/session-memory\/prompts\/[^/]+\/preview$/, 'permission', 'knowledge.read'),
  pattern('POST', /^\/session-memory\/prompts\/[^/]+\/trial$/, 'permission', 'ops.write'),
  exact('POST', '/session-memory/links', 'permission', 'knowledge.write'),
];

export function matchRoute(method: string, path: string): RouteMatch {
  const upper = method.toUpperCase();
  for (const rule of RULES) {
    if (rule.method !== '*' && rule.method !== upper) continue;
    if (!rule.test(path)) continue;
    return {
      kind: rule.kind,
      ...(rule.capability ? { capability: rule.capability } : {}),
      ...(rule.scopeInQuery ? { scopeInQuery: true as const } : {}),
      ...(rule.modelConsuming ? { modelConsuming: true as const } : {}),
      ...(rule.adminOnly ? { adminOnly: true as const } : {}),
    };
  }
  return { kind: 'unknown' };
}
