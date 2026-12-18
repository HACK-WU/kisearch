# 轻量技术设计：事件列表展示范围选择与按库分组

- 关联界面方案：`docs/ui-design/event-scope-filter.md`（2026-12-15 已确认）
- 日期：2026-12-15
- 状态：已确认关键技术点（2026-12-15 用户按推荐确认）· 已实现（后端只读多库接口 + 前端范围选择器 / 事件页改造 + 测试；真机走查通过）
- 范围：事件列表页（`web/src/pages/EventsPage.tsx`）+ 治理读接口；不改写接口、不改事件存储、不改其他治理页

## 1. 结论与思路

- 不新增存储、不做多库写入：多库只是**只读展示视图**。
- 后端**复用现有命名视图的聚合分支**（`targets.view` 的逐成员合并、失败分桶、上限截断），新增一个只读多库入口 `scopes=a,b,c`；现有 `scope=a,b` 的 400 契约保持不变。
- 前端为 `EventsPage` 引入三层 scope 语义：**顶栏 scope**（全局，不变）/ **页内展示范围**（新状态）/ **事件所属库**（已有 `eventScope`）；只有需要单库写入的操作使用「当前单选库」。
- 关键收敛点：类型筛选（按类型名跨库）、多库截断（每库各自 limit）、未读缓存（多库不写 scope 级缓存）。

## 2. 后端设计

### 2.1 只读多库目标解析（`src/lib/governance-scope.ts`）

`GovernanceTargets` 增加字段：

```ts
export interface GovernanceTargets {
  requested: string;
  view: string | null;
  /** 新增：显式多库只读（scopes= 参数），与命名 view 互斥 */
  multi: boolean;
  members: string[];
  skipped: { scope: string; reason: string }[];
  truncated: boolean;
}
```

`resolveGovernanceTargets(config, rawScope, { authScopes, rawScopes? })`：

| 输入 | 行为 |
|---|---|
| 有 `scopes` 参数 | 逗号拆分、去空、保序去重；每个必须是**具体物理库**（拒绝视图名、走 `validateScope`）；逐库鉴权（`isScopeAuthorized`，任一无权 → 403 `FORBIDDEN_SCOPE` + missing 列表）；超过 `MAX_MEMBERS=12` 取前 12 + `skipped` + `truncated`；返回 `view:null, multi:true` |
| 同时传 `scope` 与 `scopes` | 400 新错误码 `SCOPE_PARAM_CONFLICT`（登记 `governance-errors.ts` 1706 段 + 契约测试） |
| 无 `scopes` | 走现有逻辑，仅补 `multi:false`；`scope=a,b` 仍 400 `SCOPE_MULTI_UNSUPPORTED`（不动测试） |

成员顺序 = 请求顺序（前端把顶栏 scope 排在首位）；`requested` 存原始 `scopes` 串用于回显。

### 2.2 读接口接入（仅 5 个事件域读端点）

| 端点 | 接入方式 | 响应变化 |
|---|---|---|
| `GET /api/governance/events` | 传 `scopes` | 复用 view 合并字段：`members`/`buckets`/`skipped`/`truncated` + `multi: true`；**多库分支不做全局截断**（见 2.3） |
| `GET /api/governance/event-types` | 传 `scopes` | 复用 view 分支；返回 `types[].scope` / `typeKey=scope:id` + `multi: true` |
| `GET /api/governance/counts` | 传 `scopes` | 复用 view 累加分支；返回合计 + `buckets` + `multi: true` |
| `GET /api/governance/events/running` | 传 `scopes` | 复用 `targets.members.flatMap`；补 `multi: true` |
| `GET /api/governance/events/:id` | 传 `scopes` | 复用 view 的 `evt_` 跨库定位分支；`scope` 回填事件所属库；补 `multi: true`（可选） |

- 各分支条件由 `if (targets.view)` 改为 `if (isAggregateTarget(targets))`（`view !== null || multi`）。
- 写端点不改：继续只收单库 `scope`，`scopes` 不进写路径。
- 鉴权全部在解析层完成，端点内不重复放行。

### 2.3 `/events` 多库分支的合并语义（关键）

现有 view 分支：各成员取 `limit` → 全局排序 → `slice(offset, offset+limit)` 全局截断；按库分组时会让某库被热点库挤出前 100。多库分支改为：

```
for member of targets.members:
  typeId = 若传 typeName：该库 listTypes 里按名字找 id；找不到用 '__none__'（仅置顶免疫后仍有行）
  r = listEvents(member, { status, typeId?, q, limit, offset: 0, docsPreviewLimit, includePinned })
  buckets.push({ scope: member, total: r.total } | { scope: member, error })
  merged += r.items（保持成员顺序与组内顺序）
total = Σ r.total
hasMore = 任一成功成员 r.total > r.items.length
返回 events = merged.map(item => toEventListView(item, member))（不 slice）
```

- 每库各自最多取 `limit`（页面传 100），最多 12 库；首版不支持多库 `offset` 翻页，超限时由 `hasMore` + 现有「已加载 X / 共 Y」提示兜底。
- 命名 view 分支保持原样，不改既有行为与测试。
- 失败库跳过、进 `buckets[].error`，不影响其他库；`buckets` 顺序与 `members` 一致，可用于前端合成「顶栏 scope 的 0 条分组」。
- `q` / `status` / `includePinned` 语义完全沿用 `listEvents`。

### 2.4 多库下的类型筛选（待确认点 1）

- 真实类型按库独立配置，内置 id（`et_1` 等）每库重复；现有 view 的 `type=scope:id` 只查该一个库。
- 推荐：多库分支新增 `typeName` 参数，按**类型名跨库生效**：
  - 每个成员用 `listTypes(member).find(t => t.name === typeName)` 取该库自己的 `typeId`；无此类型的库传 `'__none__'`（普通事件全部不命中，置顶仍按现有免疫语义展示）。
  - 前端多库类型下拉选项 = 合并后按 `name` 去重的类型名。
- 单库与命名 view 保持现状（`type=scope:id`），不改。

### 2.5 错误码

- `SCOPE_PARAM_CONFLICT: 1706`（`scope` 与 `scopes` 同时出现）
- `SCOPE_SELECTION_INVALID: 1707`（`scopes` 为空 / 非法 / 含视图名）
- 同步 `governance-errors.ts` 与 `governance-contract` 编号断言、治理视图测试。

## 3. 前端设计

### 3.1 范围模型与请求目标（`EventsPage.tsx`）

```ts
type EventsRange =
  | { mode: 'follow' }                          // 默认：跟随顶栏 scope
  | { mode: 'all' }                             // 全部有权限的具体库
  | { mode: 'custom'; scopes: string[] };       // 自定义多选

type DerivedTarget =
  | { kind: 'single'; scope: string }           // 单库或命名 view（follow 到 view）
  | { kind: 'multi'; scopes: string[] };        // 只读多库
```

派生规则：

- `follow` → 目标 = 顶栏 `topScope`（可能是具体库或命名视图）；视图时沿用现有平铺聚合，不分组。
- `all` → `useScopeList().data.scopes` 的全部具体库；若顶栏是具体库且在其内，排首位；顶栏是视图时不插视图组（待确认点 4 的边界）。
- `custom` → 与可访问列表取交集；若包含顶栏具体库则强制排首位（用户未勾选则不强行加入）；1 个库 → `single`，≥2 个 → `multi`。
- `isGrouped = kind === 'multi'`；`isViewScope` 仍由响应 `view` 驱动（命名视图）；`isAggregate = isViewScope || isGrouped` 用于写入口禁用与提示。
- 持久化 `range`：写入 localStorage `ki-web:events:scope-range`（`readEventsRange` / `writeEventsRange`），刷新 / 重进保留上次选择；脏数据 / 空自定义选择回落 `follow`（2026-12-15 使用反馈修订，替代原「不持久化」决策）。
- 多库通知收敛（2026-12-15 使用反馈修订）：`isGrouped` 下不再展示「未参与 scope 列表 / 仅合并前 N 个成员库 / 还有更多未显示」等说明，仅保留失败库提示；触发器按钮显示当前范围摘要（`展示范围：{summary}`）。
- 分组展开交互（2026-12-15 追加）：进入新范围首次拿到分组时**只展开第 1 个 scope**，其余默认折叠；点击展开某 scope 时**只自动折叠其下方 scope**（上方状态保持、不自动滚动）；展开组事件区通过 JS 计算 `--gov-scope-body-max` 限高（内部滚动），保证「1 个展开组 + 下方最多 3 个折叠组头」留在列表视口内，其余 scope 向下滚动可见。

依赖拆分：

- `requestScope: string | readonly string[]`：传给 5 个读接口（数组即 `scopes=`）。
- `cacheScope: string | null`：单库/视图目标时 = 实际 scope；`multi` 时 = `null`（见 3.5）。
- `eventScope`：沿用 `detail.event.scope ?? detail.scope`；事件详情、refs、analysis、ask、sink、find、所有事件级写操作只看它。
- `singleWriteScope: string | null`：非聚合目标时的单库名；新建事件、类型 tab 写操作改用它（原来用顶栏 `scope`）。

### 3.2 API 层（`web/src/api/governanceApi.ts`）

```ts
export type ScopeSelector = string | readonly string[];
function scopeParams(s: ScopeSelector): URLSearchParams {
  return typeof s === 'string' ? new URLSearchParams({ scope: s }) : new URLSearchParams({ scopes: s.join(',') });
}
```

- 更新 5 个函数：`listEvents` / `listEventTypes` / `listRunningAnalyses` / `getGovernanceCounts` / `getEventDetail`，首参接受 `ScopeSelector`。
- `GovernanceViewMeta`（以及 counts/running/event-types 返回类型）补 `multi?: boolean`。
- `listEvents` 选项增加 `typeName?: string`（仅多库使用）。
- 其余接口（refs、analysis、写接口、其他治理页）保持 string。

### 3.3 `EventsPage` 调用点改造

| 位置 | 现状 | 改为 |
|---|---|---|
| `loadList`（`EventsPage.tsx:659`） | `listEvents(scope)` / `listEventTypes(scope)` / `getGovernanceCounts(scope)` | 全部传 `requestScope`；多库时 `typeName` 取代 `type` |
| running 轮询（`:391`） | `listRunningAnalyses(scope)` | `listRunningAnalyses(requestScope)`；依赖用 `requestKey` |
| `loadDetail`（`:829`） | `getEventDetail(scope, id)` | `getEventDetail(requestScope, id)`；响应 `d.scope` 已回填真实库，`eventScope` 继续复用 |
| 详情分析轮询（`:927`） | `getEventAnalysis(scope, activeId)` | `getEventAnalysis(eventScope, activeId)`（修正多库/视图下用错库） |
| 深链/上次选中 | `allowShortId = !viewNow` | 聚合（`viewNow || isGrouped`）一律只认 `evt_` id；提示文案补多库 |
| 新建事件（`:2771`） | `createEvent(scope, ...)` | 聚合禁用；否则 `singleWriteScope` |
| 类型 tab 写操作（`:1244` 等） | 用顶栏 `scope` | 聚合禁用（`isAggregate`）；否则 `singleWriteScope` |
| 行/详情类型解析（`:1374` 等） | `types.find(x => x.id === event.typeId)` | 先按 `(scope, typeId)` 匹配再退回 `id`，避免跨库重复 id 取错 |
| 页头徽标 / 计数 / 空态 / 提示条 | 绑定顶栏 `scope` / `isViewScope` | 徽标按范围摘要（库名 / `N 个库` / `全部 N 个库`）；计数取聚合 counts；`viewNotices` 在 `isAggregate` 下展示；空态按范围区分 |
| 依赖数组 | `[scope, ...]` | 统一用 `requestKey`（请求目标串）+ 既有依赖，避免重复 effect；切范围时回收抽屉/编辑态/失效的 `typeFilter` |

### 3.4 分组渲染与选择器

- 渲染分支：
  - `isGrouped === false`：完全沿用现有列表（含命名视图平铺 + 行内库名）。
  - `isGrouped === true`：按派生顺序遍历 `multiScopes`，每组 `events.filter(e => e.scope === scope)`；组内置顶优先、普通区按当前 `sort`；组头 sticky/可折叠，计数=当前筛选下可见条数；**顶栏具体库恒展示且排第一**（0 条也显示组头 + `暂无事件 / 当前筛选下暂无事件`）；其余库仅在有可见事件时显示；失败库不出组，仅提示条；若顶栏库本身失败，组内显示「读取失败」占位。
  - `nextUnreadId` / 首屏选中顺序按分组后的展示顺序计算。
- 选择器：新建 `ScopeRangePicker`（触发器在页头筛选组最左）：
  - 数据来自 `useScopeList()`（全局缓存已有，不新增请求）；只列 `data.scopes` 具体库，排除视图。
  - 顶部快捷项「当前 scope（跟随顶栏）/ 全部知识库」+ 自定义多选（搜索、复选、至少保留 1 个）；面板用 `fixed` 定位与 `pointerdown` 记录 + `click` 判定收起（复用 `ScopeMultiPicker` 既有约定，避免 `.gov-pane` 裁剪与点外误收）。
  - 每库条数：`ScopeInfo` 只有 `openEvents`，显示「未收口 N」（字段缺失则省略），不额外逐库请求（与 demo 的「N 条」文案差异，见待确认点 5）。
  - 多选下类型筛选：选项为 `listEventTypes(multi)` 合并后按 `name` 去重的名称；传 `typeName`（待确认点 1）。
- 样式：把 demo 的 `.gov-scopehead` / `.gov-scopegroup` / `.gov-subgroup` / `.gov-scope-empty` / range 浮层样式迁入 `web/src/styles/governance.css`，全部用现有 `--ki-*` / `--gov-*` token。

### 3.5 未读、本地缓存与侧栏红点（待确认点 3）

现状本机键分两类（`web/src/lib/eventsNotice.ts`）：

- **按事件 id（全局唯一）**：`seenAnalysis` / `seenAsk` / `seenSink` / `seenUpdated` → 多库直接可用，不改。
- **按 scope**：`events-seen-at` / `events:floor` / `events:unread` / `last-event:<scope>` → 只在 `cacheScope != null` 时读写。

规则：

- `follow`（顶栏单库或视图）、`custom` 单选：`cacheScope` = 实际单库/顶栏名，行为与现状一致（基线、未读数、last-event 都写在该 key）。自定义单选操作的是所选库的 key，不影响顶栏 scope 的侧栏缓存。
- `multi`（≥2 库，含 `all`）：`cacheScope = null`
  - 不写 `events-seen-at` / `floor` / `events:unread` / `last-event`，不推进任何 scope 的基线，避免把多库动态污染顶栏 scope 的侧栏红点；
  - **例外（B-1 修复，2026-12-17 / 2026-12-18）**：多库选择虽令 `cacheScope=null`，但侧栏红点按顶栏 scope 判（见 §2 红点三路），故引入 `noticeScopeKey` 作为 scope 级写入/广播门控（取代 `cacheScope`）：
    - 单库 / 视图目标（`follow` 或 custom 单选）= 目标 scope 本身（原逻辑不变）；
    - 多库 + 顶栏是**具体库**：顶栏库在所选集合内时对账它自己（水位取其 buckets 行），否则不对账；
    - 多库 + 顶栏是**命名视图**：额外取 `/counts?scope=<视图>`，仅当 `viewReconcilePlan` 成立（所选集合含视图可访问成员；该视图全部**含事件的**成员都被选中，即未选成员 buckets 确认无事件、无 error、未截断）时对账视图名，水位用视图聚合 `eventsMaxUpdatedAt`（与侧栏同源），未读数只数参与对账的视图成员行；否则完全不动视图键（红点按真实水位如实亮，宁可不灭不误灭）；
    - 视图成员行的内容未读基线取 `max(视图 floor, 成员库 floor)`（`viewRowFloor`），避免只用过视图的用户（成员 floor=0）把未读数误写成 0。
  - 行内未读：分析/追问/沉淀仍走全局 `seen*`；内容未读用**事件所属库自己的 floor**（`readEventsFloor(e.scope)`，0 则不算未读）；
  - 点开事件照常更新 `seen*`；侧栏红点保持顶栏 scope 口径，切回跟随顶栏后由现有逻辑自然对齐。
- `notifyEventsReadChanged(noticeScopeKey)`：`noticeScopeKey=null` 时跳过。

## 4. 状态与边界

| 场景 | 行为 |
|---|---|
| 跟随顶栏（单库） | 与现状完全一致 |
| 跟随顶栏（命名视图） | 与现状完全一致（平铺聚合、行内库名、类型按库前缀筛选） |
| 自定义单选 1 个库 | 单库布局；读/写/计数/类型都落该库；顶栏视觉不变 |
| 自定义多选 / 全部 | 分组只读聚合；新建事件、类型写入禁用；事件级写操作仍落事件所属库 |
| 全部 + 空库 | 空库不出组；顶栏具体库恒出组（0 条 + 暂无事件）；顶栏是视图时不插视图组 |
| 部分库失败 | 现有 `buckets[].error` → 提示条；失败库不出组；其余正常 |
| >12 个库 | 后端截断前 12 + `skipped/truncated`；前端按现有视图提示「还有 N 个库未加载」；顶栏 scope 由前端排首位不会被截 |
| 多选取消最后一个 | 选择器拦截，底部提示「至少保留 1 个知识库」 |
| 范围切换 | 失效的选中事件回落新列表首条；关闭抽屉/删除确认/编辑草稿；失效类型筛选清理；列表重取 |

## 5. 测试与实施拆分

**后端（先做，可独立验收）**

- `resolveGovernanceTargets`：`scopes` 顺序/去重、非法名/视图名拒绝、`scope`+`scopes` 冲突、逐库鉴权 403、12 上限截断、`scope=a,b` 仍 400。
- HTTP 集成：`/events`（buckets、失败隔离、每库 limit、typeName、顶栏空库 bucket）、`/event-types`（typeKey）、`/counts`（合计）、`/events/running`、`/events/:id`（跨库 `evt_` 定位）；契约错误码断言。

**前端（后做）**

- API 参数助手与类型（`scopes` / `multi`）。
- 纯函数单测：范围→目标派生（含顶栏视图边界、顶栏置顶/去重/截断）、分组（顶栏空组、空库隐藏）、未读 floor 选择、typeName 选项去重。
- `EventsPage` 集成回归：`follow` 单库/视图行为不回归、`custom` 单选写落点、`multi` 分组与禁用态、失败/截断提示、深链 `evt_` 匹配。
- 窄屏与深色走查（沿用 demo 的 1440 / 768 / 375 断点）。

## 6. 待确认点（确认后开始实现）

| # | 关键点 | 推荐 | 备选 / 说明 |
|---|---|---|---|
| 1 | 多库下类型筛选 | 按**类型名**跨库（`typeName`；同名的跨库合并，无此类型的库仅可能留置顶） | 沿用现有视图：下拉列 `库 · 类型`，选中即只筛该一个库（会只剩该库分组，和 demo 的「统一生效」不符） |
| 2 | 多库列表截断 | 每库各取 `limit=100`，不做全局截断；`hasMore` 任一库超限即提示；首版不做多库翻页 | 沿用现有全局前 100 截断（热点库可能把其他库挤空） |
| 3 | 未读 / 侧栏口径 | 只有单库/视图目标读写 scope 级缓存；多库（≥2）不写基线/未读缓存，只更新逐条已读（`seen*`）；行内内容未读按事件所属库 floor；**2026-12-17/18 修订**：经 `noticeScopeKey` 对该 scope 自身对账（多库含顶栏具体库 / 顶栏视图且未选成员无事件时），见 §3.5 | 按顶栏 scope 统一记录（会污染顶栏 scope 的侧栏红点/基线） |
| 4 | 顶栏为视图 / 顶栏 scope 置顶 | 顶栏是具体库时：在所选集合内恒置顶，0 条也显示组头+空提示；顶栏是视图时：全部/多选按具体库集合分组，不插视图组 | 也可不支持「顶栏是视图时切多选」（仅允许切回单库），但实现更绕 |
| 5 | 选择器每库条数 | 用 `ScopeInfo.openEvents` 显示「未收口 N」，缺失则省略（不请求额外接口） | 去掉选择器里的条数（demo 的「N 条」拿不到全量总数） |

> 若无异议，按表内「推荐」全部定稿即可开始实现；后端（多库只读接口 + 测试）与前端（范围选择器 + `EventsPage` 改造）分两批落地。
