# 事件任务计划使用规则（Agent 版）

> 适用于：事件详情中的可选「任务计划与进度」。通过 MCP 工具 `ki_event_get`（读）与 `ki_event_edit` 的 `action='plan'`（写）维护，与 Web 事件详情页共用同一份计划。
> 本文以工具实际行为为准：分组与任务解耦、任务状态独立于事件阶段、版本乐观锁、整批原子。

---

## 1. 定位与边界（先理解四条再动手）

1. **任务计划 ≠ 事件阶段**：计划里的 `status` 只表示这项工作的进度，**不决定事件阶段**，也不改变文档可见性；任务全部完成也不会自动把事件推到「已关闭」。事件阶段仍用 `ki_event_edit(action='stage')` 单独推进。
2. **写计划不影响事件列表噪音**：更新计划不会改事件的 `revision` / `updatedAt`，不会把事件顶到列表最前、也不会触发全库侧栏红点。
3. **计划是本地 sidecar，不进事件包 / Wiki 迁移**：`.plan.json` 不在事件导出的 `history` 清单里，导出事件包再导入到别的库或机器，**任务计划不会跟着走**。需要跨机留存的结论，按事件文档规则写进 `docs`（见 §8 第 5 条）。
4. **scope 必须是物理库名**：`ki_event_get` / `ki_event_edit` 的 `scope` 参数**只支持单个物理库名**（如 `kisearch-memory`），不支持视图名（中文视图名会报 `INVALID_SCOPE`，ASCII 视图名报 `EVENT_NOT_FOUND` 或 `VIEW_NOT_WRITABLE`）。跨库事件用 `scope: 事件归属库` + `event: 'evt_...'`（或 `#N` 限该库内）。

---

## 2. 什么时候建、什么时候不建

| 场景 | 是否建计划 |
|---|---|
| 用户要求「建任务计划 / 拆任务 / 跟踪进度 / 方便下个会话或别的 Agent 接手」 | **建** |
| 多轮分工、跨会话接续、多个执行者并行、或拆分后 ≥3 个有先后关系的交付项 | **建议建**（用户没反对就建） |
| 简单事件（一两步能做完的单点修复 / 改文案） | **不建**。直接干活并按 `stage` 流转事件即可；没有计划不影响事件的正常推进 |
| 用户说「直接做，不用建计划 / 任务清单」 | **不建** |

- 不预建空分组：只在真正往里放任务时建组。
- 分组名自由（如 `复现`、`索引排查`、`回归`），不强制套用某个固定模板。
- 任务写「**可交付的结果**」而不是泛泛动作：写「补齐非管理员预览权限校验用例」，不写「处理权限问题」。

---

## 3. 标准工作循环（四步）

```text
① 读：ki_event_get(scope, event, plan='summary')      ← 拿 planRevision + 可接手任务 ready[]
   │  （首次：plan 为 null → 进入建计划；已有多人改 → 拿最新 planRevision）
② 认领：挑 ready 里的任务 → ki_event_edit(action='plan') 置 status='doing'（未分派则填 assignee）
③ 干活与回写：有阶段性进展更新 nextStep；遇阻置 blocked（填 blocker）；完成置 done（填 evidence）
④ 交接 / 收尾：换会话前把下一步写清在 nextStep，回复里给出事件 #shortId 与当前 planRevision
```

### ① 读计划：三种粒度怎么选

`ki_event_get` **默认不返回计划**（不传 `plan` 或 `plan='none'` 时响应里没有 `plan` 字段）。必须显式传：

| `plan` 参数 | 返回的 `plan` 内容 | 适用场景 |
|---|---|---|
| `'none'`（默认） | 不返回 `plan` 键 | 只看事件详情、文档、分析结论时 |
| `'summary'` | `{ planRevision, counts: {done, doing, blocked, todo}, activeTaskCount, removedCount, groups, ready: [{id, number, code, title, assignee, groupId}] }`；未建计划时 `plan: null` | 接手先看全局进度、找可立即开始项。**只含 `ready` 任务的 id** |
| `'full'` | `{ planRevision, groups, tasks[], removedTasks[], counts, activeTaskCount, removedCount }`（完整任务对象：含 `status` / `displayStatus` / `needsReview` / `dependsOn` / `evidence` / `nextStep` 等） | **要修改非 ready 状态的任务**（进行中 / 阻塞 / 已完成）时用它拿任务 `id` |
| `'history'` | `{ planRevision, items: [...最近 50 条变更], total, hasMore }`（**MCP 侧固定 50 条、无 offset 入参**；`hasMore: true` 时更早记录只能到事件详情页的「变更记录」看） | 排查「谁改了这项 / 什么时候标完成的」 |

- **`ready` 就是「现在就能接手」的任务**：服务端已过滤为「无前置阻碍的待开始项」（`displayStatus === 'todo'`），不会挑到被前置卡住的任务。注意 `ready` 里可能有别人已分派的任务（`assignee` 非空）——认领前看下 `assignee`，不是你的就别直接抢。

---

## 4. 标识与 ops 规则（最容易写错的 5 点）

1. **`groupId` 填分组的 `id`（形如 `g_1`），不是分组名。** 组名只用于 `createGroup.name` / `renameGroup.name`。
2. **`taskId` 和 `dependsOn` 填任务的 `id`（形如 `t_3`）或本批 `ref`，不要填展示编号 `T03` 或数字 `3`。** 展示编号 `number` 只供人读（`plan='summary'` 的 `ready[]` 里额外给了 `code: 'T03'` 这种展示串，`plan='full'` 只有 `number`），关联主键永远用 `t_*` 形式的 `id`。`dependsOn` 是**单个值的字符串**（首期单前置），不是数组；传数字或数组会得到「taskId 必填」这类与调用处对不上的文案。
3. **`ref` 不要用 `t_<数字>` / `g_<数字>` 形式**：服务端解析顺序是「先真实 id、再本批 ref」，撞名会静默指到已有对象。同批新建多个对象用 `ref` 临时引用：`createGroup` 带 `ref: 'g_plan'`、`addTask` 带 `ref: 't_first'`，同批后续 op 直接写这个 `ref`；服务端一次解析并返回 `created.groups` / `created.tasks` 的真实 id 映射。任务编号 `number` 由服务端单调分配、**永不复用**。
4. **`updateTask.patch` 只传要改的字段，但文本/数组字段是「覆盖」而非「追加」**：
   - `dependsOn`：改前置传目标 `taskId`；解除前置传 `null`（空串也会被服务端归一为 null）。
   - **`evidence` 是整体替换数组**：已有 `['需求 R10']` 想再加一条 commit 依据，必须传 `['需求 R10', 'commit abc1234']`，只传新值会把旧依据覆盖掉。
   - `blocker` / `nextStep` 也是覆盖对应字段，不会自动拼接。
5. **必填约束（服务端强制，违反整批不生效）**：
   - 置为 `blocked`（新建或 patch）→ 同批结果里 `blocker` 必须非空，否则整批被拒；
   - `status: 'done'` → 最终 `evidence` 必须非空（原有依据仍保留时可以不重复传 patch.evidence）；
   - **重开已完成**（原 `status='done'` 改为 `todo`/`doing`/`blocked`）→ **必须填 `reason`**（op.reason 或顶层 reason 均可）；
   - **解除阻塞**（原 `status='blocked'` 改为 `todo`/`doing`/`done`）→ **必须填 `reason`** 说明解除原因；
   - **`removeTask` 的 `reason` 必须写在 op 里**（`removeTask` 不读顶层 `reason`）；仍有未移出的后续任务以它为前置时会被拒，须先解除或改指向那些下游任务的前置。

### ops 类型速查表

| `op` | 必填字段 | 可选字段 | 说明 |
|---|---|---|---|
| `createGroup` | `name` | `ref` | 同计划内组名唯一；最多 50 个组 |
| `renameGroup` | `groupId`、`name` | — | `groupId` 可用同批 `ref` |
| `moveGroup` | `groupId`、`direction` | — | `direction`: `'up'` / `'down'` |
| `deleteGroup` | `groupId` | — | 组内还有未移出任务时拒绝（先把任务移走或移出） |
| `addTask` | `groupId`、`title` | `ref`、`assignee`、`dependsOn`（单个 `id` 或 `ref`，非数组）、`status`（默认 `'todo'`）、`blocker`、`nextStep`、`evidence` | 建议新建用默认 `todo`；任务上限 500 |
| `updateTask` | `taskId`、`patch` | `reason` | `patch` 允许：`title` / `groupId` / `assignee`（空串转未分派）/ `dependsOn` / `status` / `blocker` / `nextStep` / `evidence` |
| `moveTask` | `taskId`、`direction` | — | 组内上下移动（`'up'` / `'down'`） |
| `removeTask` | `taskId`、`op.reason` | — | **软移出计划**：不进分母；原因与清单只在 `plan='full'` 的 `removedTasks[].removedReason`、`plan='history'` 的 `task-remove` 记录，以及 Web 交接摘要里（`plan='summary'` 只给 `removedCount`） |
| `confirmReview` | `taskId` | — | 仅用于 `status='done'` 且 `needsReview=true` 的任务（见 §5） |

字段上限：单次 `ops` **1~50 条**（整批原子：任何一条失败，全部不落盘）；标题 ≤120 字、组名 ≤40 字、执行人 ≤40 字、说明/阻塞原因 ≤2000 字、变更原因 ≤500 字、`evidence` ≤20 条（每条 ≤500 字）。

---

## 5. 进度与「待复核」口径（必读，否则会把完成数看错）

### 两套状态字段

- `status`：**记录状态**（你写入的状态：`todo` / `doing` / `blocked` / `done`）。
- `displayStatus`：**有效显示状态**（页面徽标、统计计数和筛选用它）：
  - `status='done'` 但 `needsReview=true`，或它的前置链未有效完成 → 归入 `blocked`；
  - 未完成的 `todo` / `doing` 但前置未完成 → 归入 `blocked`（等待前置）；
  - 其余等于 `status`。
- `counts` 与完成数（`counts.done / activeTaskCount`）**按 `displayStatus` 计算**，每个未移出任务只进一个桶；移出项（`removed`）不计入分母。

### 前置返工 → 连锁待复核（不自动恢复）

例：`A → B → C`（B 前置是 A，C 前置是 B）原本都已完成（完成 3/3）：

1. 你重开 A（`status` 改为 `'doing'`，附 `reason`）→ B、C 被服务端持久标 `needsReview=true`，**完成数立刻从 3/3 掉到 0/3**，A 显示 `doing`、B/C 显示 `blocked`（待复核）。
2. A 再次完成 → 完成数变为 **1/3**，**B 和 C 不会自动恢复成完成**（因为它们的原成果是在旧 A 的基础上产出的）。
3. 对 B 有两种恢复方式：
   - 核对后原成果仍适用 → `{"op":"confirmReview","taskId":"<B的id>"}`（一键确认，清掉 `needsReview`）；
   - 需要重做 → 打开 B 改 `status`（离开 done 会自动清 `needsReview`）再做完置 `'done'`；或对 `status='done'` 的 B 显式再提交一次 `patch: {status: 'done'}`（视作重新执行通过）——**这条必须同时带 `reason` 或另一个真实改动**，否则服务端按「尚未修改任务」整批拒。
4. B 恢复有效完成后，若 C 仍因 B 链上原因未恢复则同理确认 C。

**实操纪律**：没有真正的原因**不要重开已完成任务或改它的前置**——一次重开会连锁打翻下游所有已完成任务的计数，恢复需要人工或你逐个核实。

---

## 6. 并发、幂等与错误自救

### 三条硬规则

1. **`baseRevision` 永远用「上一次读到的 `planRevision`」**（首次创建计划传 `0`）。不要把猜的或 +1 算出来的数往里塞。
2. **收到 `EVENT_PLAN_REVISION_CONFLICT`（HTTP 侧 409；MCP 只回 `{ok:false, code, error, details}`，没有状态码）时，服务端不会自动帮你重试，你也绝不能盲目 +1 `baseRevision` 重发**：
   - 正确做法：重新调 `ki_event_get(plan='full')` 读最新计划 → 核对你的修改是否**已经被你上一次请求落盘了**（超时后重试场景很常见，若已落盘就直接用返回的新状态，不要重复加任务）→ 确认仍需改后，用新的 `planRevision` 作为 `baseRevision` 重发。
3. **带上 `requestId` 实现幂等**：
   - 每次逻辑提交生成一个唯一值（如 `plan-evt_x-<随机>`）；
   - 超时 / 网络失败需要原样重试时，**`requestId` 和内容保持不变** → 服务端命中已保存的回执直接返回 `duplicate: true`，不会重复加任务或把版本再 +1；
   - 同一个 `requestId` 配不同内容会被拒（`EVENT_PLAN_INVALID`），所以改了内容就必须换新的 `requestId`。

### 四条补充细节

- **`code` 只在写侧可靠**：`ki_event_edit(action='plan')` 的失败会带 `code`；`ki_event_get` 走通用错误出口，非治理错误（如视图名当 scope）**只剩 `error` 文本**，按文本判断即可。
- **命中幂等回执时 `created` 是空的**（`{groups:[],tasks:[]}`）：超时重试后若拿不到新建任务的 `id`，再读一次 `plan='full'` 取。
- **长度上限**：`requestId` ≤100 字、`ref` ≤60 字。
- **写锁排队**：服务端已内置最多 3 秒等待，仍返回 `SCOPE_OPERATION_BUSY` 说明库上有长任务（导入 / 还原）在跑，你的重试属于追加等待，别连续快刷。

### 错误码与应对

| `code` | 含义 | 你要做什么 |
|---|---|---|
| `EVENT_PLAN_REVISION_CONFLICT` | 别人在你读取后改过计划（`details` 带 `currentPlanRevision`、`baseRevision`） | 重读最新计划 → 核对差异 → 用新 `baseRevision` 重发（见上） |
| `EVENT_PLAN_INVALID` | 参数或规则不合法（缺字段、缺 reason、重名、成环、超上限、坏文件等） | **计划未写入**。按返回的 `error` 文本修正后重发（`baseRevision` 可保持不变）；若提示文件损坏，停止重试并告知用户在 Web 查看 |
| `EVENT_CLOSED` | 事件已收口或已终止 | 不要重试写计划；告诉用户需先在页面「重新打开」事件 |
| `SCOPE_READONLY` | 知识库只读 | 停止写计划并说明；只读可继续 `ki_event_get` |
| `VIEW_NOT_WRITABLE` / `INVALID_SCOPE` | `scope` 传成了视图名或非法名 | 换成事件所在的物理库名 |
| `EVENT_NOT_FOUND` | 库或事件标识不对 | 用 `ki_event_list(scope, ...)` 核对事件 `id` 与 `scope` |
| `SCOPE_OPERATION_BUSY` | 该库正有其它写入在进行（服务端已先排队等过 3 秒） | 带**同一个 `requestId`** 隔几秒重试一次；仍失败就告知用户库上有导入 / 还原在跑 |

> 注意：旧版常驻 daemon 未重启时，其 MCP 工具 schema 里还没有 `plan` action（会提示 `action` 枚举不含 `plan`）。遇到这种 schema 拒绝属服务端进程未加载新代码，需宿主执行 `ki mcp restart` 后再试，不要反复换字段名重试。

---

## 7. 推荐的完整调用示例

### 场景 A：首次为一个事件建计划（一次调用完成建组 + 建任务）

先读一次确认当前无计划：

```json
// → ki_event_get
{ "scope": "my-project", "event": "#26", "plan": "summary" }
// 返回 plan: null（未建计划）
```

再一次性提交（首次 `baseRevision` 传 `0`）：

```json
// → ki_event_edit
{
  "scope": "my-project",
  "event": "#26",
  "action": "plan",
  "baseRevision": 0,
  "requestId": "plan-26-init-001",
  "ops": [
    { "op": "createGroup", "ref": "g_design", "name": "方案与规则" },
    { "op": "createGroup", "ref": "g_dev", "name": "实现与接线" },
    { "op": "addTask", "ref": "t_design", "groupId": "g_design", "title": "明确任务计划使用口径", "assignee": "Codex", "nextStep": "整理规则文档" },
    { "op": "addTask", "ref": "t_impl", "groupId": "g_dev", "title": "实现任务计划存储与接口", "assignee": "Codex", "dependsOn": "t_design", "nextStep": "写 plan-core 与存储层" }
  ]
}
```

返回里拿到 `planRevision: 1` 以及 `created.tasks` 中 `ref='t_design'` → `id='t_1'` 的映射（后续写 `taskId` 用 `t_1`）。

### 场景 B：接手一个已有计划的会话

1. 读摘要（不拉全量）：
   `ki_event_get(scope='my-project', event='#26', plan='summary')` → 看到 `counts: {done: 0, doing: 0, blocked: 1, todo: 1}`（`t_impl` 因前置未完成归入 `blocked`）、`ready` 里只有 `t_design`（可接手）。
2. 认领并开始 `t_design`（它的真实 `id` 是 `t_1`）：
   `ki_event_edit(scope='my-project', event='#26', action='plan', baseRevision=1, requestId='plan-26-claim-01', ops=[{ "op": "updateTask", "taskId": "t_1", "patch": { "status": "doing" } }])`
   - 如果返回 `EVENT_PLAN_REVISION_CONFLICT` → 说明别的执行者先改了计划，重新读 `summary` 再看 `ready` 里还剩什么，别硬改同一个任务。

### 场景 C：完成任务 / 记录阻塞 / 解决阻塞

```json
// 完成（evidence 必填，给出可核验的依据）
{
  "scope": "my-project", "event": "#26", "action": "plan", "baseRevision": 2, "requestId": "plan-26-done-t1",
  "ops": [
    { "op": "updateTask", "taskId": "t_1",
      "patch": { "status": "done", "evidence": ["口径文档已入库（组/文档名）", "类型检查与单测通过"] },
      "reason": "完成口径梳理" }
  ]
}
```

```json
// 遇阻（blocker 必填，nextStep 写解除后的下一步）
{
  "scope": "my-project", "event": "#26", "action": "plan", "baseRevision": 3, "requestId": "plan-26-block-t2",
  "ops": [
    { "op": "updateTask", "taskId": "t_2",
      "patch": { "status": "blocked", "blocker": "非管理员预览权限口径待产品拍板", "nextStep": "拍板后按结论补权限校验与单测" } }
  ]
}
```

```json
// 解除阻塞（注意必须给 reason；同时把阻塞原因清掉或保留说明均可）
{
  "scope": "my-project", "event": "#26", "action": "plan", "baseRevision": 4, "requestId": "plan-26-unblock-t2",
  "ops": [
    { "op": "updateTask", "taskId": "t_2", "reason": "产品已确认非管理员不可预览，按既定口径放行", "patch": { "status": "doing" } }
  ]
}
```

---

## 8. 禁忌红线

1. **禁传展示编号 / 组名 / 数字当 ID**：`taskId: 'T03'`、`groupId: '方案与规则'` 报「任务 / 分组不存在」，传数字或数组会得到「taskId 必填」；只用 `t_*` / `g_*` 或本批 `ref`。
2. **禁盲目重试版本冲突**：收到 `EVENT_PLAN_REVISION_CONFLICT` 必须先重读计划再决定改什么，禁止把 `baseRevision` 加一后继续重发（会覆盖别人刚做的调整语义）。
3. **禁无 reason 重开 / 解阻塞 / 移出计划**：重开已完成、解除阻塞、移出计划都是高影响动作，必须写明原因——这些原因会展示给后续接手的执行者。
4. **禁以为 `done` 全完成事件就会自动收口**：计划全完成 ≠ 事件阶段到末位。事件收尾仍按原规则推进 `stage`（推进前若还有未完成任务，在对话里告知用户剩余项，不要为了让数字好看而把它们乱标 done）。
5. **禁拿计划替代事件过程文档**：任务计划回答「拆了什么、做到哪、谁在做、依据是什么」；排查过程、根因、踩坑结论仍按事件文档规则落 `docs` / 记忆（尤其跨机迁移：计划不进事件包，见 §1 第 3 条）。
6. **禁在事件收口后才补计划回写**：已收口 / 已终止的事件里计划同样只读（`EVENT_CLOSED`），必须**先写完计划再推 `stage`**。
7. **禁为了完成率把卡住的任务标完成**：无法推进就标 `blocked` 并写清 `blocker` 和 `nextStep`，这比伪造 `done` 更能帮助下一个接手者。
