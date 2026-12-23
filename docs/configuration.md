# 配置指南

kisearch 通过一个 YAML/JSON 配置文件集中管理数据目录、向量引擎、Embedding、scope 映射与导入/清洗等行为。本文档说明配置文件的查找顺序、全部配置项及其默认值，并给出完整示例。

---

## 配置文件位置

配置文件按以下优先级查找（找到即用，后项不生效）：

1. `--config <path>` 命令行参数（按扩展名判定 YAML/JSON 解析器）
2. 环境变量 `KI_CONFIG_PATH` 显式指定路径
3. `$HOME/.ki/config.yaml`
4. `$HOME/.ki/config.yml`
5. `$HOME/.ki/config.json`
6. 内置默认值（无配置文件时）

> 提示：`config.yaml` 支持 YAML 语法；`config.json` 支持 JSON 语法。两者配置项结构完全一致，可互相转换。

配置管理 CLI 提供 `init` 子命令：

- `ki config init` — 生成配置文件模板到 `.ki/config.yaml`（含 `--dir` 指定目录、`--force` 覆盖已有）
- 配置项的实际读取/写入通过**手动编辑配置文件**完成（见下文"配置修改"）；对话模型（`llm` 段）也可在「AI 设置 → AI 资源 → 模型配置」界面修改（界面值单独保存、不写本文件，见下文 `llm` 段）

---

## 顶层结构

> 以下为**字段概览**（冒号后是说明文字，不是值），不要直接复制为配置文件：这样写会让每个字段解析为 null，`ki doctor` 会报「值为空」。

```text
dataDir     # KB 源数据目录
backupDir   # 备份目录
vectorDir   # zvec 向量库 collection 目录
vector.maxOpenCollections # daemon 同时保留的 Collection handle 上限（LRU）
embedding   # Embedding 提供商配置
llm         # 对话模型配置（Web 侧边栏 AI 对话；整段可缺省 = 不启用）
chatDir     # 会话存储根目录（默认与 dataDir 平级，即其父目录下）
scopeMode   # scope 护栏模式（default | strict）
scopes      # scope → KB 目录映射
mcp         # MCP HTTP 传输默认值
```

---

## 配置项详解

### `dataDir`

KB 源数据目录，存放各 scope 的原始文档。

- **类型**：`string`
- **默认值**：`~/.ki/kb`（无显式配置时；不做存量路径继承——旧默认 `{项目根}/kb` / `~/.ki-data` 不再自动沿用，请迁移数据或在此显式配置）
- **说明**：相对路径会基于配置文件所在目录展开。运行时数据默认落用户目录，不随安装位置（源码仓库）漂移。
- **与 `scopes.<scope>.kbDir` 的回退关系**：某 scope 的实际数据目录 = `scopes.<scope>.kbDir`（配置了则拼 `kb/{scope}`）**或** `dataDir/{scope}`（未配置 kbDir 时）。即 `dataDir` 是 scope 级 `kbDir` 的**回退默认**；两者可同时配置，`kbDir` 优先。

### `backupDir`

备份目录，`ki backup` 等命令写入的位置。

- **类型**：`string`
- **默认值**：`~/.ki/backup`（无显式配置时；旧默认 `{项目根}/ki-backup` 不再自动沿用）

### `vectorDir`

zvec 向量库 collection 目录，存储向量数据与索引。

- **类型**：`string`
- **默认值**：`~/.ki/vector`
- **说明**：⚠️ 向量库 schema 是创建时白名单（无 alter/drop API）。**增加字段需删 vectorDir 重建，会丢失该 scope 全部向量数据并需重新导入**。

### `vector.maxOpenCollections`

- **类型**：正整数，默认 `8`
- **作用**：daemon 同时保留的 scope Collection handle/worker 上限。达到上限时，优先释放没有在途操作且最近最久未使用的 Collection；正在使用的句柄不会被强制关闭。
- **观测**：`GET /healthz` 的 `vectorResources` 提供当前打开数、峰值、打开/释放次数及耗时累计。
- **注意**：该上限不改变既有 idle-close 参数；idle-close 仍按原配置运行。

### `vector.optimize`

导入收尾的索引整理（`optimize`）开关与预算。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `enabled` | `boolean` | `true` | 导入收尾是否自动触发索引整理 |
| `concurrency` | 正整数 | `1` | 整理线程数（`0` = 引擎自动） |
| `timeoutMs` | 正整数 | `600000` | 等待整理落定的上限，超时按「中断」处理（任务会提示用 `ki index-optimize` 重试） |

### `embedding`

Embedding 提供商配置。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `provider` | `string` | `dashscope` | **自由文本，不做校验**（如 `dashscope` / `siliconflow` / `openai-compatible`）：仅作为**错误文案里的显示名**（`dashscope /embeddings timeout …`），不切换实现。实现恒为 OpenAI 兼容客户端，实际厂商由 `baseURL` 决定 |
| `baseURL` | `string` | `https://maas.qianwenaiapi.com/compatible-mode/v1` | **必须指向 OpenAI 兼容端点**（`/embeddings` 协议，如 `https://host/compatible-mode/v1`）；默认为本项目使用的 MaaS 兼容地址，无访问权限时替换为任意兼容端点。URL 是否真的兼容只能在真实请求时暴露（`ki doctor` 的连通性/密钥/维度三合一探测即此用途） |
| `model` | `string` | `qwen3.7-text-embedding-flash` | 模型名称 |
| `dimension` | `number` | `1024` | 向量维度，必须与建库时写入 collection 的维度一致；更改后需重建向量。**存量 4096 维库请显式保留 `4096` 或重建向量**，不要沿用新默认 |
| `apiKey` | `string` | 无 | 密钥：支持明文 `sk-xxx` 或环境变量引用 `${VAR_NAME}`；缺省则不解析（KI 层 fail-loud，不做隐式 env 回退） |
| `queryTimeoutMs` | `number` | `3000` | 查询 embedding 超时（ms），范围 `1-60000`；CLI/MCP/Web 可用 `timeout` 按请求覆盖 |
| `scheduler` | `object` | 见下表 | import/restore/rebuild 的有界 Embedding 调度与背压护栏 |

`embedding.scheduler` 子字段：

| 字段 | 默认值 | 说明 |
|------|--------|------|
| `batchSize` | `16` | 每次逻辑 provider 调用的文本数（单批约 18 万字符 ≈10s）；短文本场景可调大以降低请求数 |
| `maxConcurrency` | `25` | 单任务同时在途的逻辑 provider 调用数；出现 429/超时优先下调 |
| `maxGlobalConcurrency` | `25` | daemon 内所有任务共享的逻辑调用槽数（含 provider 重试/退避）；必须 ≥ `maxConcurrency` |
| `maxPrefetchBatches` | `25` | 单任务预取批次数；**建议省略**：省略且默认值小于 `maxConcurrency` 时自动抬到 `maxConcurrency`；显式设置时若小于 `maxConcurrency`，配置加载会 fail-loud（不会静默压低并发） |
| `maxBufferedVectorBytes` | `67108864` | 单任务待持久化向量估算上限，超限背压 |
| `globalBufferedVectorBytes` | `134217728` | daemon 级待持久化向量估算上限 |
| `requestTimeoutMs` | `60000` | 单次 provider 请求超时（ms），上限 `600000`；超时按既有策略重试，**单批最坏耗时 ≈ 本值 ×(重试次数+1)**（重试 3 次时即 4 倍） |
| `consecutiveFailureThreshold` | `3` | **熔断阈值**：连续这么多次 provider 调用失败后停止剩余批次（成功一次即清零，不被历史抖动累计触发），上限 `100`（配得更大等于不熔断，会 fail-loud）。只对「服务商暂时不可用」（超时 / 网络错 / 429 / 5xx）计容忍额度；认证、维度、配置、持久化类错误**首次即停**（重试无意义）。设为 `1` = 回到「一次失败即停」的旧行为 |

> **通常只需设置 `batchSize` 与 `maxConcurrency`**，其余字段省略即用默认值：
> `maxPrefetchBatches` 省略时会自动跟随 `maxConcurrency`（无需手动配对），
> `maxGlobalConcurrency` 是 daemon 级共享上限（仅当 `maxConcurrency` 超过它时才需要一并调大）。
> 硬约束：`maxConcurrency ≤ maxGlobalConcurrency`、`batchSize ≤ 1000`、`maxBufferedVectorBytes ≤ globalBufferedVectorBytes`；
> 违反时配置加载会 fail-loud，并在报错中给出实际值、默认值来源与修复动作。

```yaml
embedding:
  provider: dashscope
  baseURL: https://maas.qianwenaiapi.com/compatible-mode/v1
  model: qwen3.7-text-embedding-flash
  dimension: 1024
  apiKey: ${DASHSCOPE_API_KEY}
  queryTimeoutMs: 3000
  scheduler:
    batchSize: 16
    maxConcurrency: 25
    maxGlobalConcurrency: 25
    maxPrefetchBatches: 25
    maxBufferedVectorBytes: 67108864
    globalBufferedVectorBytes: 134217728
    requestTimeoutMs: 60000
    consecutiveFailureThreshold: 3
```

> **安全建议**：`apiKey` 优先使用环境变量引用 `${VAR_NAME}`，不要把密钥明文写入配置文件。DashScope 兼容端点的密钥获取地址：<https://platform.qianwenai.com/home/api-keys>。

### `llm`

Web 侧边栏「AI 对话」所使用的**对话模型**配置。**整段可缺省**：缺省时对话功能关闭（前端据 `GET /api/chat/config` 的 `enabled:false` 显示「未配置模型」，其余功能不受影响）。

- **类型**：对象（下表全部字段均可选，但 `baseURL` / `model` / `apiKey` 缺任一即判为**未就绪**）

> **界面修改**：可在「AI 设置 → AI 资源 → 模型配置」添加多个模型（模型ID / 模型地址 / API 密钥 + 下文可选字段），用「是否启用」开关选一条生效（保存时自动做静态校验 + 连通性探测）。界面值单独保存在 `prompt-config.json` 的 `shared.models`（`activeModelId` 指向启用中的条目，**不写 config.yaml**）；未启用界面模型时回落本文件的 `llm` 段（部署默认），条目未写的可选字段回落部署默认，再回落内置默认。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `baseURL` | `string` | — | **必填**（就绪前提），OpenAI 兼容地址，如 `https://host/compatible-mode/v1`。请求发往 `${baseURL}/chat/completions` |
| `model` | `string` | — | **必填**，用户自填，**无内置默认**（避免把第三方服务与计费绑定到项目上） |
| `apiKey` | `string` | — | **必填**（就绪前提），支持 `${ENV_VAR}` 引用，与 `embedding.apiKey` 同款解析 |
| `maxTokens` | 正整数 | 不传 | **默认不下发** `max_tokens`：该上游 reasoning token 与 `max_tokens` 关系不确定，设小值有截断答案风险 |
| `temperature` | `number` | 不传 | 透传给上游 |
| `requestTimeoutMs` | 正整数 | `300000` | 单次上游调用**整体**超时（不约束工具轮次） |
| `firstByteTimeoutMs` | 正整数 | `30000` | 只约束「建立连接并收到首个 chunk」 |
| `defaultSystemPrompt` | `string` | 空 | 新建会话未显式传 `systemPrompt` 时使用的默认系统提示词 |
| `supportsTools` | `boolean` | `true` | 上游是否支持 function calling。`false` → 走「daemon 代跑一次检索 + `degraded` 明示」的降级路径（**不是**禁用检索） |
| `kbDisclosureAck` | `boolean` | `false` | 隐私确认。`false` 时对话接口返回 `403 DISCLOSURE_REQUIRED`；由前端确认入口调用 `POST /api/chat/config/ack` 置为 `true` |
| `supportsImages` | `boolean` | `false` | 上游是否能读图（**手填开关**，不做自动探测）。`false` 时对话输入区的「+ 图片」入口不可用，上传图片返回 `400 IMAGE_UNSUPPORTED` |
| `maxImagesPerMessage` | 正整数 | `4` | 单条消息最多几张图。发送时校验，超限返回 `400 IMAGE_COUNT_EXCEEDED`（上传阶段不限制张数） |
| `maxImageBytes` | 正整数 | `4194304` | 单张图片的字节上限（默认 4MB）。超限返回 `400 IMAGE_TOO_LARGE`；只支持 PNG / JPEG / WebP，其它格式（含 SVG）返回 `400 IMAGE_INVALID` |
| `reasoningEfforts` | `string[]` | 不配置 | **思考级别可选档位清单**（对话配置面板下拉的来源 + 合法性白名单）。按 **OpenAI 通用协议**原样透传（请求体顶层 `reasoning_effort`），**不做任何厂商适配**、本地不校验具体取值；仅约束形状：元素 1–64 字符非空、≤20 个、不重复、不得为保留字 `__follow_default__`。**不配置 ⇒ 面板该项不可调、且不下发该参数** |
| `reasoningEffort` | `string` | 不配置 | 思考级别的**部署默认档**，必须 ∈ `reasoningEfforts`（否则配置加载阶段即报错，会阻断全部 `ki` 命令）。与对话配置层的用户覆盖值构成三级链：**覆盖值 → 本值 → 不下发** |
| `contextChars` | 正整数 | `1000000` | 上下文窗口刻度（字符数，默认 1000K）：只作占比分母与 80% / 90% 预警基准，不参与截断或拒绝。对话配置层可覆盖 |

> - **不含 `supportsTools` 也能用**：默认按「支持工具」走，上游真不支持时会由错误特征自动降级。
> - **不要把 `apiKey` 明文提交到仓库**：用 `${ENV_VAR}` 引用环境变量（与 `embedding.apiKey` 一致）。
> - 未就绪时 `GET /api/chat/config` 仍返回 **200 + `enabled:false`**（配置缺失属可预期产品状态，不是配置错误，也不会让 `ki doctor` 变红）。

### `chatDir`

AI 对话的**会话存储根目录**（每个 scope 一个子目录：`{chatDir}/{scope}/c-*.json`）。

- **类型**：`string`
- **默认值**：与 `dataDir` **平级**（即 `path.dirname(dataDir)/chat`）。默认 `dataDir` 为 `~/.ki/kb` → 默认 `chatDir` 为 `~/.ki/chat`；这只是**同源推导的结果**，不是写死的值。
- **说明**：⚠️ 该目录**独立于 `kb/`**，会话文件只写在这里，绝不会触碰知识库资产（`kb/{scope}/`）。
- **为什么要派生而非硬编码**：若写死 `~/.ki/chat`，用户配置 `dataDir` 后会话数据不跟随，会落到与该实例无关的目录里；派生后也便于测试用临时配置隔离。

### `scopeMode`

scope 护栏模式。

- **类型**：`'default' | 'strict'`
- **默认值**：`default`
- **说明**：
  - `default`：允许使用未在 `scopes` 显式注册的 scope（按需传入 scope 名即可）
  - `strict`：`scopes` 的 key 兼作 scope 白名单，必须显式传入已注册的 scope，否则报错（fail-loud）

### `scopeReadonly`

只读 scope 名单（**顶层节点**，`string[]`，默认 `[]`）。

```yaml
scopeReadonly:
  - my-project
  - wiki-mirror
```

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `scopeReadonly` | `string[]` | `[]` | 列出的 scope **禁止逐条写入**；批量更新与运维通道仍放行，读侧完全不受影响。**配置了数据源（存在 `datasource.json`）的 scope 同样自动为只读**（原因 `datasource`），数据源存在期间禁止 `ki scope readonly --off`；存在可用 `wikiSync` 时否决只读（自动解除）。移除数据源后 scope 固定写入本名单保持只读。 |

**边界（务必分清）**：

| 通道 | 只读下 |
|------|--------|
| `ki import`、`ki datasource sync`（含 Web 数据源页同步） | 放行 —— 内容仍可批量更新 |
| `ki scope clear / delete`（需 `--force-readonly`）、`ki restore`、`ki rebuild-vector` | 放行 |
| Web 的知识写入页（上传导入 / 手动写入两种方式）、阅读页编辑与加链接、MCP 8 个写工具、CLI 单条写入 | 拒绝（`SCOPE_READONLY`） |
| 检索 / 浏览 / 导出 / 备份 | 不受影响 |

> ⚠️ **不要写成 `scopes.<scope>.readonly`**：那会让该 scope 的 `registered` 变 `true`，而 `scopeMode: strict` 下 `scopes` 的 key 兼作检索白名单 —— 锁一个库等于给它开检索权限。只读状态与「是否注册」互不影响。
>
> 设置方式：`ki scope readonly <name> [--off]`（见 [CLI 文档](./cli.md#scope)）。手工编辑也可，元素类型错误会按 schema 校验 fail-loud（`CONFIG_FIELD_INVALID`）。

### `scopes`

scope → KB 目录映射。每个 scope 可独立配置数据来源与导入/清洗行为。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `kbDir` | `string` | 无 | KB **基础目录**。程序自动拼接 `kb/{scope}` 子目录（如 `kbDir=/data/kb`、scope=monitor → 实际数据目录 `/data/kb/kb/monitor`），**不要**在 `kbDir` 里带上 scope 名。未配置时回退到 `dataDir/{scope}` |
| `wikiSync` | `object` | — | wiki 写回目录的源目录定位（`sourceDir`）与开关（`enabled`）；与删除无关（删除不进回收站）|
| `clean` | `object` | — | 数据清洗配置 |
| `import` | `object` | — | 导入配置 |

> 注：顶层 `scopes.<scope>.sourceDir` 已废弃删除——导入源记录由 group-index 的 source 块承载；Wiki 源目录请配置在 `wikiSync.sourceDir`。旧配置文件中残留的该字段仍会被忽略（不阻断加载），但会在 `ki doctor` 报告中以 ⚠️ 提示迁移。

```yaml
scopes:
  monitor:
    kbDir: /data/kb
    wikiSync:
      enabled: true
      sourceDir: /repo/bk-monitor-wiki/wiki
```

#### `scopes.<scope>.wikiSync`

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `enabled` | `boolean` | `true` | 是否启用 Wiki 写回（显式 `false` 时禁用一切写回，删除文档时也不会清理 wiki 文件）|
| `autoBackfill` | `boolean` | `true` | 写回时检测 wiki 目标目录不存在/为空则自动全量补齐历史关系（`ki wiki-backfill` 手动补齐不受此开关影响）|
| `sourceDir` | `string` | 无 | Wiki 写回与删除清理的**唯一目标目录**；不配置时在线编辑只更新 KB、不写任何文件。**必须是绝对路径**（`~`/`$HOME` 前缀可用，会展开为绝对路径）。相对路径（`./wiki`、`wiki`）在加载配置时即报 `CONFIG_FIELD_INVALID` |

> `sourceDir` 为什么强制绝对路径：相对路径的唯一解析基准是**配置文件所在目录**，
> 而 `./wiki` 在用户心里指的是**当前 shell / 当前仓库**。
> 配置落在 `~/.ki/config.yaml` 时 `./wiki` 会展开成 `~/.ki/wiki`，写回位置静默跑偏，
> 因此改为加载即报错，不做猜测。`${HOME}/wiki` 写法**不支持**（不会被展开，会拼成字面量目录），
> 请写 `~/wiki` 或 `$HOME/wiki`。
>
> 校验与 `enabled` 无关：即使 `wikiSync.enabled: false`，残留的相对 `sourceDir` 仍会被拒绝
> （单字段校验看不到兄弟字段；关掉写回就该把这段配置清理掉，而不是留一个坏值）。
> 空值 / 纯空白按「未配置」处理（`ki doctor` 会以 ⚠️ 提示）。

> 开启时除 `sync-relation` 写回外，`ki group create` 会在 `sourceDir` 下创建同名目录，
> 导入（CLI `ki import`、Web 上传、对外上传接口）会把导入成功的文档写入
> `<sourceDir>/<group>/<relation>.md`（已存在跳过）；`ki datasource sync` 不写回。

#### `scopes.<scope>.clean`

数据清洗配置。清洗只作用于**向量化输入**（local KB 始终保存文件原文），
且 `ki import` 与 `restore --rebuild-vector` **共用同一套规则与 hooks** —— 两条链路的
向量文本因此保持一致（rebuild 会按 `group-index.source` 记录的切分参数重新切 chunk）。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `enabled` | `boolean` | `true` | 总开关，`false` 等效 `--no-clean`（连 hooks 一起关闭） |
| `rules` | `object` | 全部开启 | 内置清洗规则逐项开关 |
| `hooks` | `string[]` | 无 | 外部清洗钩子命令（stdin→stdout 管道，按序执行）。Linux/macOS 经 `sh -c` 执行，Windows 经 `cmd /d /s /c` 执行 —— 钩子要按所在系统的 shell 语法编写 |

`rules` 支持的子项及作用（默认均开启）：

| 规则 | 作用 |
|------|------|
| `bom` | 剥离 UTF-8 BOM（`\uFEFF`） |
| `frontmatter` | 剥离 YAML frontmatter 整块（`---` 开头，含闭合边界校验） |
| `htmlComment` | 剥离 HTML 注释（`<!-- ... -->`） |
| `mermaid` | 剥离 mermaid 代码块（``` ```mermaid ```） |
| `codePath` | 剥离文件路径文本（模式识别，仅代码块外的路径） |
| `codeBlock` | 剥离代码块（``` ``` 包裹的整块） |
| `keepShortSamples` | 保留 ≤15 行的短代码示例（默认 true，须与 `codeBlock` 搭配理解：开启时短代码示例不剥离） |
| `emptyChunk` | 过滤空 chunk（在切分后执行，不在 clean 函数内） |

> 执行顺序：代码块先剥离（`keepShortSamples` 保留 ≤15 行原样）→ 路径剥离仅作用于代码块外文本。

#### `scopes.<scope>.import`

导入配置。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `extensions` | `string[]` | `[.md]` | 格式白名单，导入时过滤不支持的扩展名 |
| `maxFileSize` | `number` | `1048576`（1MB） | 单文件大小上限（字节），超限跳过 |
| `assets` | `boolean` | `true` | 导入时收集 md 引用的本地图片附件到 group 级 `assets/` 目录（`--no-assets` 可关闭） |
| `maxAssetSize` | `number` | `5242880`（5MB） | 单附件大小上限（字节），超限跳过该附件并告警，不阻断导入 |

### `mcp`

MCP HTTP 传输默认值（子字段挂在 `mcp.http` 下）。

| 字段 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `mcp.http.host` | `string` | `127.0.0.1` | 监听/对外地址。`127.0.0.1` 或具体 IP：既绑定也当对外地址；**域名**：绑定 `0.0.0.0` 并把域名当作唯一对外身份（只接受以该域名访问，文档链接也用该域名）；`0.0.0.0` / `localhost` / `::`：只监听、不声明对外身份（不生成文档链接） |
| `mcp.http.port` | `number` | 内置默认端口 | 监听端口（1-65535） |
| `mcp.http.allowedHosts` | `string[]` | 无 | DNS rebinding 保护允许的 Host 头 |
| `mcp.http.localAdmin` | `boolean` | `true` | 本机回环免登录。`false` = 本机访问也需登录（等价 `--no-local-admin`） |
| `mcp.http.uploadApi` | `boolean` | `true` | 是否开放第三方程序上传接口（`/open/v1/import/*`）。`false` 时该前缀返回 404，Web 页面与 MCP 工具不受影响 |
| `mcp.http.uploadMaxBytes` | `number` | `536870912`（512MB） | 第三方上传**单次请求体**总字节上限（1 ~ 4294967296）。与单文件上限 `import.maxFileSize` 是两回事 |
| `mcp.http.downloadApi` | `boolean` | `true` | 是否开放第三方程序**取件**接口（`/open/v1/asset` 附件字节、`/open/v1/doc` 文档正文）。`false` 时这两个端点返回 404，`ping` 与 Web 页面看图的 `/api/*` 都不受影响。没有对应的 CLI 参数，改完需 `ki mcp restart` 生效 |
| `mcp.http.hostReject` | `forbid` \| `drop` | `forbid` | `mcp.http.host` 为域名时，Host 不匹配的拒绝形态：`forbid` = 403 + 通用 `Forbidden`（不回显正确域名与处置办法，细节只进服务端 stderr）；`drop` = 直接断连，对外无响应。只在域名下生效，`0.0.0.0`/IP 不启用 Host 校验 |
| `mcp.http.publicUrl` | `string` | 无 | 浏览器访问本服务的对外地址，如 `https://ki.example.com/ki`（可含子路径），优先级**高于** `mcp.http.host` 推导出的地址。配了之后，MCP 写文档的工具会在返回里给出「打开这篇文档」的完整链接，并按这里写的地址生成；不配则按启动 `--host` 生成（域名 / 具体 IP / `127.0.0.1` 才有链接；`0.0.0.0`、`localhost` 定不出唯一地址，**不返回链接**）。经反向代理、HTTPS 终止、容器端口映射、或部署在子路径下时填它；填错（非 http/https）只会告警并退回按启动 host 推导，不影响服务启动 |

**优先级**：`mcp.http` 是**传输默认值**，实际生效顺序为 `--host/--port` CLI 参数 > `mcp.http.host/port` 配置 > 内置默认（`127.0.0.1` / `7423`）。即命令行参数优先于配置文件。上传开关同理：`--upload-api` / `--no-upload-api` > `mcp.http.uploadApi` > 上次运行时的状态 > 默认开启。取件开关 `mcp.http.downloadApi` 只走配置（没有 CLI 参数），重启后生效。

> `mcp.http.uploadMaxBytes` 写越界值（0、小数、超过 4GiB）会**启动即报错**并指出该字段，不会悄悄退回默认值。
>
> **升级提示**：`mcp.http.localAdmin` 曾经只写进配置却不生效（等价于永远按 `true` 运行），本次修复后**开始真正生效**。如果你的配置里写着 `localAdmin: false` 却一直享受本机免登录，升级重启后本机访问将要求登录——请先确认本机有可用账号或 Token。

> **安全说明**：MCP 接入 token 只走 CLI 参数或环境变量，**绝不写入配置文件**。

---

## 完整示例

以下是一份完整的 `config.yaml` 示例：

```yaml
dataDir: /data/kb
backupDir: /data/ki-backup
vectorDir: /root/.ki/vector

embedding:
  provider: dashscope
  baseURL: https://maas.qianwenaiapi.com/compatible-mode/v1
  model: qwen3.7-text-embedding-flash
  dimension: 1024
  apiKey: ${DASHSCOPE_API_KEY}
  queryTimeoutMs: 3000

# 侧边栏 AI 对话（整段可缺省；缺省 = 对话功能关闭，其余功能不受影响）
llm:
  baseURL: https://api.siliconflow.cn/v1
  model: Qwen/Qwen3-235B-A22B-Instruct-2507
  apiKey: ${SILICONFLOW_API_KEY}
  # 可选：requestTimeoutMs / firstByteTimeoutMs / maxTokens / temperature
  # supportsTools: true       # 上游不支持 function calling 时置 false → 走「预检索 + 明示」降级
  # kbDisclosureAck: true     # 隐私确认；也可由前端确认入口（POST /api/chat/config/ack）写入
  # reasoningEfforts: [low, high, max]  # 思考级别可选档位（面板下拉的来源；按 OpenAI 通用协议透传，不做厂商适配）
  # reasoningEffort: high               # 部署默认档，必须在上面的清单里；两者都不配 = 不下发该参数
chatDir: /data/ki-chat        # 会话存储根目录（默认 = dataDir 的父目录下 chat/；与 kb/ 完全分离）

scopeMode: default

scopes:
  monitor:
    # kbDir 为基础目录，程序自动拼接 kb/{scope}，实际数据目录 = /data/kb/kb/monitor
    kbDir: /data/kb
    wikiSync:
      enabled: true
      sourceDir: /repo/bk-monitor-wiki/wiki
    clean:
      enabled: true
      rules:
        bom: true
        frontmatter: true
        htmlComment: true
        mermaid: true
        codePath: true
        codeBlock: true
        emptyChunk: true
        keepShortSamples: true
      hooks: []
    import:
      extensions: [.md]
      maxFileSize: 1048576
      assets: true
      maxAssetSize: 5242880
  docs:
    kbDir: /data/kb

mcp:
  http:
    host: 127.0.0.1
    port: 7423
    allowedHosts: [localhost]
    # 经反代 / 容器 / 子路径部署时填对外地址，写文档的工具会按它给出可点开的链接
    publicUrl: https://ki.example.com/ki
    # host 写域名时，Host 不匹配的拒绝形态：forbid（默认，403 空拒绝）/ drop（直接断连）
    hostReject: forbid
```

---

## 字段校验

配置文件在**语法解析成功后**还会做一次字段级校验（字段名 + 类型 + 取值），避免过去「拼错的字段静默落默认值、类型错变成 NaN」带来的隐性错配。规则：

| 情况 | 行为 |
|------|------|
| 字段名不在白名单（如 `datadir`） | ❌ 报错，附相近字段建议（“您是否想输入 `dataDir`？”）+ 该层可用字段列表 |
| 类型不符（如 `dimension: "4096"`） | ❌ 报错，指出期望类型与实际值 |
| 只写键名未赋值（如 `dataDir:` 后空着） | ❌ 报错，提示“实际为 null（只写了键名未赋值？）” |
| 取值非法（如 `scopeMode: strick`、`port: 99999`、`baseURL` 非 http(s) URL） | ❌ 报错，列出合法取值范围 |
| `wikiSync.sourceDir` 写相对路径（`./wiki`） | ❌ 报错，提示改绝对路径（`~`/`$HOME` 前缀可用）。其它路径字段（`dataDir` / `kbDir`）仍允许相对，按配置文件目录展开 |
| 废弃字段（`scopes.<scope>.sourceDir`） | ⚠️ 仅告警，仍按“被忽略”加载 |
| YAML 裸写 `default:`（解析为 null） | ⚠️ 仅告警，该 scope 被丢弃 |
| 字符串字段写空值（`dataDir: ""`） | ⚠️ 仅告警，实际按“未配置”落默认值 |
| YAML 合并键 `<<: *anchor` | ❌ 报错（`yaml` 库不展开合并，该写法本就不生效） |
| 根层 `x-` 前缀键（锚点模板载体） | ✅ 放行，见下方“YAML 锚点”说明 |

一次性列出全部错误（最多 10 条，超出提示“另有 N 处”），错误前缀为 `CONFIG_FIELD_INVALID`：

```text
❌ 配置加载失败：CONFIG_FIELD_INVALID: 配置文件字段校验失败：/root/.ki/config.yaml（共 2 处）
  - datadir：非预期字段，您是否想输入 "dataDir"？（可用：dataDir | backupDir | ...）
  - embedding.dimension：应为数字，实际为 string（4096）
提示：字段含义与合法取值见 docs/configuration.md
```

> - 校验失败时**所有 ki 命令（含 `ki mcp` 启动）都会直接报错退出**，不会带着错配继续跑。修好配置后重试。
> - `ki doctor` 会展示加载成功后的残余 ⚠️ 告警（`配置字段` 检查项）。
> - scope 名本身是用户自定义的自由键（如 `monitot` 这种拼错的业务名）**不会**被当作未知字段报错，只有配置字段名参与校验。
> - 空配置文件（仅注释）合法，全部走内置默认值。
> - **`llm` 段整体可缺省，段内也不做「必填」校验**：`baseURL` / `model` / `apiKey` 缺失属**可预期的产品状态**（由 `GET /api/chat/config` 的 `enabled:false` 表达），不是配置错误。若在此 fail-loud，未使用对话功能的用户升级后 `ki doctor` 会变红。
> - **YAML 锚点**：整值引用可用，根层模板键建议以 `x-` 开头（这类键不参与字段名校验）：
>   ```yaml
>   x-common: &tpl
>     kbDir: /data/tmpl
>   scopes:
>     p: *tpl        # ✅ 可用：解析器会展开别名
>   ```
>   但**合并键 `<<:` 不可用**（`yaml` 库保留字面量 `<<`、不做合并），下面的写法会直接被校验拦下：
>   ```yaml
>   scopes:
>     p:
>       <<: *tpl     # ❌ 报错：看起来在合并，实际什么也不会发生
>   ```

---

## 配置修改

配置项通过**编辑配置文件**完成。首次使用可先生成模板再修改：

```bash
# 生成配置文件模板到 ~/.ki/config.yaml（--dir 指定目录，--force 覆盖已有）
ki config init
# 手动编辑配置文件
vi ~/.ki/config.yaml
```

修改后重新运行 `ki` 命令即生效（配置在命令启动时加载）。若已在运行 `ki mcp --http`，需重启服务以加载新配置。

**界面修改（推荐用于对话模型）**：在「AI 设置 → AI 资源 → 模型配置」维护模型列表（模型ID、模型地址、API 密钥与可选字段：上下文刻度、单次超时、最大输出、温度、工具调用、图片输入及张数上限、单图大小）；列表里用「是否启用」开关选一条生效（同一时刻至多一条），未启用任何模型时回落本文件的 `llm` 段部署默认，「部署默认」行可随时切回。点右上角「添加模型」新增一条，已有条目点行内「编辑」（点模型ID 同样进入）打开抽屉，填好后点「检查并保存」：自动做配置检查（静态校验 + 一次最小连通性探测），校验不通过不保存，探测失败同样不保存（不提供绕过入口，改对后再存）。模型列表存在 `prompt-config.json` 的 `shared.models`，**不写本文件**；删除条目不会影响本文件的 `llm` 段。编辑某条模型时密钥留空 = 保持该条已有密钥不变；要换密钥直接填新值；要清除某条已存的密钥，勾选该条目下的「清除该条密钥」（清除后该条改用本文件的部署密钥）。连通性探测有频次保护，短时间内点太多次会提示稍后再试。

**例外（对话相关配置可热生效）**：`llm` 段与 `chatDir` 在**每次 `/api/chat/*` 请求**时按请求级配置快照读取，因此修改后**无需重启** `ki mcp --http` 即生效。其中：

- `supportsTools` 改动 → 下次提问即切换「工具路径 / 预检索降级路径」。
- `kbDisclosureAck` 由前端确认入口（`POST /api/chat/config/ack`）写入，写入采用**原子写**并立即清配置缓存 → 无需重启、无需手动编辑。

---

## 视图存储（views.json）

**知识视图不是配置字段**，它存在独立文件里：

```
~/.ki/views.json          # 与 config.yaml 同目录；用 --config 时跟随该目录
```

```json
{
  "version": 2,
  "views": {
    "team": {
      "id": "v_09ccd52b",
      "members": ["kisearch", "kisearch-memory", "team-docs"],
      "createdBy": "mCWCPcwK",
      "createdAt": "2026-11-04T10:00:00.000Z",
      "updatedBy": "mCWCPcwK",
      "updatedAt": "2026-11-04T11:20:00.000Z",
      "revision": 2
    }
  },
  "updatedAt": "2026-11-04T11:20:00.000Z"
}
```

常见字段：

| 字段 | 说明 |
|---|---|
| `id` | 视图的固定标识。**改名不影响已发出的 Token 授权**（授权记的是它，不是名字） |
| `members` | 成员知识库列表。顺序只影响展示，不影响检索排序 |
| `createdBy` / `createdAt` / `updatedBy` / `updatedAt` | 创建人、创建时间、最后修改人与时间 |
| `revision` | 每修改一次 +1，用于提示「这个视图刚被别人改过」 |

> 旧版（`version: 1`）的文件会被自动升级并补齐上述字段，无需手工处理；重复升级不会改变 `id`。

**放在独立文件、而不是配置里**：回滚到不支持视图的旧版本时，那份版本完全看不见这个文件，
其余命令照常可用。

**维护方式**：用 `ki view *` 命令管理，不要手工编辑（编辑出错会报 `VIEWS_CORRUPT`，
此时写入会被拒绝以免覆盖原内容）。删除该文件等价于"没有任何视图"，不影响任何知识库数据。

---

## 相关文档

- [`docs/cli.md`](./cli.md) — CLI 命令完整参考
- [`docs/architecture.md`](./architecture.md) — 数据布局、向量层与标签
- [`docs/import.md`](./import.md) — 导入流程详解
