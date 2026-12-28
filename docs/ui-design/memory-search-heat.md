# 界面布局方案：记忆页冷热治理 · 搜索页来源分区与记忆展示

- 需求：`CodeWikiHub/kisearch/requirements/2026-12-25-记忆检索分区与冷热治理/`（REQ-20261225-003，v10，设计中）
- 输入来源：已确认的 S-04 / S-01 设计（`design/DESIGN.md`、`_S04_记忆页冷热与深链_DESIGN.md`、`_S01_检索分区与来源过滤_DESIGN.md`）+ 现状代码直读（`web/src/pages/MemoryPage.tsx`、`web/src/pages/SearchPage.tsx`、`web/src/styles/memory.css`、`web/src/styles/ki.css`、`web/src/components/HeatLegend.tsx`、`web/src/lib/heatDisplay.ts`）+ 既有记忆页已确认基线 `CodeWikiHub/kisearch/requirements/2026-12-24-知识治理记忆管理/demo/ui/memory-governance/index.html`
- 日期：2026-12-25
- 状态：**已应用到前端**（2026-12-25，仅改前端；demo `demo/memory-search-heat/index.html` 已确认；落点与缺口见 §10）
- 视觉基线：`ui-tools/design-reference` 版本 **1.2.0**（brownfield-extraction ← `ki.css`，暖中性 + 深绿强调）
- 风格工具：已有参考库且本次不探索新风格 → 按规约跳过安装 / 加载风格 skill，直接以参考库 token 为基线

## 1. 输入与范围

| 项 | 内容 |
|---|---|
| 输入类型 | 需求描述 + 已确认的技术设计（PM 报告 REQ-07/08 与 S-01 REQ-01/02/03 已拍板） |
| 目标设备 | 桌面优先、自适应；沿用记忆页现有 1200 / 1080 / 960 / 640 断点与搜索页既有断点 |
| 技术栈约束 | 现有 React + `ki.css` / `governance.css` / `memory.css`；demo 为单文件零构建 HTML + CSS 变量 + 原生 JS |
| 设计范围 | P1 记忆页（记忆列表）：冷热过滤行、标题列 / 卡片冷热徽标、筛选 chips 冷热项、空态变化、视图只读提示、深链 `?scope&id` 自动打开详情；P2 搜索页：来源切换（全部 / wiki / 记忆）、结果按来源分区、记忆条目展示（title + 锚点 + 正文，不展示关键词）、记忆上限与截断提示 |
| 不在范围 | 记忆编辑 / 详情 / 变动记录抽屉内部（沿用 REQ-20261224-004 已确认基线，不改）；统计卡与分页；搜索页参数区（Tags / Threshold / Timeout / Limit / 高亮）；`ki_recall` 与 AI 查找总结（纯文本总结，无新增 UI 区块）；后端实现 |

### 页面清单与信息优先级

| 页面 / 区块 | 目的 | 首要信息 | 次要信息 |
|---|---|---|---|
| P1 记忆页 · 记忆列表 | 看记忆冷热并可按冷热筛选 | 记忆标题（带冷热徽标）、锚点、正文摘要 | 冷热过滤行、现有 tab / 锚点 / 检索词 / 未解析筛选、关联、变动、操作 |
| P2 搜索页 · 结果区 | 一次搜索同时看 wiki 与记忆，并可只看其一 | 来源切换（全部 / wiki / 记忆）、wiki 结果行、记忆分区（标题 + 锚点 + 正文） | 结果计数（wiki / 记忆分开）、记忆上限提示、分数条 |

## 2. 布局设计

### 2.1 P1 记忆页 · 记忆列表（桌面 ≥1081px，预期态）

布局模式：沿用「左侧应用导航壳 + 单列流式主区」；仅在 6 列表格卡上方新增一行冷热图例，表格标题列内部加冷热徽标（不新增列）。

```text
┌─ 顶栏：< 记忆  [AI对话][AI设置][● 服务][kisearch ▾][管理员 ▾] ─┐
│ 页头 [kisearch] 内置分组 __memory__ … [导入记忆][导出记忆][刷新] │
│ [记忆列表 14] [上下文预览] [本地工作空间 1]                      │
│ ┌ 记忆统计与动态 … 窗口[24h|7d|30d|全部] [新增与变更记录] ┐      │
│ │ [总数 12][新增 2][变更 1][关联待处理 1]                │      │
│ └────────────────────────────────────────────────────────┘      │
│ ①[全部 12][新增 2][变更 1] 锚点[全部锚点▾] [搜索…][查询]     │
│   ②冷热 ●新兴热 ●热 ●常温 ●冷 ○默认             [+ 新建记忆]  │
│ ┌ gov-card ────────────────────────────────────────────────────┐ │
│ │ 记忆标题 / 关键词       │记忆锚点│正文摘要│关联wiki│最近变动│操作│ │
│ │ ③●新兴热 记忆标题A      │【处理】│……      │2 篇    │…      │…   │ │
│ │   关键词 chips          │        │        │        │       │    │ │
│ │  ●热     记忆标题B      │【处理】│……      │0 篇    │…      │…   │ │
│ │  ●常温   记忆标题C      │【兜底】│……      │1 篇    │…      │…   │ │
│ │  ●冷     记忆标题D      │【兜底】│……      │0 篇    │…      │…   │ │
│ │          记忆标题E      │【兜底】│……      │0 篇    │…      │…   │ │
│ │  （无调用：不染色）     │        │        │        │       │    │ │
│ └───────────────────────────────────────────────────────────────┘ │
│ ④ 分页：共 12 条 / 每页 10 条 / ‹ 1 2 ›                          │
└─────────────────────────────────────────────────────────────────┘
```

锚点说明：

| 编号 | 元素 | 规格 |
|---|---|---|
| ① | 现有工具条 | 不变（复用 `#memToolbar`，36px 高 / 14px 字号，右操作组贴右） |
| ② | 冷热过滤（新增，已改为与搜索栏同一行） | 复用 `HeatLegend`（`showScopeSelect=false`，隐藏「分组 / 文档 / 全部」），只保留 5 档图例 + 「默认」；位置在工具条内 **搜索框 / 查询 之后、右操作组（+新建记忆）之前**，与搜索框同一行（窄屏随 `.gov-toolbar` 折行）；本地过滤，不写 URL、不调后端 `heat=`。同时移除正常态的「混合检索 · 内置标签限定」提示胶囊（仅向量降级为全文时保留「全文检索（已降级）· 标签限定」） |
| ③ | 冷热徽标（新增） | 放在标题文字之前（与标题按钮同行、`margin-right: 6px`）；复用 `ki-doc-heat-badge ki-heat-<heat>`（文字 + 颜色，`emerging` 前带小圆点）；`unused` 不渲染徽标（不染色） |
| ④ | 分页 | 不变 |

- 表格列宽不变（`25% / 14% / 24% / 12% / 12% / 13%`）；标题列内徽标与标题按钮同排（`display: inline-flex` 包裹，标题过长时标题文字省略、徽标不缩）。
- 冷热过滤行视觉与浏览页底部图例同源：一行 `--ki-color-bg-secondary` 底 + 边框，左侧「冷热」标签、右侧 5 档图例项（`margin-left:auto`，与浏览页一致）；窄屏时 5 档 + 默认折行。
- 选中态：点击某档位只保留该档记忆，该档图例项背景 `color-mix(primary 10%)` + 主色字 650（同浏览页）；再点一次或点「默认」清除。冷热过滤与现有 tab / 锚点 / 检索词 / 仅看未解析 **AND** 叠加。
- 筛选 chips（现有 `mem-filter-chips`）：新增 `冷热 = 热` 等一项（可点击移除），与 `锚点 = X` / `检索词 = X` / `仅看关联未解析` 同排。
- 视图（只读聚合）下计入正常展示（只读不影响冷热只读）；深链 `?scope&id` 与顶栏 scope 不同时切换后打开该记忆详情抽屉。

#### 2.1.1 记忆页 · 窄屏卡片（≤1080px，预期态）

```text
┌ 记忆卡片 ─────────────────────────────────┐
│ ③●新兴热  记忆标题A  【处理】             │
│  关键词 chips                              │
│  正文摘要（最多 3 行）                     │
│  关联 2 篇 · 新建 · 12-25 10:30            │
│ ──────────────────────────────────────── │
│                              [详情][编辑][删除]│
└──────────────────────────────────────────┘
```

- 徽标与标题同排在 `.mem-mcard__top` 内（标题按钮前）；锚点按钮维持在右侧。
- 冷热过滤行在卡片列表上方同位置，不随卡片变化。

#### 2.1.2 记忆页 · 筛选后无结果 / 深链异常（预期态）

```text
┌ 空态（冷热过滤后无结果） ──────────────────────┐
│            [图标]                               │
│         没有符合筛选条件的记忆                   │
│ 当前冷热「热」与 tab / 锚点 / 检索词下没有命中   │
│ 可清除筛选，或新建一条记忆                       │
│              [清空筛选]  [+ 新建记忆]            │
└────────────────────────────────────────────────┘
```

- 空态判定加入 `heatFilter !== undefined`（现有 `hasFilter` 条件追加冷热项）；清空筛选一并清掉冷热档位。
- 深链 `id` 不存在 / 已删除：回落到列表，toast 提示「该记忆不存在或已删除」（复用统一 Toast，info tone）。

### 2.2 P2 搜索页 · 来源切换与记忆分区（桌面 ≥1081px，预期态）

布局模式：沿用现状（左目录 + 右结果）不变；只在搜索栏增加来源分段控件，在结果卡内把「检索结果」拆为 wiki 分区与记忆分区。

```text
┌─ 搜索页 ─────────────────────────────────────────────────────┐
│ ┌ 搜索表单 ───────────────────────────────────────────────┐ │
│ │ [输入自然语言查询…_______________] [清空]                 │ │
│ │  ①[全部|wiki|记忆]  [混合|全文]  [搜索]                   │ │
│ │ Tags：全部 / arch / api …                                │ │
│ │ Threshold ──●── 0.02   Timeout [3]s   Limit [10]  高亮 ●  │ │
│ └──────────────────────────────────────────────────────────┘ │
│ ┌ 检索结果 ───────────────────────────────────────────────┐ │
│ │ RESULTS 检索结果   ②3 条 wiki · 2 条记忆   0.42s         │ │
│ │ ── ③ wiki ───────────────────────────────────────────── │ │
│ │ [1] 文档名  group/path  RAG #tag        0.032   ▁▁▁▁▁   │ │
│ │     命中片段……                                           │ │
│ │ [2] 文档名  group/path  RAG #tag        0.028           │ │
│ │ ── ④ 记忆 · 最多 5 条 ───────────────────────────────── │ │
│ │ [1] 记忆标题  【锚点】                       0.031       │ │
│ │     正文内容（≤500 字，超长以 … 结尾）       ▁▁▁▁       │ │
│ │ [2] 记忆标题  【锚点】                       0.028       │ │
│ │     正文内容…                                            │ │
│ └──────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────┘
```

锚点说明：

| 编号 | 元素 | 规格 |
|---|---|---|
| ① | 来源切换（新增） | 复用 `.ki-segmented`（与「混合 / 全文」同款），三段「全部 / wiki / 记忆」，默认「全部」；`aria-label="检索来源"`；选择后随下一次搜索请求 `source` 参数；切换时不清空结果（等用户点搜索），`source=memory` 时隐藏/禁用 Tags 行（tags 只作用于 wiki） |
| ② | 结果计数 | `{wiki 条数} 条 wiki · {记忆条数} 条记忆`（任一区为 0 时省略该段；单区时退回「{N} 条结果」），后接原有耗时 / 覆盖库数 |
| ③ wiki 分区 | 新增分区头 | 一行小标题 `wiki` + 条数（复用 `doc-search__group-head` 样式语言：11px / 650 / 字距 .04em / subtle 色，左右内距 20px）；分区内沿用现有 `.ki-qr-item` 行（排名、标题、路径徽标、原文、tags、分数条不变） |
| ④ 记忆分区 | 新增分区头 + 记忆行 | 分区头 `记忆 · 最多 {memory_limit} 条`；记忆行**不使用** `.ki-qr-item`（无 `memoryId`、无 `RAG`、无 tags、无路径徽标）；行结构：左侧排名方块（`.ki-qr-rank`）→ 正文列（标题 17px 680 + 锚点 `【锚点】` 主色 chip + 正文 3 行截断）→ 右侧分数（`.ki-qr-score`）；不可点击跳转文档（无详情 URL），整行非按钮、无 hover 手型 |

记忆行细节：

- 标题：`title`（17px，680，`--ki-color-text`）；锚点在标题右侧：`mem-anchor-btn` 同款浅主色底 + 主色字 11px 600（不可点击，用 `span` 呈现，避免误以为可筛）。
- 正文：`content`（14px，`--ki-color-text-muted`，行高 1.75，`-webkit-line-clamp: 3`），超长截断带 `…`；右上角可给 tooltip 提示被截断（`truncated: true`）。
- 分区空态：某区为 0 条时**整区不渲染**（不出现空分区头）；两区都 0 条时显示现有「未找到相关内容」空态。
- 记忆分区行间分隔沿用 `1px solid var(--ki-color-border)`，hover 轻底色（与 wiki 行一致，但不呈现手型指针）。
- 窄屏（≤640px）：来源分段控件在搜索栏同排折行；记忆行副标题（标签）折到第二行；分数区移到行尾下方。分区头保持一行。

## 3. 组件状态

| 组件 | 默认 | 悬停 | 聚焦 | 禁用 / 空 / 错误 |
|---|---|---|---|---|
| 冷热图例项（记忆页） | `ki-tree-heat-legend__item` 文字 + 7px 色点（emerging 圆点 / hot / warm / cold 方点 / 默认白点描边） | `--ki-color-hover` 底 + 正文色 | 2px 主色焦点环 | 选中态 `is-active`（10% 主色底 + 主色字 650）；点击已选档位取消；「默认」在无过滤时 `is-active` |
| 冷热徽标（记忆标题前） | `ki-doc-heat-badge ki-heat-<heat>`，11px 600，1px 同色描边，圆角 4px，高约 18px；`emerging` 前置 5px 橙圆点 | — | 不可聚焦（纯展示，`title` 用 `heatTitle()` 文案，如「热：高频使用（不含新兴热）」） | `unused` 不渲染；旧数据缺 `heat` 按 `unused` 不渲染 |
| 记忆链接形标题按钮 | 现状 `mem-title-btn` 不变（13.5px 650） | 主色下划线 | 焦点环 | 徽标放在按钮左侧的 flex 行内，不改变按钮点击区 |
| 筛选 chip「冷热 = 热」 | 现有 `mem-filter-chip` 样式（24px 高，边框 + 白底 + 11px） | 主色边框 + 主色字 | 焦点环 | 点 × 移除该筛选项，清空其他筛选项时一并清掉 |
| 来源分段控件（搜索页） | `.ki-segmented`（3px 内距、1px 边框、圆角 6px）；选中 10% 主色底 + 主色字 650 | 未选中项文字转正文色 | 2px 主色焦点环 | `source=memory` 时 Tags 行禁用（opacity .45 + tooltip「仅作用于 wiki 结果」） |
| 记忆分区行（搜索页） | 白底、无 hover 指针；标题 / 锚点 / 正文 / 分数 | 轻背景 `--ki-color-bg-secondary`（与 wiki 行一致，仅视觉） | — | 无跳转；`truncated` 时正文末尾 `…`，tooltip「正文已截断（写入时限 2000 字，查询最多展示 500 字）」 |
| 结果计数（搜索页） | `3 条 wiki · 2 条记忆` | — | — | 某区 0 条时省略该段；记忆被限额截断时补 `（共 N 条）`（来自 `memoryTotal`） |
| 记忆页空态（冷热过滤后） | 图标 + 「没有符合筛选条件的记忆」+ 说明 + 「清空筛选」+「＋ 新建记忆」 | — | 焦点环 | 清空筛选按钮同时清冷热档位与现有其余筛选 |

## 4. 视觉 token

全部复用 `ui-tools/design-reference/tokens.css`（= `web/src/styles/ki.css`），**不新增色值**；仅引用既有热冷 token。

| token | 值 | 用途 |
|---|---|---|
| `--ki-color-bg` / `--ki-color-surface` / `--ki-color-bg-secondary` | `#f5f6f3` / `#ffffff` / `#f9faf8` | 页底 / 卡片 / 图例底与结果行 hover |
| `--ki-color-border` / `-strong` | `#e1e7e1` / `#c8d3c9` | 分区线 / 输入边框 |
| `--ki-color-primary` / `-soft` | `#2d6755` / `#e8f3ed` | 选中态 / 锚点 chip / 焦点环 |
| `--ki-color-text` / `-muted` / `-subtle` | `#202b27` / `#4e5f56` / `#61716a` | 标题 / 正文 / 辅助 |
| `--ki-heat-emerging` | `#d06b16`（暗色 `#e88a3c`） | 新兴热徽标与圆点 |
| `--ki-heat-hot` | `#c9422f`（暗色 `#e2725b`） | 热徽标 / 图例点 |
| `--ki-heat-warm` | `#f5c211`（暗色 `#ffd23f`） | 常温徽标 / 图例点 |
| `--ki-heat-cold` | `#8ab8dc`（暗色 `#6fb3d9`） | 冷徽标 / 图例点 |
| `--ki-color-hover` | `rgba(26,58,41,.045)` | 图例项 hover |
| `--ki-radius-sm / md / lg / tag / track` | `6 / 10 / 14 / 4 / 999px` | 分段、卡片、徽标圆角 |
| `--ki-font-size-xs / sm / md / lg / xl` | `11 / 12 / 14 / 15 / 17px` | 徽标 / 说明 / 正文 / 标题 |
| `--ki-shadow-1` / `--ki-shadow-2` | 既有阴影 token | 分段选中白卡 / 浮层 |
| `--ki-motion-fast` | `150ms` | 图例项 hover / 过渡 |

图标沿用 `web/src/components/icons.tsx`（无新增图标）；冷热徽标为文字徽标（非仅颜色，灰度可读）。

## 5. 响应式规则

- **≥1200px**：记忆页工具条单行；冷热过滤行单行；表格 6 列全展示；搜索页搜索栏「清空 / 来源分段 / 混合|全文 / 搜索」同排。
- **1081~1199px**：统计卡 2×2（现状）；记忆表格仍 6 列；冷热徽标与标题同排，标题省略。
- **≤1080px**：记忆页表格切卡片列表（`.mem-mcards`），卡片标题行含冷热徽标；冷热过滤行保留在卡片上方，可折行。
- **≤960px**：记忆页抽屉全宽（现状）；搜索页左栏目录折叠（现状）。
- **≤640px（375）**：记忆页工具条折行（现状），冷热过滤行 5 档 + 默认折两行；搜索栏输入框独占一行，来源分段 + 模式分段 + 搜索按钮排第二行（`flex-wrap`）；记忆分区行标题与锚点折行、分数区换到行尾下方；分区头不折行。

## 6. UI 参考库与基座来源

- 参考库 `ui-tools/design-reference/` 版本 **1.2.0**（brownfield-extraction ← `web/src/styles/ki.css`）；本次使用 `tokens.css` 基线与 `detail-drawer` / `notice` 规格（不新增参考组件）。
- 实现基座（前端落地时不照搬 demo）：`MemoryPage.tsx`（现有工具条 / 表格 / 卡片 / 空态 / filterChips）、`SearchPage.tsx`（`ki-search-bar` / `ki-query-options` / `ki-results` / `ki-qr-item`）、`ki-doc-heat-badge`（`ki.css:1805`）、`HeatLegend` + `heatDisplay.ts::HEAT_LEGEND / matchesDirHeat / filterDocsByHeat`、`memory.css` 的 `mem-*` 局部变量。
- 偏离记录：① 冷热图例在记忆页放在工具条下方（浏览页在目录卡底部），因为记忆页是单列流式、无左栏目录，放在表格卡底部离筛选区过远；② 记忆分区行不复用 `ki-qr-item` 的点击跳转与 `RAG` / `tags` 元信息（查询结果不带 `memoryId/scope/relation`，不可跳转文档）；③ demo 中的演示开关条不落地。

## 7. 待确认事项

| 编号 | 事项 | 当前方案 | 状态 |
|---|---|---|---|
| U-01 | 记忆页冷热图例位置：工具条下方一行 vs 表格卡底部（浏览页位置） | 工具条下方一行（见 §2.1 ②） | 待确认 |
| U-02 | 冷热徽标位置：标题列前（不新增列） vs 新增「冷热」列 | 标题文字前小徽标（复用 `ki-doc-heat-badge`） | 待确认 |
| U-03 | 搜索页来源控件位置：搜索栏内（与 混合/全文 同排） vs 参数区一行 | 搜索栏内 `.ki-segmented` 三段（见 §2.2 ①） | 待确认 |
| U-04 | 记忆分区行是否展示分数（score）与排名方块 | 显示排名 + 分数（与 wiki 行同构，便于对照排序） | 待确认 |
| U-05 | 记忆分区是否带「查看全部记忆 →」入口（跳记忆页） | 本轮不做（记忆页未带查询词深链；后续可加） | 待确认 |

## 8. demo 与验证记录

- demo：`demo/memory-search-heat/index.html`（单文件、零构建、无外链；由已确认记忆页 demo 派生，复用其基座样式，仅新增 `.mem-heat-row` / `.ki-tree-heat-legend__item` / `.ki-doc-heat-badge` / `.ki-search-*` / `.ki-qr-*` / `.ki-results*` 局部样式与搜索页脚本）。
- 覆盖状态：
  - 记忆页：默认态（5 档徽标：新兴热带圆点 / 热 / 常温 / 冷，无调用不染色）+ 冷热图例过滤（点档位筛选、产生「冷热 = 热 ×」chip、点「默认」清空）+ 与 tab / 锚点 / 检索词 / 仅看未解析 AND 叠加 + 冷热过滤后空态 + 窄屏卡片（≤1080px）标题前徽标 + 视图只读 / 只读账号 / 向量降级提示（沿用原 demo）。
  - 搜索页（左侧「语义搜索」进入，重命名原 `navSearch` 入口）：来源切换「全部 / wiki / 记忆」、混合 / 全文切换、Tags 仅作用于 wiki（`source=memory` 时整行置灰不可点）、Threshold / Limit、按来源分区（wiki 分区沿用 `.ki-qr-item`；记忆分区独立标题「记忆 · 最多 5 条」，行内仅标题 + `【锚点】` + 正文 ≤500 字截断，无关键词 / RAG / tags / 路径徽标、不可跳转）、某区 0 条不渲染分区头、两区皆空显示「未找到相关内容」。
- 浏览器实测（headless Chromium 1243，`file://` 打开；截图 `/tmp/heat-*.png` 未入库）：
  - 1440：记忆页徽标 10 个（首页 10 条中 10 条带徽标）、图例 5 项；点「热」过滤后表格 3 行 + chip「冷热 = 热」；点「默认」恢复 10 行。
  - 搜索页「套餐」：全部 = 3 wiki + 4 记忆；仅 wiki = 3 wiki + 0 记忆；仅记忆 = 4 记忆 + 0 wiki。
  - 375 / 768：`scrollWidth - innerWidth = 0`（无横向溢出）；768 卡片形态卡片内徽标 10 个；深色主题正常；控制台 / 页面报错 0。
- 验证中修掉：搜索页分数条被 `.ki-results{overflow:hidden}` 裁切（补 `min-width:76px`）；Tags 行在 `source=memory` 下需整行置灰（改用 `.ki-query-option[data-disabled]`）。

## 9. 待确认与后续步骤

1. U-01 ~ U-04 已按 demo 默认方案确认落地（图例在工具条下方、徽标在标题前、来源控件在搜索栏内、记忆行保留排名 + 分数）。
2. **待办**：demo 归档至需求目录 `demo/ui/memory-search-heat/` 并登记版本（未做）；后端 S-01/S-02/S-04 接口缺口见 §10，前端按契约已接好但旧 daemon 下无数据。

## 10. 前端落地映射（2026-12-25，仅前端）

| 设计项 | 落点文件 | 说明 |
|---|---|---|
| 记忆模型 `heat` + `heatFilter` | `web/src/lib/memoryModel.ts` | `MemoryListView` 加可选 `heat` / `relationKey`；`MemoryListFilter` 加 `heatFilter`，`filterMemoryList` 精确匹配（无 `heat` 按 `unused`） |
| 冷热图例组件扩展 | `web/src/components/HeatLegend.tsx` | 新增可选 `showScopeSelect`（默认 `true`，浏览页 / `GroupTreePanel` 零改）、`subjectLabel`、`className` |
| 记忆页冷热行 + 徽标 + 深链 | `web/src/pages/MemoryPage.tsx` | 工具条下 `HeatLegend`（`showScopeSelect={false}`）；标题行 `heatBadge(m)`；chips 增「冷热 = X」；空态 / `resetFilters` / 切 scope 清冷热；`?scope&id` 深链自动打开详情（`scopeError` 校验 + 找不到提示） |
| 搜索页来源切换 + 分区 | `web/src/pages/SearchPage.tsx` | 搜索栏 `.ki-segmented` 来源三段（全部 / wiki / 记忆）；`kiSearch` 传 `source`；结果按 `ki-doc-search__group` 分区；记忆分区行 `ki-qr-item--mem`（仅标题 + 锚点 + 正文）；`source=memory` 时 Tags 行置灰不可点；计数分来源、两区皆空才显示空态 |
| MCP 客户端契约 | `web/src/api/mcpClient.ts` | `SearchSource` / `MemorySearchHit`；`SearchResult` 加 `memories?` / `memoryTotal?`；`kiSearch` 加 `source?` / `memoryLimit?` → `memory_limit` |
| 样式 | `web/src/styles/memory-search.css`（新增，两页引入） | `.ki-results .ki-doc-search__group*`、`.ki-qr-item--mem`、`.ki-mem-anchor`、`.mem-heat-row` / `.mem-heat-legend`、`.mem-title-row` |
| 测试 | `web/test/memory-search-heat-ui.test.mjs`（新增 13 项） | 冷热筛选纯函数、HeatLegend 可选范围、记忆页徽标 / chips / 深链、搜索页分段 / 记忆分区 / Tags 禁用、客户端契约 |

**数据接入点（mock → 真实）**：
- 记忆页冷热：`GET /api/governance/memories` → `items[].heat`（后端 S-04 待补；缺省按 `unused` 不染色，不报错）。
- 记忆详情查看计数：`POST /api/governance/memories/:id/use`（后端 S-04 待补，前端当前未调用）。
- 搜索记忆分区：`ki_search` 的 `memories` / `memoryTotal`（后端 S-01 待补；旧 daemon 不返回时记忆分区不渲染、`source` 参数被忽略）。

**接口缺口（交后端 S-01 / S-04）**：`ki_search` 需接受 `source`（all / wiki / memory）与 `memory_limit` 并返回 `memories[]`（title / anchor / content ≤500 字 / score / truncated?）+ `memoryTotal`；`GET /api/governance/memories` 需每条返回 `heat`；新增 `POST /api/governance/memories/:id/use`（详情计数）。缺口未补前页面行为与现状一致。

**验证**：`npm run build`（tsc + vite）通过；`node --test` 14 个相关套件 188 项，1 项 `document-member` 为既有基线失败（改动前后一致，与本次无关）；新增契约测试 13/13 通过。


## 11. 后端落地（2026-12-28，REQ-20261225-003 · 事件 #10）

§10 列的接口缺口已由后端补齐并接通前端：

| 缺口 | 落点 | 状态 |
|---|---|---|
| `ki_search` 的 `source`（all/wiki/memory）+ `memory_limit` + `memories[]`（title/anchor/content≤500/score/truncated?）+ `memoryTotal` | `src/search.ts`、`src/lib/mcp-tools/search.ts`；记忆命中由 `memory/service.ts::searchMemoryHits` 产出 | ✅ 已实现（`source=wiki` 在 vector/FTS 双路用 `excludeTags` `not_contain_any` 排除记忆） |
| `GET /api/governance/memories` 每条带 `heat` | `memory/service.ts::listMemories`（全量算档）+ `computeMemoryHeats`（复用 `relation-heat.computeDocListHeats`）；`memory/model.ts::MemoryListView.heat` | ✅ 已实现 |
| `POST /api/governance/memories/:id/use`（详情计数） | `governance-http.ts` 记忆路由块 + `route-permissions.ts`（`knowledge.read`）+ `operation-coordinator` 读 op；前端 `MemoryPage` 详情打开时调 `markMemoryViewed`（失败静默） | ✅ 已实现（视图下返回 `counted:false`） |
| 记忆写入即新兴热 | `memory/service.ts::createMemory` / `updateMemory` 成功后 `recordMemoryUse`（`recordUse` 5 分钟防刷、上限 10） | ✅ 已实现 |
| `ki_search` 命中记忆计数 | `search.ts` 记忆分区组装后对实际返回条目 `recordMemoryUse` | ✅ 已实现 |
| 记忆 MCP 单工具 `ki_memory`（create/update/delete，写入返回 `url`） | `src/lib/mcp-tools/memory.ts` + `memoryUrl`（`doc-link.ts`）+ 5 张登记表 | ✅ 已实现 |
| AI 查找总结记忆段 / 候选剔除记忆 | `recall/run-recall.ts`（`memoryTrace`）、`events/deep-find-core.ts`（`memories` + `appendMemorySection`）、`events/find-service.ts`（短路补段） | ✅ 已实现 |
| 记忆 `url` 落点 `?scope&id` 深链 | 前端 `MemoryPage`（上一轮已接）；后端 `memoryUrl` 生成 | ✅ 已连通 |

验证：`test/memory-search-heat.test.ts`（11 项）新增；回归 `memory-governance` 27 / `deep-find-core` 11 / `query-vector-precompute` 17 / `recall-tool-defs` 4 / `search-tool-error-json` 2 / `search-duration` 4 / `search-multiscope` 20 / `mcp-token-readonly` 28 / `governance-routes` 18 / `capability-coverage` 7 / `scope-readonly` 7 全绿；`web` 端 `test/memory-search-heat-ui.test.mjs` 14 项全绿；`web` tsc + build 通过。
