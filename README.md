# kisearch

<p align="center">
  <strong>AI Agent 知识索引与长期记忆系统 · RAG 语义检索 + 结构化知识索引</strong>
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.3.0--beta-blue">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-green">
  <img alt="node" src="https://img.shields.io/badge/node-%3E%3D18-339933">
  <img alt="typescript" src="https://img.shields.io/badge/TypeScript-jiti-3178c6">
</p>

---

## 📑 目录

- [📖 项目介绍](#intro)
- [🧠 Agent 长期记忆](#agent-memory)
- [🆚 与常规 RAG 的差异](#why-not-rag)
- [🧩 核心概念](#concepts)
- [🚀 快速开始](#quickstart)
- [🔌 接入 Agent](#mcp)
- [🛠️ 命令与工具](#cli-commands)
- [🖥️ 内置 Web 前端](#web)
- [📚 文档地图](#docs)
- [🔒 设计约束](#constraints)
- [🤝 参与开发](#contributing)
- [📄 License](#license)

---

## <a id="intro"></a>📖 项目介绍

`kisearch`（CLI 命令：`ki`）是面向 AI Agent 的**结构化知识索引与长期记忆系统**，主要通过 MCP 协议向 Agent 暴露，同时提供 CLI 与内置 Web 前端。它把项目知识组织成 **Group 树 / Relation 结构化视图**，叠加 [**zvec**](https://github.com/alibaba/zvec) 混合检索引擎（语义 + BM25 + RRF 融合），让 Agent 既能「语义搜到」，也能「按索引直查原文」。

```text
发现层  zvec 向量引擎：语义召回 · BM25 全文 · RRF 融合 · 长期持久化
交付层  kisearch：Group 树导航 · Relation 热缓存 · 原文全文交付
记忆层  MCP 工具：Agent 写入 · 更新 · 回忆 · 组织 · 删除
```

**三层架构**

![kisearch 架构](./assets/architecture.svg)

**运行时架构总览**

![kisearch 运行时架构总览](./assets/runtime-architecture.png)

**Web 前端 · 知识库浏览**

![kisearch Web 前端 · 知识库浏览](assets/overview.png)

## <a id="agent-memory"></a>🧠 作为 AI Agent 的长期记忆系统

知识库解决「有哪些资料可以查」，记忆系统解决「Agent 在不同会话之间需要记住什么、如何更新、何时遗忘」。`kisearch` 用同一套 Group / Relation / 本地 KB / 向量索引同时覆盖两种场景：

| 使用视角 | 典型内容 | 主要操作方式 |
|---------|---------|-------------|
| **知识库** | 外部 Wiki、项目文档、架构说明、API 资料 | `ki import`、`ki search`、MCP 查询工具 |
| **Agent 记忆** | 用户偏好、项目约定、历史决策、排障结论 | Agent 通过 MCP 写入、更新、检索和删除 |

| Agent 动作 | MCP 工具 | 作用 |
|-----------|---------|------|
| 回忆 | `ki_search`、`ki_group_list`、`ki_get_module_info` | 语义检索、按结构导航、读取原文 |
| 记住 | `ki_sync_relation`、`ki_bulk_sync_relation` | 写入带 Group / Relation 的结构化记忆 |
| 更新 | `ki_sync_relation`、`ki_bulk_sync_relation`、`ki_edit_relation` | 整篇覆盖；大 Relation 可多轮按行修改 |
| 组织 | `ki_group_create`、标签、scope | 建立记忆层级、分类和项目隔离 |
| 遗忘 | `ki_delete_relation` | 删除指定 Relation 及其 KB、缓存和向量 |

```text
Agent 从当前对话或代码中提取稳定事实
        ↓
通过 ki_sync_relation 写入结构化记忆
        ↓
后续会话通过 ki_search / ki_group_list 回忆
        ↓
事实变化时覆盖更新；过期或错误时删除
```

> 这里的「记忆」是**可由 Agent 管理的持久化基础设施**：系统负责存储、索引、检索和生命周期管理；是否值得记住、写入什么、何时更新，由 Agent 的工作流或提示词决定。

## <a id="why-not-rag"></a>🆚 与常规 RAG 的差异

常规 RAG 把文档切块 → embedding → 向量检索 → 返回 chunk。kisearch 在此之上叠加结构化知识索引：

| 维度 | 常规 RAG | kisearch |
|------|---------|----------|
| **知识组织** | 无序 chunk，无层级关系 | Group 树 + Relation 索引，知识有归属有层级 |
| **检索结果** | chunk 片段，可能断裂缺上下文 | 原文全文（命中时可直接引用原文） |
| **查询路径** | 仅语义检索一条路 | **双路径**：已知索引时精准直查；未知时语义检索兜底 |
| **原文定位** | 黑盒召回 | 每条结果带 `group` / `relation` 定位字段 |
| **符号检索** | 弱（纯语义向量，camelCase 难匹配） | BM25 全文路支持类名 / 方法名精确召回 |
| **状态管理** | 无状态 | 冷热治理 + 评分衰减 + 使用计数，热点优先 |
| **跨会话** | 一次性检索，无积累 | 长期记忆库，Agent 沉淀的知识持续积累 |

> **一句话**：常规 RAG 解决「搜得到」，kisearch 同时解决「搜得到 + 看得见 + 定位到原文」。

## <a id="concepts"></a>🧩 核心概念

| 概念 | 含义 |
|------|------|
| `scope` | 项目隔离标识，不同 scope 物理隔离（`scopeMode: default` 自动创建 / `strict` 需注册） |
| `Group` | 知识分组路径，如 `项目/告警系统设计/告警处理服务` |
| `Relation` | 某个 Group 下可被检索和命中的知识条目（含 memoryId / sourcePath） |
| `module-info` | Relation 对应的 Markdown 原文 |
| 标签（Tag） | 文档级自定义标签（数组字段），用于检索过滤；无内建标签 |
| 记忆（Memory） | Agent 可跨会话持续积累、更新和删除的知识，带评分衰减与冷热治理 |

## <a id="quickstart"></a>🚀 快速开始

### 1. 安装

```bash
# 方式一：一键安装 CLI（推荐）
curl -fsSL https://raw.githubusercontent.com/HACK-WU/kisearch/master/scripts/install-latest.sh | bash

# 方式二：源码安装
git clone git@github.com:HACK-WU/kisearch.git && cd kisearch
npm install && npm link
npm run build:zvec-engine   # 必需：运行时从 dist/zvec-engine 加载向量引擎
```

#### 取件客户端（可选）

`ki-client` 是配套的**取件客户端**：MCP 只回答「图在哪」，图片和正文的字节由它取回本地（输出绝对路径与 sha256）。不装不影响上面任何功能。

```bash
# 方式一：从 Release 附件装（不需要仓库源码）
# 最新正式版（只有预发布版时这条会 404，用下一条）
npm install -g https://github.com/HACK-WU/kisearch/releases/latest/download/ki-client.tgz
# 指定版本（把 <主包tag> 换成具体值，如 v1.3.0-beta）
npm install -g https://github.com/HACK-WU/kisearch/releases/download/<主包tag>/ki-client.tgz

# 方式二：源码安装（在仓库的 ki-client 子目录里构建后再全局安装）
git clone git@github.com:HACK-WU/kisearch.git
cd kisearch/ki-client
npm install && npm run build && npm i -g .

# 装完确认
ki-client --version
```

- **源码安装必须在 `ki-client` 目录里执行 `npm i -g .`**：在仓库根执行装的是主包 `ki`，不是客户端。
- 与主包各自独立升级：客户端版本用 `ki-client --version` 看，不必与主包 tag 相同。
- 需要 Node ≥ 18（主包要 ≥ 22.20）。
- 上手三步：`ki-client remote add <名字> <地址> --token-stdin` 配源 → `ki-client ping` 自检 → `ki-client asset get --scope <库> --group <组> --refs <图> --out <目录>` 取图。
- 完整命令、配置与错误码见 [`docs/ki-client.md`](./docs/ki-client.md)。
- 注意：`npm i -g github.com/HACK-WU/kisearch/ki-client` 这种写法不成立 —— npm 不接受带子目录的 git 地址。

### 2. 初始化配置

```bash
ki config init        # 生成 ~/.ki/config.yaml
ki doctor             # 校验配置、目录、Embedding 密钥与向量维度
```

```yaml
dataDir: $HOME/.ki/kb
backupDir: $HOME/.ki/backup
vectorDir: $HOME/.ki/vector        # 每个 scope 独立 Collection：collections/<scope>
embedding:
  provider: dashscope              # 仅错误文案显示名，实际厂商由 baseURL 决定
  baseURL: https://maas.qianwenaiapi.com/compatible-mode/v1
  apiKey: ${DASHSCOPE_API_KEY}     # 显式引用环境变量，不做隐式回退
  model: qwen3.7-text-embedding-flash
  dimension: 1024                  # 必须与建库时一致
  queryTimeoutMs: 3000             # 查询 embedding 超时（ms）
scopeMode: default                 # default 自动创建 scope；strict 需显式注册
```

> **Embedding API 密钥获取**：<https://platform.qianwenai.com/home/api-keys>。将密钥填到 `embedding.apiKey`（明文），或用 `${DASHSCOPE_API_KEY}` 引用同名环境变量（推荐）；系统不做任何隐式回退。
>
> 用 `${DASHSCOPE_API_KEY}` 这类引用时，该变量必须对**实际执行引擎的进程**可见：daemon 由 `ki mcp` 启动则继承 shell 环境即可；**由 IDE 以 stdio 直接拉起引擎**时 IDE 不继承 shell 环境，才需要在客户端 `env` 补上（正常用 stdio 桥接 daemon 时不需要）。完整配置项见 [`docs/configuration.md`](./docs/configuration.md)。

### 3. 导入外部 Wiki

```bash
ki import \
  --scope my-project \
  --source /path/to/wiki \
  --group Wiki \
  --chunk-size 1000 \
  --chunk-overlap 150
```

幂等追加：重复执行同一条命令即增量更新（内容未变不重算；同名不同来源默认覆盖，需保留旧文档时用 `--conflict-mode suffix`）。参数与冲突策略见 [`docs/import.md`](./docs/import.md)。

### 4. 验证检索

```bash
ki search "用户登录流程" --scope my-project
```

结果带 `group` / `relation` 定位字段；需要整篇原文时加 `--original`。查询技巧见 [`docs/query-kb.md`](./docs/query-kb.md)。

### 5. 启动 MCP 与 Web 前端

```bash
cd web && npm install && npm run build && cd ..   # 仅首次或前端改动后需要
ki mcp --http --web
# 浏览器打开 http://127.0.0.1:7423/
```

## <a id="mcp"></a>🔌 接入 Agent

HTTP 模式（推荐，多 IDE / 远程共享同一进程）：

```json
{
  "mcpServers": {
    "ki": {
      "url": "http://127.0.0.1:7423/mcp",
      "headers": { "Authorization": "Bearer <your-token>" }
    }
  }
}
```

- 回环绑定（仅本机）免鉴权时可省略 `headers`；跨机访问需绑定 `0.0.0.0` 并强制 Token。
- stdio 模式用 `{"command": "ki", "args": ["mcp"]}` 即可：它会桥接到本机 daemon，不会另开向量库持锁进程，**Token 与 API Key 都在 daemon 侧，无需在客户端 `env` 里填**。只有 `daemon` 未运行、由 IDE 直接拉起引擎，且配置用 `${ENV_VAR}` 引用密钥时才需要补 `env`（IDE 不继承 shell 环境）。
- 连接 URL 需与 `ki mcp status` 输出的 `host` / `port` 完全一致。

```bash
ki mcp --http --web                    # 启动（HTTP + 前端）
ki mcp --http --daemon                 # 后台常驻
ki mcp restart                         # 重启（幂等，等待就绪后返回）
ki mcp status                          # 只读查看状态
ki mcp stop                            # 关闭本机所有实例并清理 lock

ki mcp token generate --scope team-a   # 生成授权 Token（单个 / 逗号分隔多个 / all）
ki mcp token list                      # 列出 Token（含明文与授权 scope）
ki mcp token update <id> --scope team-b
ki mcp token delete <id>
```

> 启动前会自动预检：配置文件语法/字段错误、目录不可用等**本地硬错误** fail-loud；**embedding（向量模型）侧的任何失败都只告警并继续启动**（网络故障、未配置 key、密钥无效 401、402 欠费、维度不符……）—— 全文检索、浏览与 FTS-only 导入不受影响，页面会把向量功能降级并显示具体原因（密钥失效、维度不符等能给出修复路径的会一并带出）。详见 [`docs/mcp-http.md`](./docs/mcp-http.md)。

## <a id="cli-commands"></a>🛠️ 命令与工具

| 命令 | 说明 |
|------|------|
| `import` | 外部 Markdown 导入（幂等追加；`--conflict-mode` / `--no-vector` / `--no-assets`） |
| `datasource` | 数据源登记与同步：`add` / `sync` / `prune` / `list` / `remove` |
| `group` | Group 管理：`create` / `delete` / `list` |
| `get-module-info` | 读取本地 KB 原文（批量 ≤10 条） |
| `sync-relation` | 写入 / 更新 Relation + 本地 KB |
| `delete-relation` | 删除单条 Relation（cache / KB / wiki / 向量四层） |
| `search` | 语义检索（`hybrid` 默认 / `fulltext` 不调用 embedding） |
| `store` / `bulk-store` | 只写向量层（单条 / 批量） |
| `scope` | scope 管理：`list` / `delete` / `clear` |
| `doc` | 向量文档：`list` / `delete` |
| `tag` | tag 发现：`list` |
| `config` | 配置：`init` |
| `doctor` | 配置与连通性诊断 |
| `backup` / `restore` | scope 快照备份 / 恢复（`--rebuild-vector` 重建向量） |
| `export` | 导出 KB 为 Markdown |
| `wiki-backfill` | 历史 Relation 写回 Wiki |
| `migrate-relation-cache` | 元数据布局迁移（v3 per-Group 分片） |
| `index-optimize` | 索引整理（失败重试 / 存量整理） |
| `mcp` | MCP 服务（stdio / `--http` / `--status` / `token`） |

> 完整参数：`ki <command> --help` 或 [`docs/cli.md`](./docs/cli.md)。
> MCP 共暴露 **28 个工具**，参数见 [`docs/mcp-tools.md`](./docs/mcp-tools.md)。MCP 不提供 scope / doc 级联删除与 `--force` 操作，需要时用 CLI。

## <a id="web"></a>🖥️ 内置 Web 前端

`ki mcp --http --web` 一并提供浏览器界面（`http://127.0.0.1:7423/`），用于导入后验证写入效果、排查检索异常：

| 页面 | 用途 |
|---|---|
| 总览 | scope / KB / 向量 / 数据源 / 当前 scope 状态 |
| 知识库浏览 | Group 树 + 文档列表 + 文件名/路径搜索 |
| 语义搜索 | hybrid / fulltext 检索，结果可跳原文 |
| AI 对话 | 多轮问答、流式输出、检索来源可点击回原文；独立页面 + 全站右侧面板 |
| 知识写入 | 一个页面两种录入方式：「上传导入」选择/拖拽目录导入（含重复预检与清理候选）、「手动写入」在线写 Relation 与正文 |
| 数据源 | 已登记的本地目录 / Git 数据源；可添加 Git 源、触发同步、清理待删候选 |
| 后台任务 | 导入/同步任务进度、结果明细与重试 |
| 资源 | 双栏：左目录（接入 MCP / Agent Skill / 对话模型 / 向量模型 + 导入 / 数据源 / 备份 / Scope 与 Wiki 同步 / 导出 / 向量重建 / Group），右侧说明与可复制示例 |

> AI 对话需在配置 `llm` 段填写 `baseURL` / `model` / `apiKey`；未配置时面板显示「未配置模型」，其余功能不受影响。

## <a id="docs"></a>📚 文档地图

完整索引见 [`docs/README.md`](./docs/README.md)，按「我想做什么」查找。

| 分组 | 包含 |
|------|------|
| 入门 | [首次构建](./docs/build-kb.md)、[配置](./docs/configuration.md)、[导入](./docs/import.md)、[验证](./docs/verify-index.md) |
| 操作 | [查询](./docs/query-kb.md)、[Group 管理](./docs/group.md)、[备份恢复](./docs/backup-restore.md)、[典型工作流](./docs/workflows.md) |
| 参考 | [CLI](./docs/cli.md)、[MCP HTTP](./docs/mcp-http.md)、[MCP 工具](./docs/mcp-tools.md)、[错误处理](./docs/error-handling.md) |
| 机制 | [架构（含向量层与标签）](./docs/architecture.md) |
| Agent | [Skill / Rule 集成](./docs/agent-integration.md)、[命令速查](./docs/ki-command-guide.md)、[行为规则](./docs/codekb-agent-guide.md) |

## <a id="constraints"></a>🔒 设计约束

- **Scope 隔离**：仅允许字母、数字、连字符、下划线；禁止路径遍历；不同 scope 物理隔离
- **WAL 写入**：JSON 写入采用临时文件 → 原子 rename
- **幂等安全**：重复操作无副作用（重复导入覆盖更新）
- **快速失败**：输入校验失败立即退出，不静默降级
- **异常恢复**：运行时数据损坏自动从 `_template/` 恢复
- **MCP 安全边界**：不暴露 scope / doc 级联删除与 `--force`

## <a id="contributing"></a>🤝 参与开发

```bash
npm install
npm run build:zvec-engine        # 构建向量引擎层（tsc）
npm test                         # 单元测试
npm run test:zvec-engine         # 引擎测试（node --test）
npm run test:all                 # 全部单元测试
npx jiti src/search.ts --help    # 直接执行任意命令
```

### 本地提交检查（pre-commit）

仓库提供本地提交钩子配置，需要本机已安装 `pre-commit`（如 `pipx install pre-commit`）且已安装 Node.js。首次克隆仓库后在仓库根目录执行一次安装：

```bash
pre-commit install --hook-type pre-commit --hook-type commit-msg
```

启用后每次 `git commit` 会自动检查：

- **提交信息**：须符合 Conventional Commits（类型限 `feat` / `fix` / `docs` / `style` / `refactor` / `test` / `chore` / `revert` / `release` / `merge` / `perf` / `ci` / `build`）。超过 100 字符或正文单行超 200 字符仅警告不拦截（警告正文默认不回显，可用 `pre-commit run --hook-stage commit-msg --verbose` 查看）；合并提交（`Merge ...`）自动放行。
- **文件卫生与安全**：冲突标记、私钥文件、`sk-` 类 API Key / Bearer Token（含 `.env`、`.npmrc` 等文件）、损坏的 YAML/JSON/TOML（`tsconfig*.json` 允许注释）、超过 1MB 的新增文件、可执行文件须带 shebang；行尾空格与文件末尾换行会自动修正，修正后需重新 `git add` 再提交。
- **TypeScript 类型检查**：本次暂存区包含 `ki-client/` 或 `web/` 下的代码 / 配置文件变更（含删除文件）时，分别运行对应包的类型检查（两个目录都有变更则分别运行）。其中 `web/` 类型检查约需 10 秒左右，未改动对应目录时不运行。如果该子目录还没执行过 `npm install`，钩子会提示先安装依赖。

说明：

- `kb/`、`ki-wiki/`、`CodeWikiHub/`、`demo/`、`temp/`、`dist/`、锁文件等目录与文件不触发任何检查。
- 提交信息检查使用 `commit-msg` 阶段钩子，修改提交说明（`git commit --amend`）同样会检查。
- 紧急情况下可用 `git commit --no-verify` 跳过本次全部检查。
- 提交信息检查环境固定使用预编译 Node 22.22.2（首次安装或清理缓存后需要联网从 nodejs.org 下载约 50MB）；平时本机切换 Node 版本不影响提交信息检查。

## <a id="license"></a>📄 License

MIT
