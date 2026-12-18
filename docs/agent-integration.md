# Agent 集成：Skill 与记忆规则

kisearch 面向 AI Agent 提供四类资产：**记忆入口 Skill**（`ki-memories`，检索与写入的唯一入口）、**记忆行为 Skill**（`agents-md-init`，记忆规则也由它承载）、**沉淀执行 Skill**（`wiki-sink`，任务 / 模块 → 一篇长期 wiki）、**外部配套 Skill**。

| 资产 | 位置 | 作用 |
|---|---|---|
| `ki-memories` | [`skills/ki-memories/SKILL.md`](../skills/ki-memories/SKILL.md) | 记忆唯一入口：`ki_recall` 预取该读哪几篇 → 读正文 → `ki_search` 四步走兜底 + scope 约定 / 落点白名单 / 写入边界（原 `ki-search` skill 已并入） |
| `task-recall` | [`skills/task-recall/SKILL.md`](../skills/task-recall/SKILL.md) | 开工前预取：任务画像 → `ki_recall` → 按清单读正文；含触发判据与 6 条禁忌 |
| `agents-md-init` | [`skills/agents-md-init/SKILL.md`](../skills/agents-md-init/SKILL.md) | 记忆行为口径真源：初始化 AGENTS.md 结构 + 主动沉淀（何时写、写哪、怎么查重）+ 代码片段格式 + 会话收尾自查与汇报四要素（+ 写工具返回 url 时的「文档链接」条件要素）+ 近期工作归档 |
| `wiki-sink` | [`skills/wiki-sink/SKILL.md`](../skills/wiki-sink/SKILL.md) | 任务 / 模块沉淀执行：判值（四条判据）→ 只读取证 → 查重选落点 → 写 1 篇 `lifecycle=wiki` → 回查 + 清理提议；有未收口事件在跟转 `event-report`，不建事件 |
| `ki-search-first` | [HACK-WU/skills](https://github.com/HACK-WU/skills/tree/master/skills/ki-search-first) | 所有任务的记忆前置：先查项目记忆，再进入代码/专家/解决方案路径 |
| `ki-memory-lookup` | [HACK-WU/skills](https://github.com/HACK-WU/skills/tree/master/skills/ki-memory-lookup) | 只读查询 SSOT，按记忆类型选择目录导航或语义检索 |
| `ki-memory-write` | [HACK-WU/skills](https://github.com/HACK-WU/skills/tree/master/skills/ki-memory-write) | 统一查重、格式校验、双写、刷新、校验与结账删除 |

> 加载顺序与使用规则见 [`skills/agents-md-init/SKILL.md`](../skills/agents-md-init/SKILL.md)。

## 工作流：先查、再判断、后写入

```text
ki-search-first
        ↓
ki-memory-lookup（按需查询既有记忆）
        ↓
完成分析或提炼记忆内容
        ↓
ki-memory-write（查重后写入并校验）
```

1. **`ki-search-first`：任何任务先查记忆**
   - 先查项目已有记忆，再决定是否需要读代码、查专家资产或查解决方案。
   - 已定位到要修改的代码时，额外查强关联（走 `strong-relation` skill「查询强关联」），确认改动会牵动哪些模块。
   - 记忆不可用或没有命中时降级继续，不阻塞主任务；但「没有命中」不等于「项目中不存在」。

2. **`ki-memory-lookup`：查询只读，按记忆类型选路径**
   - 专题记忆、前端组件库、后端组件库、前端开发测试规约、后端开发测试规约、接口信息、数据流、错误库优先用语义检索；查询带上功能模块名 / 组件名 / 类名与关键代码符号。
   - 决策记忆、待生效变更优先用 `ki_group_list` 目录导航（`ki-memories` §5）；强关联改走 `strong-relation`「查询强关联」；要列全量时用 `mode="full"`。
   - 同一 Group 读多条时用 `ki_get_module_info` 的 `relations` 数组（≤10 条），逐条核对返回。
   - 只负责查询；与代码实际不一致时，以代码为准。

3. **`ki-memory-write`：统一写入，避免记忆退化**
   - 写入前先查重：同一 Group 下已有相同 Relation 时更新，不重复创建。
   - 持久化记忆统一用 `ki_sync_relation` / `ki_bulk_sync_relation`，不要用只写向量层的 `ki_store` / `ki_bulk_store`。
   - 内容用纯文本描述与列表，不放 YAML frontmatter、Markdown 标题或表格；需要语义召回时，关键词必须是正文中真实出现的自然语言词汇。
   - 写入后刷新 Group 视图并抽查落盘结果；`vector=false` 只用于待生效变更台账（经目录查询，不依赖语义检索）。
   - `ki_delete_relation` 仅在明确要求遗忘时使用；其余情况优先覆盖更新。待生效变更在正式落地后再结账删除。

> 建议写入：稳定的项目约定、历史决策、接口信息、数据流、错误解法、跨模块关联。不要写入：一次性诊断、短期上下文、未经确认的推测。

## 开工前预取：`ki_recall`

拿到新任务 / 需求 / bug，**在动手前先预取一次相关文档**——尤其是不熟悉该模块、只有现象没定位、或改动会跨多个文件时。

```text
写任务画像（2-3 句：目标 / 涉及 / 现象 / 期望） + scope
        ↓  ki_recall
候选清单（why / rankInScope / alsoIn） + nextActions
        ↓  按 nextActions 读前 1-2 篇（ki_get_module_info）
开始改码
```

**调用示例**：

```json
{
  "scope": "kisearch-docs",
  "task": "删除一篇文档以后，用 ki_search 还能把它搜出来，怀疑向量没删干净，要查删除链路的兜底逻辑",
  "hints": ["delete-relation", "向量残留"],
  "limit": 8
}
```

**四条使用要点**：

| 要点 | 说明 |
|---|---|
| `scope` 必填 | 工具**不会**替你挑库；漏传会报错并回「可用库 / 视图清单」，按清单补传即可。本仓常用视图 `kisearch-docs` |
| 不提问 | `task` 是描述不是问句；`ki_recall` 只找文档，不给结论（要结论用 `ki_ask`） |
| 结果要消费 | `nextActions` 里是可直接执行的 `ki_get_module_info` 参数；**不读正文就下结论**是最常见的误用 |
| 不完整要如实说 | `partial` = 只读到片段或轮次耗尽；`skipped` = 那些库没参与（无权 / 不存在）；二者都不能当成「没有相关文档」。**需要模型**：未配置模型 / 未确认外发时直接不可用，改用 `ki_search` |

**与其他工具的分工**（`ki_recall` 不会替代它们）：

```
ki_recall          → 只有任务描述，不知道读哪篇
ki_search          → 知道搜什么词，要片段
ki_get_module_info → 知道 group + 名称，要读全文
ki_ask             → 读完了，要一个综合结论
```

配套 skill：[`skills/task-recall`](../skills/task-recall/SKILL.md)（触发判据、画像模板、消费规则、禁忌）。

## 安装

**本仓库的 Skill**（基于 [`HACK-WU/skills`](https://github.com/HACK-WU/skills) 的 `skill-install.sh`，用 `--repo` 指定本仓库）：

```bash
# 安装本仓库全部 skill
curl -fsSL https://raw.githubusercontent.com/HACK-WU/skills/master/scripts/skill-install.sh | \
  bash -s -- --repo HACK-WU/kisearch -t /path/to/your-project

# 只安装指定 skill（如 ki-memories）
curl -fsSL https://raw.githubusercontent.com/HACK-WU/skills/master/scripts/skill-install.sh | \
  bash -s -- --repo HACK-WU/kisearch -n ki-memories -t /path/to/your-project
```

**三个 ki 配套 Skill**：

```bash
curl -fsSL https://raw.githubusercontent.com/HACK-WU/skills/master/scripts/skill-install.sh | \
  bash -s -- --repo HACK-WU/skills \
  -n ki-search-first,ki-memory-lookup,ki-memory-write \
  -t /path/to/your-project
```

> 安装器基于 `npx skills`（需 Node.js ≥ 22），使用管理源 `~/.hackwu-skills/` 持续跟踪，支持 `update` / `remove` / `list`。

**记忆行为规则**：无需单独放置 —— 记忆行为口径（主动沉淀、代码片段格式、会话收尾自查与汇报、归档）已并入 `agents-md-init` skill，装好该 skill 即可：

```bash
curl -fsSL https://raw.githubusercontent.com/HACK-WU/skills/master/scripts/skill-install.sh | \
  bash -s -- --repo HACK-WU/kisearch -n agents-md-init -t /path/to/your-project
```

> 之前按旧指引放在 `<项目>/rules/ai-codekb-memory.md` 的文件可以删掉：内容已由 skill 承接，两份并存会出现两套口径。

> **改完 skill 记得重装**：安装是把 skill 文件**复制**到本机 skill 目录（不是软链），改仓库里的 `SKILL.md` 不会自动生效——运行期读的是已安装那份。改完源码后重跑上面的安装命令（或直接覆盖本机 skill 目录里的同名文件），否则改动会静默失效。

> 存量用户迁移：旧版 `ki setup` 使用 `~/.ki-targets`，现已由安装器的 `~/.skill-targets`（或当前目录 `./.skill-targets`）取代，旧配置不再生效；如需保留原目标列表，请迁移到新文件。

## 相关文档

- [mcp-tools.md](./mcp-tools.md) —— 工具参数
- [mcp-http.md](./mcp-http.md) —— 接入方式与鉴权
- [codekb-agent-guide.md](./codekb-agent-guide.md) —— Agent 检索/写入行为规则
- [ki-command-guide.md](./ki-command-guide.md) —— Agent 常用命令语法
