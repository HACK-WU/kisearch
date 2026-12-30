# event-report 参考手册

> SKILL.md 只讲怎么做决策；本文件放对照表、参数上限、错误码与历史教训。**以 `ki_event_type_list` 的实际返回为准**，下表如与线上不一致，以线上为准。

---

## 1. 内置事件类型与阶段链

| id | 名称 | 阶段链 | 可见性递进 | `terminalAction`（历史字段，不执行） |
|---|---|---|---|---|
| `et_1` | bug 排查 | 排查中 → 已定位 → 修复中 → 已关闭 | hidden → fts-only → fts-only → full | `keep` |
| `et_2` | 性能优化 | 分析中 → 优化中 → 已验证 → 已完成 → 已关闭 | 按类型配置，用 `ki_event_type_list` 查 | `trash` |
| `et_3` | 需求实现 | 实施中 → 联调中 → 已上线 → 已关闭 | 按类型配置，用 `ki_event_type_list` 查 | `keep` |
| `et_4` | 技术债 | 待处理 → 已排期 → 偿还中 → 已收敛 → 已关闭 | 按类型配置，用 `ki_event_type_list` 查 | `keep` |

> **`terminalAction` 已不参与任何行为**（2026-12-08 起）：推到末位「已关闭」只改检索档位，文档仍留在事件上；去留推迟到**删除事件**时按逐篇可见性判定（可检索 → 保留；普通不可检索 → 进回收站；显式指定 `hidden` 的受限文档（如 `isImported`）或已屏蔽文档 → 转 `blockedAt` 黑名单屏蔽而非解绑恢复可检索，REQ-20261223-001）。

**四条读法**：

1. 末位 = 终态，**末位阶段名固定为「已关闭」**（2026-11-26）：不可停用 / 改名 / 删除，追加新阶段会自动插到它之前；到末位即"收口"，`closedAt` 落值。
2. **「已完成 / 已上线 / 已收敛」是业务节点，不是收口**：它们已被顶到倒数第二位，收口统一走末位「已关闭」。报事件要推终态时一律推「已关闭」，别停在中间段就宣布收口。
3. 可见性是**按阶段逐步放开**的：首阶段常常 `hidden`（语义与全文都搜不到，按名仍可 `ki_get_module_info` 读取）；只有末位是 `full`。
4. **类型可自定义，但只能人在页面建**（MCP 无建类型工具）；自建类型同样会被系统补上末位「已关闭」。所以"没有合适的类型"不是建类型的理由，是选最接近类型的理由。

> 存量库若还没跑迁移，`ki_event_type_list` 可能仍返回旧的末位名（已完成 / 已上线）。那是**未迁移**而非新规则失效，跑 `ki event-types migrate --yes` 收敛（先 `--dry-run` 看清单）。

---

## 2. 工具速查

| 工具 | 必填 | 可选 / 限制 | 关键副作用 |
|---|---|---|---|
| `ki_event_type_list` | — | — | 只读，返回阶段链 + 每阶段可见性（`terminalAction` 仍回显但不执行） |
| `ki_event_list` | — | `status`(open/closed/all) / `type` / `q` / `limit`≤100 / `offset` / `docs_preview_limit`≤10 / `locations_preview_limit`≤10 | 只读 |
| `ki_event_get` | `event`、`view`（`current` 默认看当前内容全量 / `changes` 只看变更：只返回最近一次变更的差异清单，无记录时 `change.empty`） | `changes_limit`（`view=changes` 时差异条目上限，默认 20，0 = 不返回 entries 仍给 total）/ `members_limit` / `refs_limit` / `logs_limit` / `locations_limit` / `location_snippet_limit`（均 0 = 不返回该块）/ `plan`（`none` 默认不返回，`summary` 版本 + 计数 + 可接手任务，`full` 全量任务，`history` 最近 50 条变更） | 只读；**list 用来找，get 用来读**。返回描述全文、结论全文、未确认点、已确认位置、文档三元组（scope+group+name，可直接 `ki_get_module_info` 取正文）；过程与候选正文不返回。`view=changes` 下其余 `*_limit` 与 `plan` 参数不生效 |
| `ki_sync_relation`（绑定事件） | `group` / `relation` / `module_info` / `lifecycle=event` / `event` | `visibility`：`stage`（跟随阶段）/ `searchable` / `hidden`；不传=保持原值。覆盖已绑定文档时可省略 `lifecycle` | 写正文 + 绑定事件；非事件文档传 `visibility` 会报 `VISIBILITY_REQUIRES_EVENT`；已收口事件改档会被拒（`EVENT_CLOSED`） |
| `ki_event_create` | `title` / `type` | `description`≤4000 / `expectedEffect`≤4000 / `stage` / `docs`≤50 / `refs`≤50 / `waitFind`（默认 true；false 不等待查找结果） | 写事件 + 阶段日志（`by: 'ai'`）；`expectedEffect` = 「修好之后应当看到什么」，想不出就留空不编造；**默认等待本轮自动 AI 查找并返回 `find`（`status` / `addedRefs` / `summary`）**，工具超时 = 查找超时 + 20 秒（默认 80 秒）；全局「创建事件后等待查找结果」关闭或 `waitFind=false` 时立即返回 `find.status=pending`（查找仍在后台），事件需后续处理、当前任务不关心查找结果时可传 false；使用前 MCP 客户端单次调用超时需调到 ≥ 查找超时 + 20 秒 |
| `ki_event_edit(action=analysis)` | `event` / `action` / `candidates` | `conclusion` / `chain[]`≤5 / `unconfirmed[]`≤20 / `dataFlow`（多行树，≤40 行 / ≤3000 字）/ `targetDir` / `overwrite` / `skipInvalidCandidates` / `expectedRunId` | 覆盖 AI 结论须 `overwrite=true`（不可恢复）；**不传 `dataFlow` = 该结论没有链路**（覆盖时随之清空）；超限整批拒绝不截断；候选逐条验真，`skipInvalidCandidates` 才剔除失败项 |
| `ki_event_edit(action=description)` | `event` / `description` | — | 改描述正文；与 `expectedEffect` **一次只能改一个**（同传被判调用方式错误） |
| `ki_event_edit(action=expectedEffect)` | `event` / `expectedEffect` | — | 补写 / 改「预期效果」；**MCP 侧只收非空文本**（传空串或纯空白会被拒），清空要到事件页操作，与 HTTP 的「空串 = 清除」不同；同样与 `description` 互斥 |
| `ki_event_edit(action=stage)` | `event` / `stage` | `note` | 唯一的状态写工具；到末位只改检索档位，**不搬文档**（去留在删除事件时判定） |
| `ki_event_edit(action=members)` | `event` / `action` / `docRefs` | `docAction`: add / remove；`docRefs`≤50，每项可带 `visibility`（`stage`/`searchable`/`hidden`） | **add 会把文档分类改为 `event`**，可见性取该篇的 `visibility`（**应显式给**，默认表见 SKILL §1.1）；**本入口"不传"等同 `stage` 且会清掉已有指定**——与 `ki_sync_relation` / `upload` 的"不传=保留原值"相反（入口差异表见 SKILL §1.1）；只用于任务型记录 / 产物文档，且必须在推终态之前；remove 只是解绑（文档回 wiki，不删除），**此时不接受 visibility** |
| `ki_event_edit(action=memberVisibility)` | `event` / `action` / `docRefs`（限 1 条）/ `visibility` | `visibility`: `stage` / `searchable` / `hidden` | 改**已有成员**的可见性，不必解绑再绑；已关闭事件会被拒（`EVENT_CLOSED`） |
| `ki_event_edit(action=references)` | `event` / `action` / `docRefs` | `docAction`: add / remove；`docRefs`≤50 | 只建引用；与关联文档冲突的项会被拒；`visibility` 只接受 `stage`（引用不改变被引文档） |
| `ki_event_edit(action=plan)` | `event` / `action` / `baseRevision` / `ops` | `baseRevision`≥0 整数（首次创建传 0；取上次 `planRevision`）；`ops` 1~50 条批量操作（整批原子：`createGroup` / `renameGroup` / `moveGroup` / `deleteGroup` / `addTask` / `updateTask` / `moveTask` / `removeTask` / `confirmReview`）；`reason`；`requestId`（幂等键） | 写任务计划 sidecar（不碰事件 `revision`/`updatedAt`）；版本冲突返回 `EVENT_PLAN_REVISION_CONFLICT`（**不自动重试**，须重新读取后提交）；重开已完成 / 解除阻塞必须填 `reason`；不改变事件阶段与文档可见性 |
| `ki_event_delete` | `event` | `doc_action`（可选，缺省 `auto`：按每篇可见性自动判定；`wiki` / `trash` 整批覆盖）、`dry_run`（只返回计划，不删数据） | **事件须已关闭**；未收口一律拒绝（先走到末位「已关闭」）；已有参考文档只解除引用、正文保留 |

- `event` 两种写法都行：事件 id（`evt_…`）或 `#shortId`（如 `#37`）。
- `stage` 两种写法都行：阶段 key（`st_3`）或阶段名（`已定位`）；**名称重名时不猜**，报错请改传 key。
- 阶段的"名"可能被人在页面改过，key 不会变。跨会话长期引用请用 `#shortId` + key。

---

## 3. 异常对照

| 返回 | 含义 | 正确处置 |
|---|---|---|
| `EVENT_NOT_FOUND` | 事件不存在（`ki_event_get` / `ki_event_list` 定位失败） | 先用 `ki_event_list(q: 关键词)` 找；`event` 三种写法都支持：`evt_…` / `#3` / `3` |
| `TYPE_NOT_FOUND` + `available` | 类型名不存在或重名 | 改传 id（`et_1`），不猜 |
| `STAGE_NOT_FOUND` | 阶段名 / key 不对 | 先 `ki_event_type_list` 取真实阶段 |
| `STAGE_DISABLED` | 阶段已停用 | 换下一个可用阶段或问用户 |
| `STAGE_UNCHANGED` | 目标阶段 = 当前阶段 | 无需操作，别重试 |
| `EVENT_CLOSED` | 事件已收口 | 停手；重新打开只能在页面 |
| `EVENT_PLAN_INVALID` / `EVENT_PLAN_REVISION_CONFLICT` | 任务计划校验失败 / 版本冲突 | **只给指针不在此重复码表**：ops 语义、幂等 `requestId`、冲突后如何重读重发、scope/只读/视图门禁等自救口径见 [plan-rules.md](plan-rules.md) §1 与 §4–§6 |
| `EVENT_DESCRIPTION_TOO_LONG` | 描述 > 4000 字 | 压缩，保住"来源 / 现象 / 为何不做"三段 |
| `EVENT_EXPECTED_EFFECT_TOO_LONG` | 预期效果 > 4000 字（编号 1628，与描述分开计） | 压缩成"修好后看到什么"的一两句，不搬现象与证据 |
| `EVENT_MEMBER_LIMIT_EXCEEDED` | docs > 50 | 拆成多次或减少关联 |
| `REF_LIMIT_EXCEEDED` | refs > 50 | 同上 |
| 403 权限 | 无 `knowledge.write` | 明确告知，不绕过 |
| 工具不存在 | 只读会话（写工具不注册） | 列"应上报项"，不重试 |

---

## 4. 事故案例

### 案例 1：把已有知识挂成 `docs`，它在首阶段从检索里消失了（事件 #37）

**经过**：给事件挂关联文档后，文档分类变为 `event`，可见性随首阶段 `hidden` 走 → 语义与全文检索都不再召回；同时向量删除侧校验缺失，造成"文档已 hidden，但检索仍能召回"的复合故障。

**教训**：
- 挂 `docs` 是**归属操作**：会改分类与可见性，不是"顺手关联"——**只对任务型记录 / 产物文档做**，且必须显式给 `visibility`（SKILL §5 三分法 / §1.1）；库里既有知识走 `refs`。
- 看到 `fts-only` / `hidden` 时先想"这是阶段设计的预期行为"，不要当写入失败反复重试（工具返回值里有 `visibility` 与 `hint`）。
- 已收口事件挂不了文档（`EVENT_CLOSED`），所以「推到终态再挂 docs」不是可用路径；正确顺序是**先挂后推**。

### 案例 2：已修复，事件仍停在「修复中」（事件 #36 / #37）

**经过**：两起修复合计在项目台账里都记了 ✅ 已修复，事件页却仍显示「修复中」——上报做了，收口没做。

**教训**：上报与收口必须成对。只建不推 → 事件页失真 → 下一个人不知道它到底做完没有 → 有人重复排查。

---

## 5. 存量清账清单（一次性 / 定期）

```
① ki_event_list(status: "open", limit: 100)
② 逐条对照真实工作状态（项目台账 / git log / 报告目录）
③ 已完成 → ki_event_edit(action=stage) 推到末位「已关闭」（只改档位，不搬文档）
④ 已废弃 → 在 description 补一句原因 + 推到终态说明"不做"；不静默删
⑤ 长期停在同一阶段 → 要么推进一步，要么写清"暂缓原因"
⑥ 清账后回一行：本次推进 N 条、发现状态失真 M 条
```

> 事件删除要求先收口（`ki_event_delete` 对未收口事件会拒），所以"删掉"永远不是清账的第一步。

---

## 6. 类型选择口诀

| 现象 | 类型 | 描述首行补充 |
|---|---|---|
| 功能不符合预期、报错、数据不对 | `bug 排查` | — |
| 慢 / 内存 / CPU / 容量 / 索引膨胀 | `性能优化` | — |
| 缺功能、要改造、要新增入口 | `需求实现` | — |
| 文档过期、索引漂移、知识治理 | `需求实现` | `分类：知识治理` |
| 技术债、重构、依赖升级 | `需求实现` | `分类：技术债` |
| 安全 / 权限缺口 | `bug 排查` | `分类：安全` |

判据不是"标题像不像"，而是**这条事要按什么节奏推进**：排查类要快速定位、优化类要对比数据、需求类要联调上线。节奏错，阶段链就错。

---

## 7. 记忆 / 事件 / 台账三方对照

| | 记忆 relation | 事件 | 台账（`.plans/` / `.debug/`） |
|---|---|---|---|
| 回答什么 | 结论是什么 | 这件事做完了吗 | 这件事怎么做 |
| 有无终态 | 无 | 有阶段与收口 | 有完成判据 |
| 谁消费 | 下次检索的 AI | 事件页、下一个接手的人 | 执行者自己 |
| 典型内容 | "该库不支持并发写" | "hidden 文档仍可被语义召回" | 7 批实施计划 |

选错载体的典型症状：把待办写进记忆（永远没人做）、把结论建事件（永远收不了口）、把计划写进事件描述（事件页变成草稿纸）。
