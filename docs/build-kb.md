# 知识库构建

> 首次把外部知识库完整导入 kisearch 的流程：2 步完成。

## 适用场景

- 为新项目首次导入外部知识库（如 Wiki、文档站）
- 用户要求"构建知识索引"、"导入外部文档"、"初始化知识库"
- 外部知识库目录结构变化较大，需要重新全量导入

## 前置条件

### 1. 配置初始化

首次使用前，需生成配置文件：

```bash
ki config init
```

配置文件默认生成在 `~/.ki/config.yaml`（YAML 格式，含注释），包含 `dataDir`（数据存储目录）、`vectorDir`（向量库目录）、`embedding`（向量提供方）和 `scopes`（scope 配置），同时自动创建 `dataDir` / `backupDir` / `vectorDir` 目录。

> 配置格式以 YAML 为主，保留对旧版 `config.json` 的读取兼容；生成后可执行 `ki doctor` 校验配置与向量环境是否就绪。

如需隔离测试数据，可修改 `dataDir` 指向独立目录：

```bash
# 生成配置到指定目录
ki config init --dir /path/to/test

# 或手动编辑 ~/.ki/config.yaml 中的 dataDir 字段
# dataDir: /path/to/data
```

### 2. 配置嵌入 API

确保 `~/.ki/config.yaml` 中已配置嵌入服务：

```yaml
embedding:
  provider: dashscope
  baseURL: https://maas.qianwenaiapi.com/compatible-mode/v1
  apiKey: ${DASHSCOPE_API_KEY}   # 密钥获取：https://platform.qianwenai.com/home/api-keys
  model: qwen3.7-text-embedding-flash
  dimension: 1024              # 必须与建库时一致
  queryTimeoutMs: 3000         # 查询 embedding 超时（ms）
```

> 如需更换服务商：改 `baseURL` / `model` / `dimension` 即可（`provider` 仅作错误文案显示名）。
> `dimension` 必须与已有向量库一致，否则启动或检索会报维度不匹配；存量 4096 维库请显式保留 `4096`，或重建向量。

### 3. 注册 scope（可选）

`scopeMode: default`（默认）下无需注册，首次使用某个 scope 时自动创建。
只有 `scopeMode: strict` 才需要把 scope 写进 `scopes` 白名单（key 即 scope 名）：

```yaml
scopeMode: strict
scopes:
  your-scope:
    kbDir: /data/kb          # 可选，覆盖 dataDir
```

> `scopes.<scope>` 只接受 `kbDir` / `wikiSync` / `clean` / `import` 四个字段；早期文档里的
> `description` / `acl` 已不再支持，写入会被 `ki doctor` 判为未知字段。字段说明见
> [configuration.md](./configuration.md#scopes)。

### 4. 确定 KB 存储位置

不同 scope 的 KB 数据可以独立配置存储目录。在确定 scope 后，需要询问用户选择存储位置（例如："KB 数据存储位置使用默认路径还是自定义路径？"）；若用户选择自定
义，引导其编辑 `~/.ki/config.yaml` 添加 `kbDir` 字段。

- **默认位置**：使用 `~/.ki/config.yaml` 中 `dataDir` 配置的全局默认目录
- **自定义位置**：为该 scope 单独指定存储路径

自定义方式如下，在 `~/.ki/config.yaml` 的 scope 配置中添加 `kbDir` 字段：

```yaml
dataDir: $HOME/.ki/kb
backupDir: $HOME/.ki/backup
scopes:
  your-scope:
    kbDir: /path/to/custom/data
    wikiSync:
      enabled: true
      sourceDir: /path/to/wiki-output
```

| 字段 | 说明 |
|------|------|
| `dataDir` | 全局默认存储目录，未配置 `kbDir` 的 scope 数据放在 `dataDir/{scope}/` 下 |
| `backupDir` | 备份快照目录 |
| `kbDir` | scope 级自定义 KB 存储路径，覆盖全局 `dataDir` |
| `wikiSync.enabled` | 是否在 `sync-relation` 写入后同步到外部 Wiki 目录 |
| `wikiSync.sourceDir` | Wiki 写回目标目录（**必须绝对路径**，`~`/`$HOME` 前缀可用；source 块导入后优先使用 source 目录） |

> **注意**：如果 scope 已有数据，修改 `kbDir` 后需要手动迁移或重新导入。

## 执行流程

### 原文直导（--source，无 AI 依赖）

> 首次导入统一走 `--source` 原文直导（无 AI 依赖，大文档自动切分）。

```
外部知识库目录（Markdown）
     │
     ▼
[Step 1] ki import --source <dir> --group <group>
     │  （内部：递归扫描 .md → 逐文件切分 → 向量化 → 写入向量层 + local KB）
     ▼
知识索引构建完成
```

---

### Step 1: 执行统一直导

**命令**：
```bash
ki import \
  --scope <scope> \
  --source <外部知识库目录> \
  --group <目标 Group>
```

**参数**：

| 参数 | 说明 | 必填 |
|------|------|------|
| `--scope` | 项目隔离标识（字母、数字、连字符、下划线） | 否 |
| `--source` | 外部 Markdown 目录（递归扫描含子目录） | 是 |
| `--group` | 目标 Group 落点（不存在时自动新建，含父路径，支持多级）。缺省时：目录导入按顶层子目录名各建根节点，单文档导入用 scope name | 否 |
| `--chunk-size` | 切分目标长度（字符，默认 1000，取值 100–4000） | 否 |
| `--chunk-overlap` | 切分重叠字符数（默认 150，取值 0–500，且须小于段长） | 否 |
| `--tags <t1,t2>` | 文档级自定义标签（逗号分隔）：为导入文件附加标签，每个 tag 各写一条内容向量，可被 `ki search -t <tag>` 召回；`--no-vector` 时仅持久化到 `relation.tags`（后续重建可恢复）。注意：不带 `--tags` 重导会清除已有标签（导入为覆盖语义） | 否 |

**自动行为**：

1. **递归扫描**：遍历 `--source` 下所有 `.md` 文件（跳过隐藏目录 / node_modules），并收集 md 引用的本地图片附件（markdown 与 `<img>` 两种写法）到 group 级 `assets/` 目录（`--no-assets` 可关闭）
2. **自动切分**：超过 `chunk-size` 的文件按"固定长度 + 段落边界优先"切分为多 chunk，relation 名 = `文件名-N`（如 `deploy-01`），sourcePath = `文件#N`
3. **批量向量化**：调用 zvec 引擎批量向量化（content = chunk 原文）
4. **Group 树创建**：自动创建 Group 目录结构（groupPath 从目录结构推导）
5. **Relations 元数据写入**：写入 `.relations/<groupPath>/cache.json`（迁移前为单文件 `relations-cache.json`），文件级 relation 包含 `memoryIds`（多值）和 `sourcePath`
6. **group-index.source 记录**：记录导入元信息（含切分参数持久化）
7. **sourceDir 写入**：scope 未配置 sourceDir 时写入绝对路径（供增量免传 `--source`）

**输出示例**：
```json
{
  "ok": true,
  "action": "import",
  "scope": "my-project",
  "mode": "full",
  "stats": {
    "total": 25,
    "vectorized": 25,
    "errors": 0
  },
  "errors": [],
  "groups": ["MyProject", "MyProject/API", "MyProject/前端"],
  "source": {
    "dir": "/path/to/wiki"
  }
}
```

> **备份说明**：导入不会自动备份。如需快照，请在导入前（或任一时间点）手动执行 `ki backup <scope>`；备份文件保存在 `~/.ki/backup/<scope>/snapshots/` 目录下，格式为 `.tar.gz`，可用于后续还原（`ki restore`）。

---

## 验证步骤

导入完成后，执行以下验证：

1. **Group 树结构**：
   ```bash
   ki group list --scope <scope> --mode full
   ```
   预期：显示完整的 Group 目录结构

2. **Relations 列表**：
   ```bash
   ki group list --scope <scope> --groups <group>
   ```
   预期：显示 Group 下的 Relation 列表、评分与分区

3. **本地 KB 内容**：
   ```bash
   ki get-module-info \
     --scope <scope> \
     --group <group> \
     --relation <relation>
   ```
   预期：输出 Markdown 格式的模块信息

4. **语义检索**：
   ```json
   // MCP ki_search
   {
     "scope": "<scope>",
     "query": "测试关键词",
     "limit": 3
   }
   ```
   预期：返回相关记忆条目

---

## 错误处理

| 错误 | 原因 | 修复 |
|------|------|------|
| `unknown scope: "<scope>"（scopeMode=strict）` | `scopeMode: strict` 下 scope 未注册 | 在 `~/.ki/config.yaml` 注册 scope，或改用 `scopeMode: default` |
| `sourceDir 不存在或不是目录` | `--source` 路径错误 | 确认目录存在且路径正确 |
| `目录下未发现 .md 文件` | 目录无 Markdown 文件 | 确认目录含 `.md` 文件 |
| `--group 不能为空` | `--group` 传了空值 | 检查 `--group` 参数（缺省不传落到 `default`） |
| `向量化失败` | Embedding API 配置错误或网络问题 | 检查 `~/.ki/config.yaml` 中的 embedding 配置，确认 API 密钥有效 |
| `文件过大已跳过` | 超过单文件大小上限（默认 1MB，config `import.maxFileSize`） | 手动切分后导入或调整上限 |

---

## 注意事项

### 直导特性

1. **原文直导**：向量 content = chunk 原文（无 AI 摘要），语义检索直接索引原文
2. **自动切分**：超过 `chunk-size`（默认 1000 字符）的文件按"固定长度 + 段落边界优先"切分，relation 名 = `文件名-N`（`deploy-01`），sourcePath = `文件#N`
3. **大文件上限**：单文件默认上限 1MB（config `import.maxFileSize` 可配），超限跳过并告警（可手动切分后导入）
4. **附件上限**：单附件默认上限 5MB（config `import.maxAssetSize`），超限跳过该附件并告警、不阻断导入
5. **groupPath 推导**：从文件目录结构推导（`dir/sub/file.md` → `group/dir/sub`）

### 性能优化

- 对于大型知识库（>100 个文件），复用现有批量向量化 + 断点续跑（文件级跳过粒度）
- 切分参数影响向量数量：chunk 越小向量越多；建议 500–2000 字符（默认 1000）平衡检索粒度与规模

### 质量保证

- 切分粒度决定检索精度：过大 → 语义稀释；过小 → 向量爆炸（建议不调小默认值）。取值范围 100–4000，超出由命令直接拒绝
- 分组路径反映知识库的逻辑结构（目录层级）
- 增量更新 = 幂等追加（重复执行同命令即同步变更），不再依赖 git diff；切分参数由 source 块持久化保证一致

---

## Wiki 同步写回

当配置了 `wikiSync` 时，通过 `sync-relation` 写入的知识条目会自动同步到外部 Wiki 目录。

### 配置方式

> `wikiSync` 与 `kbDir` 均在同一个 `~/.ki/config.yaml` 的 scope 配置中设置，完整配置文件结构参见[前置条件第 4 步](#4-确定-kb-存储位置)。

在 scope 配置中添加 `wikiSync`：

```yaml
dataDir: /path/to/data
scopes:
  my-project:
    wikiSync:
      enabled: true
      sourceDir: /path/to/wiki-output
```

### 同步行为

- **写入时机**：每次 `sync-relation` 成功写入后，自动触发 Wiki 同步
- **输出格式**：写出的 Markdown 与 KB 正文**逐字一致**——不生成 YAML frontmatter，也不剥离、不改写文档原有的 frontmatter（事件 #126：frontmatter 对程序无任何作用，回写却会覆盖用户内容）
- **目录结构**：按 Group 路径创建子目录，如 `wiki-output/我的项目/API/用户登录接口.md`
- **写回目标**：只有 `wikiSync.sourceDir`。导入时记录的原目录**不参与**写回；未配置 `wikiSync.sourceDir` 时只更新 KB，不写任何文件
- **Group 目录同步**：开启 wikiSync 时，`ki group create` 会在 `wikiSync.sourceDir` 下创建同名目录（创建失败只告警，不影响建组）
- **导入写回（CLI `ki import` / Web 上传 / 对外上传接口）**：开启 wikiSync 时，导入成功的文档会写入 `<sourceDir>/<group>/<relation>.md`，内容为文档正文原文（自带 frontmatter 则原样保留）；**已存在的文件跳过**，不覆盖手工维护的内容；导入源本身位于 wiki 目录内时不自我复制。`ki datasource sync` 不写回
- **写回范围**：只覆盖「本次实际写入 KB」的文档——增量未变、冲突跳过、预算剔除的文件不写回；wiki 文件被手工删除后重导同内容也不会重建，需用 `ki wiki-backfill <scope>` 补齐

### Wiki 文件示例

```markdown
# 用户登录接口

POST /api/v1/users/login

请求体：{ email, password }

返回：{ token, expiresIn }
```

> 写回文件的内容就是这段正文本身，ki 不会在文件头追加任何元数据。
