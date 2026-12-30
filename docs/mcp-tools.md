# MCP 工具参考

`ki mcp` 共暴露 **28 个**工具（数量随版本变化，以客户端 `tools/list` 的实际结果为准）。除两个无 `scope` 参数的枚举工具（`ki_scope_list` / `ki_view_list`）外，其余工具均接受 `scope`（缺省 `default`；`strict` 模式下必须在授权白名单内）。

> 三个例外：`ki_ask` 的 `scope` **必填**且只接受单个具体知识库（不吃视图名、不吃逗号分隔多库）；`ki_recall` 的 `scope` **同样必填**但接受多个库或知识视图，漏传会直接报错并回可用清单（服务端不设默认库）；`ki_ask` 与全部写工具只在**非只读** Token 会话里注册；`ki_recall` 例外 —— 它虽也会调模型，但产出只有文档清单与判断、不写任何数据，故**只读 Token 也可用**（该取舍由产品确认）。

> 工具定义以 [`src/lib/mcp-tools/`](../src/lib/mcp-tools/) 为准。接入方式见 [mcp-http.md](./mcp-http.md)。

## 读

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `ki_search` | 语义检索（hybrid / fulltext）。默认不返回项目规则：`include_rules` 默认 `false`，本会话首次调用请显式设 `true`；同一知识库距上次任一工具调用超过 10 分钟时服务端会自动返回一次。响应顶层带 `durationMs`（纯后端耗时 ms，成功/0 命中/失败都返回；失败时也回 JSON 而非纯文本，客户端可据此区分「没搜到」与「执行失败」） | `query`（必填）、`limit`（默认 10，总条数上限）、`tags`（不传=搜全部）、`mode`、`threshold`、`timeout`、`include_original`、`include_rules` |
| `ki_group_list` | Group 树 + Relations，支持 hot/warm/cold/emerging/unused/full 分区与向量兜底 | `groups`（单数别名 `group`）、`subtree`、`mode`（默认 hot）、`hot_count`、`depth`、`auto_fallback` |
| `ki_get_module_info` | 读取本地 KB 原文；同 Group 批量 ≤10 条；超长文档可分段读取。**返回体带 `images[]` 清单**（正文引用了哪些图、各自能不能取） | `group`（必填）、`relation` 或 `relations[]`（二选一）、`start_line` / `start_char` / `max_chars`（可选，分段读取；不传 = 全文） |
| `ki_scope_list` | 列出所有 scope 及 KB/向量状态。**默认按热度（所选窗口内「查询+写入」次数）降序返回前 10 个**，每条顶层带 `heat`（`hot`/`warm`/`cold`/`unused`，`null` = 统计不可用）与该窗口的 `read` / `write` / `lastUsedAt` / `coveredDays`（`usage.d7/d30/d90` 三档默认**不下发**，`verbose=true` 才给 —— Web 本地切窗口靠它）；响应顶层带 `total`（可见总数）/ `returned`（本页条数）/ `hasMore` / `nextOffset` / `window` / `sort`（统计可用时另带 `statsSince` / `statsUpdatedAt`，用于判断覆盖率与新鲜度），`offset` 越界返回空数组 + `hint`，统计整体不可用时带 `statsUnavailable` 并退化为「文档数降序」。精确读整篇走「本工具 → `ki_group_list` → `ki_get_module_info`」，只有模糊描述时用 `ki_search`。每条含 `wikiSync { enabled, writableDir, writableFrom, rejectReason? }`（`enabled:true` + `writableDir:null` = 配了但写不进去，如未配置 `wikiSync.sourceDir`）。视图定义读取失败时响应带 `viewsWarning`（此时 `views` 缺省 ≠ 没有视图） | `window`（7/30/90，默认 7）、`limit`（默认 10，上限 100，**0 = 全量**）、`offset`、`sort`（`heat` 默认 / `name` 翻页稳定 / `docs`）、`verbose`（默认 `false`，设为 `true` 才随每条下发 `usage` 三档）、`views`（`summary` 默认=视图名+成员 / `full`=含 `memberMeta` 等 / `none`=不返回） |
| `ki_view_list` | 列出知识视图（多个知识库的只读聚合）。默认每条含 `view` / `id` / `members` / `availableCount` / `missing` / **`usableCount`**（真能参与语义检索的成员数）；有成员不可用时给 **`degradedReason`**（如「3 个向量维度不一致（语义检索会跳过）」），维度不一致的库名另列 `dimensionMismatch`。`verbose` 展开 `memberMeta` 与审计字段（健康摘要同样保留）。没有视图、被授权过滤光、视图文件损坏三种"空"分别给 `hint` / `warning` | `verbose` |
| `ki_tag_list` | 列出 scope 下的 tag 及文档数（只读） | `scope` |
| `ki_lifecycle_list` | 列出文档分类（wiki / temp / event）与期限选项、分类预设，以及指定 group 的有效默认分类（只读） | `scope`、`group`（传了才回显该组默认分类，避免无界返回） |
| `ki_event_list` | 列出事件：id / `#shortId` / 标题 / 类型 / 当前阶段 / 可见性 / 关联文档预览（只读；创建用 ki_event_create）；已归档事件带 `archived: true` + `archivedAt` | `scope`、`status`（`open` 默认 / `closed` / `marked` / `all` / `archived`（open/closed/all/marked 默认排除已归档））、`type`（先调 `ki_event_type_list` 取 id）、`q`、`limit`、`offset` |
| `ki_event_type_list` | 列出事件类型及其阶段链（每阶段可见性）、终态动作（字段保留，当前收口不执行，见 `terminalActionNote`）与类型描述（只读，不能创建或修改类型）。**末位阶段固定叫「已关闭」**（唯一收口入口，不可停用 / 改名 / 删除）；「已完成 / 已上线 / 已收敛」是业务节点，不是终态。选类型时看 `description`——它说明这类事件装什么 | `scope` |
| `ki_event_get` | 读单条事件完整详情（只读）：描述全文 / 预期效果全文 / 阶段链与当前可见性 / 关联文档 / 参考文档 / AI 分析结论（一句话总结 + 因果链 + 数据链路）与未确认点 / 已确认代码位置 / 阶段日志。**找事件用 ki_event_list，读事件用本工具**（list 只有 120 字结论预览与位置预览）。两种读取视角二选一：`view=current`（默认）看当前内容全量；`view=changes` 只看变更内容——最近一次变更相对变更前的差异（含文档正文改动时的 +/− 行），不返回现状全量；没有变更记录时返回 `change.empty` | `event`（`evt_…` / `#3` / `3`）、`view`（`current` 默认 / `changes`）、`changes_limit`（`view=changes` 时返回的差异条目上限，默认 20；0 = 不返回 entries 仍给 total）、`members_limit`、`refs_limit`、`logs_limit`、`locations_limit`、`location_snippet_limit`（均为 0 时该块不返回，仍给 `total`）、`plan`（`none` 默认不返回 / `summary` 版本 + 进度计数 + 可接手任务 / `full` 全量分组与任务 / `history` 最近 50 条变更记录） |
| `ki_ask` | **模型消耗型**：让 ki 用它自己的模型 + 指定知识库回答一个问题，内部自动多轮检索再合成，返回答案与来源。**用户提问时优先用**（为什么 / 怎么做 / 有没有做过），先拿库里的结论再结合代码回答；需要读该库映射的源码时把 `read_source` 设为 true（默认 false，四个 `fs_*` 整体开启；当前工作区源码请直接读，未配置源码时返回 `sourceCode` 提示）；与 `ki_recall` 的分工是「用户的问题」对「你要做的任务」。默认每次全新问答，追问时把上次的 `contextId` 作为 `context_id` 传回（10 分钟内有效，每次交互顺延）。单次通常 5~30 秒，超 45 秒返回已生成的部分答案（`truncated=true`）。返回里默认不带项目规则：`include_rules` 默认 `false`，本会话首次调用请显式设 `true`（同一知识库静默 >10 分钟会自动返回一次）。只读 Token 不可见 | `scope`（**必填**，单个具体库）、`question`、`background`（≤2000 字符，只对本轮生效）、`context_id`、`include_rules`、`read_source`（默认 false；true 时按整体开启四个 `fs_*`，只读该库映射源码） |
| `ki_recall` | **开工前预取**（需要模型）：给任务画像 + 范围，由 ki 自己的模型多轮读正文后返回「值得先读的文档清单（含 why / evidence）+ 整体结论 summary + 判断不了的点 uncertainties」，0 篇是合法结论。未配置模型 / 未确认外发 / 模型不支持 tools 时**直接不可用**（不降级，文案引导改用 `ki_search`）。只读 Token **可用**（产出只有清单与判断，不写数据）。返回里默认不带项目规则：`include_rules` 默认 `false`，本会话首次调用请显式设 `true`（同一知识库静默 >10 分钟会自动返回一次） | `scope`（**必填**，库名或视图，可多个）、`task`（≤2000 字）、`hints`（≤10 条强线索）、`exclude`（已读清单）、`limit`（默认 8）、`include_rules` |

## 写

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `ki_sync_relation` | 写入/更新单条 Relation + 本地 KB（自动补建 Group 树）。绑定事件时可直接指定该篇的可见性 | `group`、`relation`、`module_info`、`vector`（`false`=FTS-only）、`tags`、`lifecycle`（wiki / temp / event）、`ttl_days`（仅 temp）、`event`（事件 id 或 `#N`）、`visibility`（仅事件文档：`stage` 跟随阶段 / `searchable` 可检索 / `hidden` 不可检索；不传=保持原值） |
| `ki_bulk_sync_relation` | 批量写入（一次 embedding + 一次向量写入，单次 ≤50 条） | `items[]`（`group` / `relation` / `module_info` / `tags`）、`vector` |
| `ki_store` | 只写向量层单条文本 | `text`、`tags` |
| `ki_bulk_store` | 只写向量层批量文本 | `input`（批量 JSON 文件路径） |
| `ki_edit_relation` | 对大 Relation 多轮按行编辑；`finish` 后一次性更新索引 | `action`（edit/view/finish/cancel）、`scope`、`group`、`relation` |
| `ki_event_create` | 创建事件，可同时挂关联文档与参考文档；`type` / `stage` 都接受 id/key 或名称。**若「AI 查找自动触发」已开启且「创建事件后等待查找结果」未关闭（全局 `find.waitOnCreate` 默认开），会等待本轮自动查找结束并在响应 `find` 块返回自动加入的参考文档（`addedRefs`）与查找总结（`summary`）**；`find.status` ∈ `ready` / `running`（等待到上限、后台继续）/ `pending`（本次要求不等待，后台继续）/ `failed` / `cancelled` / `skipped`（含 `reason: disabled \| not-installed`）；工具超时 = AI 查找生效超时（`find.timeoutMs`，默认 60s）+ 20 秒（默认 80s）。**使用前请把 MCP 客户端单次 `tools/call` 超时调到 ≥ 查找超时 + 20 秒**（客户端默认 60s 会先断开）。`waitFind=false` 只关掉本次等待（立即返回 `pending`），不能重新打开被全局关闭的等待；事件需后续处理、当前不关心查找结果时建议传 false | `title`、`description`（现象与证据，≤4000 字）、`expectedEffect`（修好之后应当看到什么，≤4000 字）、`type`（id 或名称）、`stage`（可选）、`docs[]`（≤50，每项可带 `visibility`：`stage` / `searchable` / `hidden`）、`refs[]`（≤50，`visibility` 只接受 `stage`——引用不改变被引文档）、`waitFind`（可选 bool，默认 true；false 不等待查找结果） |
| `ki_event_delete` | 删除事件。**事件须已关闭**（未收口一律拒绝，先用 `ki_event_edit` 的 `action=stage` 走到末位「已关闭」）；关联文档去向按逐篇可见性自动判定 | `event`、`doc_action`（可选，缺省 `auto`：可检索保留 / 普通不可检索进回收站 / 显式 `override=hidden` 的受限或已屏蔽文档转 `block` 黑名单屏蔽（仅 Web 人工可解除、不恢复可检索）；也可传 `wiki` / `trash` 强制覆盖——`wiki` 对显式 `override=hidden` 不豁免仍转 `block`）、`dry_run`（可选：只返回逐篇计划，**不删任何数据**；建议先预览再执行） |
| `ki_event_edit` | 事件编辑的唯一写工具，一次只做一类：改描述 / 改预期效果 / 上传结论 / 关联文档增删 / **单篇改档** / 参考文档增删 / 阶段流转 / 会话关联（`sessions`）/ 任务计划批量操作（`plan`）。要点：`description` 与 `expectedEffect` 是两个独立 action（一次只改一栏，避免误覆盖另一栏）；关联文档 `remove` 是**解绑**（文档回长期保留、仍可检索，不删除）；**阶段流转只改档位、不搬文档**——到末位「已关闭」时文档仍留在事件上，去留推迟到删除事件时按逐篇可见性判定 | `event`、`action`（`description` / `expectedEffect` / `analysis` / `members` / `memberVisibility` / `references` / `stage` / `sessions` / `plan`）、`description`、`expectedEffect`（≤4000 字）、`conclusion`、`chain[]`、`candidates[]`（`analysis` 必带）、`unconfirmed[]`、`dataFlow`（`analysis`：多行文本树，≤40 行 / ≤3000 字；**不传 = 这份结论没有链路**，覆盖时原链路随之清空；超限整批拒绝）、`docRefs[]`（每项可带 `visibility`：`stage` / `searchable` / `hidden`）+ `docAction`（≤50）、`visibility`（仅 `memberVisibility`，限 1 条 docRefs）、`stage` + `note`、`sessions` 的 `threadIds`（1~50）+ `sessionAction`（`add`/`remove`）+ `sessionRole`（`task`/`side`/`reference`）、`plan` 的 `baseRevision`（≥0 整数，首次创建传 0）+ `ops[]`（1~50 条批量操作，整批原子）+ `reason` + `requestId`（幂等键）
| `ki_event_record` | 上报 / 修改 / 删除事件的提交记录与 Issue（MCP 上报；事件详情页可查看，Issue 与提交记录均可在页面删除（提交记录另支持清空全部）；事件有提交记录时 AI 分析 / 追问 / 沉淀会按工作区模式注入提交与 Issue 证据，需匹配代码仓库配置）。单值 action：`commit` 上报提交记录 / `issue_add` 上报 Issue / `issue_update` 修改 Issue 字段或状态 / `issue_delete` 删除 Issue。`branch` 与 `origin` 为事件级唯一值，后续不一致会报错；同事件同 hash 重复上报不会新增第二条（返回已有记录 + `duplicate: true`）；Issue 默认按严重等级排序显示 | `event`、`action`、`commit`：`branch` + `origin` + `hash`（必填）、`description` / `committedAt`（可选）；`issue_add`：`description` + `severity`（P0–P3）+ `blocking`（布尔）必填，`file` / `codeBlock` / `codeLanguage` / `consequence` / `fixSuggestion` 可选；`issue_update`：`issueId` + 至少一个可改字段（含 `severity` / `blocking` / `status` / `rejectReason`）；`issue_delete`：`issueId` |

## 组织与删除

| 工具 | 作用 | 说明 |
|---|---|---|
| `ki_group_create` | 创建 Group 节点 | 父级必须已存在；scope 不存在时自动创建并返回 `createdScope` |
| `ki_group_delete_empty` | 删除空 Group 节点；**删前先把该组移入回收站**（可恢复） | 仅限无子组、无 relation、无 KB 文件；非空节点请用 CLI `ki group delete <path> --yes`。返回体带 `trash{dirName, reason, expiresAt, ttlDays, docs, groups}`；该字段缺失表示未进站（`KI_TRASH_DISABLED=1`），此时不可恢复 |
| `ki_delete_relation` | 删除单条 Relation（cache + KB + wiki + 向量四层）；**删前先把正文与元数据移入回收站**，保留期内可在 Web 回收站恢复 | 有未结束的 `ki_edit_relation` 草稿时会拒绝，需先 cancel/finish。返回体带 `trash{dirName, reason, expiresAt, ttlDays}`；该字段缺失表示本次未进站（应急开关 `KI_TRASH_DISABLED=1`），此时删除不可恢复 |

## MCP 未提供的能力

MCP 不提供 scope / doc 级联删除，也不提供 `--force` 类操作：需要级联或强制操作时使用 CLI（见 [cli.md](./cli.md)）。删除事件同样没有后门——未收口事件一律拒绝删除（判定的语义基础是「关闭后的状态」，未收口时当前阶段的档位不代表文档的去留）。

事件相关**不提供**：事件类型的增删改（阶段链、每阶段可见性、终态动作字段）、事件 AI 源码分析、参考文档的 AI 候选查找（`refs/search` 只有 Web 页面在用）。这些都在 Web「知识治理 → 事件」操作 —— 事件类型是全局元配置，改错会连带所有事件；参考文档候选要人逐个确认，不适合代理自动采纳。

## 与「长期记忆」的对应关系

| Agent 动作 | 工具 |
|---|---|
| 回忆 | `ki_search`、`ki_group_list`、`ki_get_module_info` |
| 记住 | `ki_sync_relation`、`ki_bulk_sync_relation` |
| 更新 | `ki_sync_relation`、`ki_bulk_sync_relation`、`ki_edit_relation` |
| 组织 | `ki_group_create`、`tags`、`scope` |
| 遗忘 | `ki_delete_relation` |

> `ki_store` / `ki_bulk_store` 只写向量层，不写 relations-cache 与本地 KB，容易产生孤儿向量；持久化记忆请优先使用 `ki_sync_relation` / `ki_bulk_sync_relation`。

---

## 知识视图（view）在 MCP 工具中的行为

`scope` 参数既接受**知识库名**，也接受**视图名**。使用视图时，各工具的响应会发生这些变化：

| 工具 | 视图下的行为 |
|---|---|
| ki_search | 展开为成员库检索，结果按分数统一排序；响应多出 `matchedViews`、`scopes`、`matchedByScope`，每条命中带来源 `scope` |
| ki_scope_list | 响应多出 `views[]`，含 `memberMeta[]`（每个成员的 `kb` / `vector` / `readonly`） |
| ki_view_list | 只回视图本身（不带 scope 段），字段与 `ki_scope_list` 的 `views[]` 同源；视图文件损坏时响应带 `warning` |
| ki_group_list | **按成员库分桶**（`buckets`），不合并同名 Group |
| ki_tag_list | **合并各库 tag 并累加计数**，每条带 `scopes` 标明来源库 |
| ki_get_module_info | 支持可选 `member` 指定来源库。同一文档在多个成员库都存在时必须指定；批量查询（`relations`）也需指定 `member`（视图只有一个成员时自动采用） |
| ki_sync_relation / ki_bulk_sync_relation / ki_delete_relation / ki_group_create / ki_group_delete_empty / ki_store / ki_bulk_store / ki_edit_relation | **视图不能直接作为写入目标**（视图只是检索聚合、不是知识库）。需用可选 `member` 指定成员库：单成员视图自动采用；多成员视图未指定时返回 `code: "VIEW_WRITE_NEEDS_MEMBER"` + `members[]` / `writable[]`（标明可写与只读），`member` 不在成员内返回 `VIEW_MEMBER_INVALID`。**`member` 同样受 Token 授权约束**：视图按「视图名 ∧ 全部成员」全有或全无判定，不满足时返回 `code: "VIEW_FORBIDDEN"` 且**不下发**任何成员名（防枚举）。写入成功时结果附带 `view` 与 `member` 回显真实落点。`ki_edit_relation` 的 `view` / `finish` / `cancel` 会按草稿文件自动定位成员库，可省略 `member` |

**单库请求零变化**：`scope` 不是视图时，响应里不会出现 `buckets` / `matchedViews` / `matchedByScope` / `views`。

**只有一个成员时行为相同**：视图只含一个知识库时，返回结构与多成员视图一致（`view` + 一个桶），不会退化成单库响应。

**检索覆盖面**：视图 / 多库检索的响应带 `matchedByScope`，说明本次结果来自哪些库、各多少条：

```json
[{ "scope": "kisearch", "count": 7 }, { "scope": "ai-docs", "count": 3 }]
```

跨库结果按分数统一截断，**单个库可能占满返回名额** —— 用它区分某个库是「没命中」还是「没有内容」。

**授权视图**：

- 用法：`ki mcp token generate --view <视图>`。
- 规则：Token 必须同时拥有该视图**及其全部成员库**的权限；缺任一个都读不到这个视图（不会只给一部分）。
- 授权时会自动带上当时的全部成员；之后给视图**新增**成员不会自动授权，需要再授权一次，否则该视图对这个 Token 不可用。`ki view add` 会列出受影响的 Token，`ki view audit-grants` 可随时复查。
- MCP 工具与 Web 页面使用同一套授权规则：一处能访问，另一处也能访问。
---

## 图片：文档里的截图与示意图

知识库文档正文里的图片（`![](assets/x.png)` 这类）不会以图片内容返回，读文档时只给**清单**：`ki_get_module_info` 的返回体带一个 `images` 数组，每张图带 `ref`、格式、字节数、`supported`（文件在不在、内容与后缀是否相符）。

**清单里不会出现的**（标 `supported: false` 并给原因，不会静默消失）：外链图片（`https://…` 之类）、`../` 越出文档所在目录的引用、文件缺失、超限的单图、GIF / BMP / ICO / AVIF。

**使用提示**：`ki_event_get` 只给成员/参考文档的 `group + 名称`，不返回图片清单 —— 要拿 `ref` 得先读那篇文档。
