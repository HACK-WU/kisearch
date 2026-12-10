# 文档索引

按「我想做什么」找文档。全部文档都在本目录，文件名为准；不确定从哪开始，先看 [快速开始](../README.md#quickstart)。

## 第一次用

| 我想… | 看这篇 |
|---|---|
| 安装、初始化配置、首次导入 | [build-kb.md](./build-kb.md) |
| 了解配置项（数据目录 / embedding / llm / scope） | [configuration.md](./configuration.md) |
| 把外部 Markdown 目录导进来（参数、幂等、预检、清理） | [import.md](./import.md) |
| 确认导入/写入是否成功 | [verify-index.md](./verify-index.md) |

## 日常操作

| 我想… | 看这篇 |
|---|---|
| 查知识（索引直查 / 语义检索 / 未命中怎么办） | [query-kb.md](./query-kb.md) |
| 把远端库里的图 / 正文取回本地，或把文档、知识地图推上去 | [ki-client.md](./ki-client.md) |
| 管理 Group（创建 / 删除 / 列表 / 分区） | [group.md](./group.md) |
| 备份与恢复 scope | [backup-restore.md](./backup-restore.md) |
| 看几个完整的使用场景 | [workflows.md](./workflows.md) |
| 在事件里让 AI 找参考文档（配置检索范围、看懂候选、引用失效怎么办） | [ai-find.md](./ai-find.md) |

## 参考

| 内容 | 文档 |
|---|---|
| 全部 CLI 命令与参数 | [cli.md](./cli.md) |
| 把多个知识库聚合成一个名字（知识视图） | [cli.md 的 `view` 章节](./cli.md#view) · [configuration.md](./configuration.md#视图存储viewsjson) |
| 多库一起查时，结果为什么这样排序、分数怎么读 | [multi-scope-ranking.md](./multi-scope-ranking.md) |
| 配置项逐条说明与字段校验 | [configuration.md](./configuration.md) |
| **给外部程序（AI Agent / CI）上传文档**：`curl` / `tar` 推文件、进度查询、Token 与开关 | [open-api.md](./open-api.md) |
| MCP HTTP 共享单例、鉴权、`/api/*` 路由 | [mcp-http.md](./mcp-http.md) |
| 24 个 MCP 工具及参数 | [mcp-tools.md](./mcp-tools.md) |
| 常见报错与恢复方式 | [error-handling.md](./error-handling.md) |

## 机制与设计

| 内容 | 文档 |
|---|---|
| 数据文件、运行链路、导入链路、向量层与标签 | [architecture.md](./architecture.md) |
| **AI 链路总览**：入口、三层循环、工具层、关键不变量 | [ai-chain.md](./ai-chain.md) |
| 多库联合查询（视图 / `--scope a,b`）的执行流程：哪些库参与、每库取多少、超时与降级 | [multi-scope-query.md](./multi-scope-query.md) |
| 多库联合查询的排序分数怎么算、怎么读 | [multi-scope-ranking.md](./multi-scope-ranking.md) |
| 单库查询的排序分数怎么算（字面倍率、名次分、候选范围） | [single-scope-ranking.md](./single-scope-ranking.md) |
| 检索阈值（Threshold）该设多少：单库与多库为什么不能套用同一个值 | [search-threshold.md](./search-threshold.md) |
| zvec 数组标签字段：包含过滤语法、空值三态、32 值上限、迁移限制与现存缺陷 | [zvec-array-tags.md](./zvec-array-tags.md) |
| 文档多语言代码块写法（`::: code-group`） | [markdown-multilang.md](./markdown-multilang.md) |

## Agent 集成

| 内容 | 文档 |
|---|---|
| Skill / Rule 安装，以及「先查、再判断、后写入」工作流 | [agent-integration.md](./agent-integration.md) |
| **新增 AI 功能时如何复用现有循环 / 工具 / 上下文** | [ai-feature-reuse.md](./ai-feature-reuse.md) |
| Agent 常用命令语法（codekb 规则的公共参考） | [ki-command-guide.md](./ki-command-guide.md) |
| Agent 检索/写入行为规则（四步走、白名单/黑名单） | [codekb-agent-guide.md](./codekb-agent-guide.md) |

> `ki-command-guide.md` 与 `codekb-agent-guide.md` 是**给 AI 工具读的规则文件**，不是入门教程；人类读者优先看上面各节。

## 归档

以下为内部一次性产物，保留供追溯，不再维护：

- [archive/req-chat-mcp-tools-refactor.md](./archive/req-chat-mcp-tools-refactor.md) —— AI 对话工具化改造的 PM 需求报告
- [archive/assessment-langchain-adoption.md](./archive/assessment-langchain-adoption.md) —— 是否引入 LangChain 的技术评估

## 约定

- 命令、参数、工具数量以代码为准：CLI 见 [`bin/ki.mjs`](../bin/ki.mjs)、MCP 工具见 [`src/lib/mcp-tools/`](../src/lib/mcp-tools/)、Web 页面见 [`web/src/router/routes.tsx`](../web/src/router/routes.tsx)。
- 指南类文档写「场景 + 步骤 + 验证」，参考类文档写「语法 + 参数 + 示例」，同一事实只在最合适的一篇里写全，其余引用。
