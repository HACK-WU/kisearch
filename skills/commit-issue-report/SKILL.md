---
name: commit-issue-report
description: 手动把当前仓库的提交记录或 Issue 上报到指定事件，支持 Issue 状态更新。提交记录优先用 ki-client 自动采集，MCP 保留兜底。触发："上报提交记录"、"上报 Issue"、"更新 Issue 状态"、"上报 commit"。
---

# 提交记录与 Issue 上报（commit-issue-report）

## 概述

**目的**：给开发仓库一个**用户手动触发**的上报入口——用户自己提交代码后，在需要时把真实 commit 或针对提交的 Issue 写入指定事件。补上提交记录 / Issue 的写入操作口径，同时避免自动上报带来的漏报、重报与噪音。

**功能**：
- 提交记录上报：**优先 `ki-client commit add`** 自动从当前仓库读取分支 / origin / 完整 hash / 提交时间 / 提交信息并上报；`ki-client` 不可用、服务端暂不支持或无本地仓库时，回退 MCP `ki_event_record(action="commit")` 手动读 git 上报。默认只报 HEAD，可按用户明确要求补报指定范围；服务端按同事件同 hash 幂等。
- Issue 上报：按用户描述与仓库代码块构造 `issue_add`（描述 / 严重等级 / 是否阻塞必填），返回并展示 `issueId`；支持修改字段、更新状态（resolved / rejected + 原因）与删除（始终走 MCP）。
- 前置校验：scope / 事件号明确、真实 git 字段、SSH origin 归一、分支 / 仓库冲突处理、只读降级、回执输出。

**使用场景**（只能由用户手动触发）：
- 用户说"上报提交记录"、"上报 commit"、"把刚才的提交上报到 #N"
- 用户说"上报 Issue"、"把这个问题记成 Issue"、"记录一条 Issue"
- 用户说"更新 Issue 状态"、"这条 Issue 已解决 / 拒绝 / 删除"

**不适用**：
- 创建 / 查重 / 收口事件、绑定事件 `docs` / `refs` → `use_skill("event-report")`
- 检索 / 写入项目记忆 → `use_skill("ki-memories")`
- 上传文档 / 图集、跨机取件 → `use_skill("ki-client")`；但**提交记录上报时**本 skill 会直接调用 `ki-client commit add` 作为首选通道
- **不自动执行**：不监听 git commit、不后台扫描、不挂 git hook、不在 AGENTS.md / `agents-md-init` 加触发行；用户没有明确要求时不调用任何写工具。

---

## 0. 速览

```
用户明确要求
  ├─ 上报提交记录 → 定 scope / 事件 / 仓库 → 优先 ki-client commit add（默认 HEAD）→ 回执
  │                   └─ 不可用 / 服务端不支持 → 读 git（默认 HEAD）→ MCP commit 兜底 → 回执
  ├─ 上报 Issue   → 定 scope / 事件 → 收必填字段与代码证据 → issue_add → 回执（含 issueId）
  ├─ 更新 Issue   → 需要 issueId → issue_update → 回执
  └─ 删除 Issue   → 需要 issueId 且用户明确要求 → issue_delete → 回执
```

---

## 1. 前置与公共规则

1. **只做用户本次要求的那一个动作**：提交记录与 Issue 是两类，不要混在同一次调用里；Issue 的 `issue_add` / `issue_update` / `issue_delete` 一次只做一类，不混传字段；多条 Issue 逐条调用（提交记录补报用 `ki-client commit add --range/--since` 或逐条 MCP commit）。
2. **scope 不猜**：优先取用户给出的 scope；用户未给时读项目根 `AGENTS.md`「项目记忆索引」首行登记的 `<scope>-memory`；仍拿不到、或项目里有多个 scope / 与事件所属库不确定时，向用户确认一次。写入必须用真实库名，不能用视图名。
3. **事件号必须明确**：接受 `#<数字>`、`<数字>` 或 `evt_...`。用户没给或上下文不唯一时问一次；用户忘了事件号时可用 `ki_event_list` 列出未收口事件供其选择，但**不替用户选**。
4. **执行通道**：提交记录优先 `ki-client commit add`；该命令不可用、服务端不支持（`CONTRACT_TOO_OLD`）或仓库在无法访问远端的机器上时，回退 MCP `ki_event_record(action="commit")`。Issue 只用 MCP；MCP 工具不可见（只读会话 / 无 `knowledge.write` / MCP 未接）时说明无法上报，不重试、不绕过。
5. **不改事件生命周期**：不调用 `ki_event_edit` 改阶段 / 描述 / 成员，不写 `ki_memories` / `ki_sync_relation`，不上传文档；本 skill 只写事件附属的 commit / Issue 记录。
6. **信息齐全即执行，缺什么问什么**：scope、事件号、Issue 严重等级、是否阻塞、`issueId` 等缺失或含糊时，一次问清；不猜、不默认填值。

---

## 2. 提交记录上报（优先 `ki-client commit add`）

### 2.1 首选：`ki-client commit add`

先确认三件事：scope（不猜）、事件号（不猜）、待报提交（用户说"刚才的提交"时先用 `git log -1 --format=%h%n%cI%n%s` 核对 HEAD 与用户所指一致；未提交的工作区改动不报）。然后在仓库执行：

```bash
ki-client commit add --scope <scope> --event '<#N 或 evt_…>' [--repo <仓库路径>]
```

- **默认只报当前 HEAD**；需要补报时显式加 `--range <from..to>` 或 `--since <时间>`（二者互斥，按从旧到新补报）；`--description <说明>` 仅用于单条 HEAD 覆盖。
- 命令自动读取 branch / origin / 完整 hash / 提交时间 / 完整提交信息，并把 SSH origin 归一为可点击 HTTPS 地址（去除 URL 凭证）；需要可写 Token。
- **同事件同 hash 幂等**：重复执行返回「已存在」，不新增第二条；补报范围中途失败会停止并列出已成功 / 失败项，重跑同一命令即可续传。
- `--json` 可拿结构化结果（新建 / 已存在 / 失败项）。
- 如果报 `CONTRACT_TOO_OLD`（服务端缺少提交上报能力）、本机没有 `ki-client`、或仓库在无法访问远端的机器上 → 改走 2.2 MCP 兜底；不要绕过权限或换未授权方式。
- 仓库状态异常（非 git 仓库 / detached HEAD / 无 origin / 无提交）按错误出路提示用户修正，不编造字段。
- **不自动执行**：不监听提交、不扫描历史、不挂 hook；用户没有明确要求不调用。

回执（可直接转述人读输出）：

```text
已上报 8f3a2c（feat/event-commit-issue）：feat: 支持提交记录上报
完成：新建 1 条 / 已存在 0 条（事件 #N）
```

### 2.2 MCP 兜底（`ki_event_record(action="commit")`）

仅当 2.1 不可用 / 不适用时使用。在用户指定的仓库路径（默认当前工作目录）执行：

```bash
git rev-parse --is-inside-work-tree
git rev-parse --abbrev-ref HEAD
git remote get-url origin
git rev-parse HEAD
git show -s --format=%cI HEAD
git show -s --format=%B HEAD
```

字段映射：

| 字段 | 来源 | 规则 |
|---|---|---|
| `branch` | `git rev-parse --abbrev-ref HEAD` | 必须是真实分支名；结果为 `HEAD`（detached）时停下来问用户，不把 `HEAD` 当分支名 |
| `origin` | `git remote get-url origin`（用户明确给出 origin 时优先用用户值） | 去掉首尾空白；SSH 地址转为对应 HTTPS 地址（如 `git@github.com:org/repo.git` → `https://github.com/org/repo.git`）；无法确定转换结果或无 origin 时问用户，不编造 |
| `hash` | `git rev-parse HEAD` | 完整 commit hash（工具会归一为小写，6–64 位十六进制） |
| `description` | `git show -s --format=%B <hash>` | 完整提交信息（标题 + 正文），去首尾空白 |
| `committedAt` | `git show -s --format=%cI <hash>` | ISO 8601 字符串，带时区 |

**默认只报当前 HEAD**。只有用户明确说"最近 N 个提交 / 从 A 到 B / 某个 hash"时，才读取对应范围：

```bash
git log --reverse --format=%H <范围或 -n N>
```

按从旧到新的顺序逐条读取、逐条调用；某条失败立即停，说明哪些已成功、哪条失败，**不自动重试**。范围仅限当前分支可达的提交；含 merge commit 或疑似来自其他分支的提交时，先列出让用户确认，不静默上报。

上报前先用 `git log -1 --format=%h%n%cI%n%s` 核对 HEAD 的短 hash / 时间 / 标题就是用户所指的提交：用户说"刚才的提交"但 HEAD 明显对不上、或用户尚未提交时，停下来问，不给旧 HEAD 误报。**未提交的工作区改动不报**。

调用：

```text
ki_event_record(
  scope=<scope>, event="<#N 或 evt_…>", action="commit",
  branch=<branch>, origin=<归一后的 origin>, hash=<完整 hash>,
  description=<完整提交信息>, committedAt=<ISO 8601>
)
```

- 可选字段为空时直接省略，不传空串。
- 上限：`branch` ≤ 200、`origin` ≤ 500、`description` ≤ 1000、`hash` 6–64 位十六进制；超限时告知用户并请其确认缩写 / 裁剪，**不偷偷截断**。
- 事件级唯一：`origin` 与 `branch` 是事件级字段，首次上报后固定；后续不一致会返回 `EVENT_COMMIT_ORIGIN_MISMATCH` / `EVENT_COMMIT_BRANCH_MISMATCH`。出现冲突时展示已有值与当前值，让用户确认是事件号错了还是仓库 / 分支不对；若只是同一仓库的 SSH / HTTPS 写法不同，确认后以事件已有值为准；**不自动改写，不换事件重试**。
- **同事件同 hash 幂等**：重复上报返回已有记录并带 `duplicate: true`，不会追加第二条；把 `duplicate=true` 当作已上报成功，不重复调用。
- 提交记录一旦写入不提供修改 / 删除入口；写前核对字段。

---

## 3. Issue 上报 / 更新 / 删除

### 3.1 上报（`action="issue_add"`）

必填字段缺失或含糊时问用户，**不擅自默认 P2 / 非阻塞**；用户只给口语描述（如"很严重"）时，先确认到 `P0`–`P3` 与 `阻塞` / `非阻塞` 再上报：

| 字段 | 要求 |
|---|---|
| `description` | 非空，≤ 2000 字；用户描述的问题是什么 |
| `severity` | 只能是 `P0` / `P1` / `P2` / `P3`；用户没给就问，不猜 |
| `blocking` | 布尔值：`true`=阻塞 / `false`=非阻塞；用户没给就问 |

可选字段（有真实依据才传，不编造）：

| 字段 | 要求 |
|---|---|
| `file` | 仓库相对路径，可带行号如 `src/a.ts:12` 或 `src/a.ts:12-18`；≤ 300 字 |
| `codeBlock` | 对应代码正文（≤ 8000 字），从当前仓库实际文件读取，或使用用户给出的真实代码 |
| `codeLanguage` | 代码语言标识（如 `typescript` / `python`），≤ 32 字 |
| `consequence` | 不修复会怎样，≤ 2000 字 |
| `fixSuggestion` | 修复建议，≤ 2000 字 |

用户只给了 `file:line` 时，可从仓库读取该处代码作为 `codeBlock`；只截取问题相关的最小片段（整段不要超过 8000 字）。如果用户针对的是某次已提交代码、而当前工作区有未提交改动，用 `git show <hash>:<path>` 读该提交版本，不拿当前脏文件冒充；文件不存在或读不到就说明，不虚构代码。代码含密钥 / Token / 真实内网地址等敏感信息时先提醒用户脱敏。

```text
ki_event_record(
  scope=<scope>, event="<#N 或 evt_…>", action="issue_add",
  description=<描述>, severity=<P0–P3>, blocking=<true|false>,
  file=<可选>, codeBlock=<可选>, codeLanguage=<可选>,
  consequence=<可选>, fixSuggestion=<可选>
)
```

回执必须带 `issueId`，方便后续更新 / 删除：

```text
已上报 #N Issue <issueId>（<severity> / <阻塞|非阻塞>）：<描述摘要>
```

新建 Issue 初始状态为未解决（open），`issue_add` 不接受 `status`；状态变更统一走 `issue_update`。

### 3.2 更新（`action="issue_update"`）

需要用户提供或上下文里已有的 `issueId`（`iss_...`）；没有就问，**不要凭描述猜 Issue**（MCP 读工具不返回 Issue 列表）。一次至少传一个改动字段，只传用户要求修改的字段：

- 修改内容 / 等级 / 阻塞 / 代码：传对应字段。
- 置为已解决：`status="resolved"`。
- 置为已拒绝：`status="rejected"` + 非空 `rejectReason`（≤ 1000 字）；用户只说"拒绝"没说原因时，先问原因。`rejectReason` 只在 `status="rejected"` 时传入。
- 重新打开：`status="open"`。

```text
已更新 #N Issue <issueId> → <已解决|已拒绝（原因：…）|未解决>
```

### 3.3 删除（`action="issue_delete"`）

只在用户明确要求删除某条 Issue（误报 / 重复 / 不再需要）时执行，必须带 `issueId`：

```text
已删除 #N Issue <issueId>
```

删除不可由 MCP 恢复；不自动清理、不在用户未要求时删除。

---

## 4. 错误处理

| 错误 | 处理 |
|---|---|
| `EVENT_NOT_FOUND` / `OPEN_API_EVENT_NOT_FOUND` | 事件号不存在：让用户确认事件号；不猜、不新建事件（CLI 输出会附可用未收口清单） |
| `GIT_ERROR` / 非 git 仓库 / 无 HEAD / 无 origin / detached HEAD | 说明缺哪项（先提交、设置 remote 或切回分支），请用户提供；不把 `HEAD` 当分支名，不猜 origin |
| `EVENT_COMMIT_ORIGIN_MISMATCH` / `EVENT_COMMIT_BRANCH_MISMATCH` / `OPEN_API_EVENT_COMMIT_*_MISMATCH` | 展示已有值与当前值，让用户确认事件 / 仓库 / 分支；不自动覆盖 |
| `EVENT_RECORD_INVALID` / `OPEN_API_EVENT_RECORD_INVALID` | 按返回的字段原因补齐或改小；不静默截断，不原样重试 |
| `EVENT_COMMIT_LIMIT_EXCEEDED` / `OPEN_API_EVENT_COMMIT_LIMIT_EXCEEDED` / `EVENT_ISSUE_LIMIT_EXCEEDED` | 单事件达到 100 条上限；停止上报并告知用户 |
| `CONTRACT_TOO_OLD` | 服务端暂不支持 `ki-client commit add`（或上传接口关闭）：提交记录改走 MCP 2.2 兜底；Issue 不受影响 |
| `OPEN_API_TOKEN_READONLY` | 用的是只读 Token，不能上报：说明无法写入，换可写 Token；不绕过 |
| `EVENT_ISSUE_NOT_FOUND` | `issueId` 不存在或已删除；让用户核对 |
| `EVENT_COMMIT_NOT_FOUND` | `commitId` 不存在或已删除（页面删除提交记录时可能出现）；让用户刷新详情核对 |
| `EVENT_ISSUE_REJECT_REASON_REQUIRED` | 已拒绝缺少原因：问用户原因后重调 `issue_update` |
| `SCOPE_READONLY` / `OPEN_API_SCOPE_READONLY` / 无权限 / 工具不可见 | 说明当前会话或库不可写，停止；不重试、不绕过 |
| 其他错误 | 原样反馈错误信息与错误码；不盲目重试 |

---

## 5. 示例

**示例 1：上报最近一次提交**

用户：把刚才的提交上报到 #N。

动作：确认 scope（读项目 AGENTS.md 或用户给出）与事件号，核对 HEAD 是用户所指提交；优先执行：

```bash
ki-client commit add --scope <scope> --event '#N'
```

若 `ki-client` 不可用或服务端报 `CONTRACT_TOO_OLD`，再回退 2.2 读 git 并调 `ki_event_record(action="commit", ...)`。

回执：

```text
已上报 #N 提交 8f3a2c（feat/event-commit-issue）：feat: 支持提交记录上报
```

**示例 2：上报 Issue**

用户：把 `src/lib/foo.ts:42` 的空指针问题上报成 Issue，P1，阻塞；后果是请求失败，建议先判空。

动作：读取该文件对应代码作为 `codeBlock`，`codeLanguage="typescript"`，调 `issue_add`。

回执：

```text
已上报 #N Issue iss_mx9k2a_7f3a2c（P1 / 阻塞）：src/lib/foo.ts:42 存在空指针访问
```

**示例 3：更新状态**

用户：`iss_mx9k2a_7f3a2c` 已经修好了，标已解决。

动作：确认 scope / 事件号后调 `ki_event_record(action="issue_update", issueId="iss_mx9k2a_7f3a2c", status="resolved")`。

回执：

```text
已更新 #N Issue iss_mx9k2a_7f3a2c → 已解决
```

---

## 6. 反模式

- 未等用户明确触发就自动上报，或监听 / 扫描 git 历史、挂 git hook
- 猜 scope、猜事件号，或替用户挑选事件 / Issue
- 编造 branch / origin / hash / 提交时间 / 提交信息，或把 `HEAD` 当分支名
- 直接上报 SSH 远程地址导致页面链接不可用；忽略已有的分支 / 仓库冲突
- 同一个 action 里混传 commit 与 Issue 字段，或一次调用上报多条
- 用户没给严重等级 / 阻塞标记时擅自默认
- 编造 `codeBlock`，或把密钥 / 真实内网地址等敏感信息写进记录
- 超长字段偷偷截断；写失败后不告知用户就重试；重复上报返回「已存在」时仍反复调用
- 有可用 `ki-client commit add` 时仍绕开它手工抄字段调 MCP（除非它不可用 / 服务端不支持 / 用户明确要求）
- 缺 `issueId` 就猜一条 Issue 来更新 / 删除；用户没要求就删除
- 把本 skill 当成事件创建 / 收口 / 文档绑定 / 记忆沉淀通道

---

## 7. 与相关 skill 的关系

| skill | 关系 |
|---|---|
| `event-report` | 它负责事件本身：建事件、查重、文档三分法、收口；本 skill 只负责事件附属的提交记录与 Issue。没有事件号 / 需要收口 → 交回用户走事件流程，不自动创建 |
| `agents-md-init` | 没有依赖：本 skill 是手动触发，**不往 AGENTS.md 写自动触发行**，也不需要修改 `agents-md-init` |
| `ki-client` | 提交记录上报的首选通道 `ki-client commit add`（自动采集 git、SSH origin 归一、同 hash 幂等）；Issue 与兜底仍走 MCP |
| `ki-memories` | 不写项目记忆；事件有提交记录时，AI 分析 / 追问 / 沉淀会按工作区模式读取提交与 Issue 证据 |

---

## 8. 首次使用自检

1. 提交记录先试 `ki-client commit add`；不可用 / 服务端不支持（`CONTRACT_TOO_OLD`）再检查 `ki_event_record` 是否可见。Issue 必须有 `ki_event_record`；不可见 → 当前为只读会话 / 无写权限，停止并告知用户。
2. scope 与事件号明确吗？不明确 → 问用户一次，不猜。
3. 仓库是 git 仓库且有 `origin` 吗？不是 / 没有 → 告知用户并请其提供，不编造。
4. 用户只是让你"看看提交记录"而不是上报吗？是 → 只读 `git log`，不调用本 skill 的写工具。
