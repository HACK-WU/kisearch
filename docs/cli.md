# CLI 参考

所有命令通过 `ki` 执行（`npm link` 后可用）。

**CLI 简化约定**
- **高频参数短别名**：`-s`(--scope)、`-q`(--query)、`-t`(--text)、`-g`(--group)、`-r`(--relation)、`-i`(--input)、`-n`(--name)。
  > `-o`(--output) 不支持：`export` 只认 `--output` 长选项。
- **必填文本参数位置化**：`ki search "sas"`、`ki store "内容"` 可直接传位置参数；`--query` / `--text` 保留兼容，位置参数优先。
- **超长内容警告**：`sync-relation --module-info` 超过 4000 字符时输出警告（建议拆分或改用 `ki import --source`），不自动切分。

**配置优先级**
1. `--config <path>`（按扩展名判定 YAML / JSON 解析器）
2. `$HOME/.ki/config.yaml` → `config.yml` → `config.json`
3. 内置默认值（`dataDir` = `$HOME/.ki/kb`，`backupDir` = `$HOME/.ki/backup`，`vectorDir` = `$HOME/.ki/vector`）

**首次使用**：`ki config init` 生成 `~/.ki/config.yaml` 模板；配置以 YAML 为主，保留对旧版 `config.json` 的读取兼容。

**校验**：`ki doctor` 一键校验配置（语法 + 字段名/类型/取值）/ 目录 / API 密钥 / 向量维度。字段名或类型错误会在加载阶段报 `CONFIG_FIELD_INVALID` 并退出（详见 [configuration.md · 字段校验](./configuration.md#字段校验)）。

> `KI_DATA_DIR` 已不再作为运行时配置来源（仅 `ki config init` 生成模板时可覆盖默认值）。

---

## 目录

| 命令 / 章节 | 说明 |
|---|---|
| [`import`](#import) | 外部 Markdown 导入（幂等追加） |
| [`datasource`](#datasource) | 数据源登记与同步 |
| [`group`](#group) | Group 创建 / 删除 / 列表 |
| [`scope`](#scope) | scope 列表 / 只读开关 / 删除 / 清空 |
| [`view`](#view) | 知识视图：把多个 scope 聚合成一个可寻址名字 |
| [`user`](#user) | Web 登录账号（与 MCP Token 独立） |
| [`tag`](#tag) | tag 发现 |
| [`assets`](#assets) | 附件（图片）孤儿扫描与清理 |
| [数值参数语义](#数值参数语义) | limit / count 等数值参数 |
| [`doc`](#doc) | 向量文档查看 / 删除 |
| [`search`](#search) | 语义检索 / 全文检索 |
| [`group list`](#group-list) | Group 树与 Relation 分区 |
| [`get-module-info`](#get-module-info) | 读取本地 KB 原文 |
| [`delete-relation`](#delete-relation) | 删除单条 Relation |
| [`sync-relation`](#sync-relation) | 写入 / 更新 Relation |
| [`store`](#store) | 只写向量层（单条） |
| [`bulk-store`](#bulk-store) | 只写向量层（批量） |
| [`mcp`](#mcp) | MCP 服务（HTTP / stdio / token） |
| [`config`](#config) | 配置生成 |
| [`doctor`](#doctor) | 配置诊断 |
| [`log`](#log) | 任务运行诊断（按任务 ID 看失败原因） |
| [`index-optimize`](#index-optimize) | 索引整理 |
| [`backup`](#backup) | 备份 |
| [`restore`](#restore) | 恢复与重建 |
| [`export`](#export) | 导出 Markdown |
| [`wiki-backfill`](#wiki-backfill) | 历史 Relation 写回 Wiki |
| [`migrate-relation-cache`](#migrate-relation-cache) | 元数据布局迁移 |
| [常用工作流](#常用工作流) | 组合用法 |

---

## import

外部 Markdown Wiki 导入（**幂等追加**，重复执行 = 增量）。扁平命令，**无子命令层级**。

> 旧命令 `ki scan-kb import` 与 `--mode incremental` 已移除且不保留兼容别名，旧调用会报「未知命令」。

### 用法

统一导入外部知识库，**幂等追加**（重复执行 = 增量）。

```bash
ki import \
  -s <scope> \
  --source <dir> \
  --group <name> \
  [--chunk-size <chars>] \
  [--chunk-overlap <chars>] \
  [--tags <t1,t2>] \
  [--conflict-mode <overwrite|skip|suffix>] \
  [--conflict-suffix <template>] \
  [--no-vector] \
  [--no-assets] \
  [--retry-incomplete]
```

| 参数 | 必填 | 说明 |
|------|------|------|
| `-s, --scope` | 否 | 项目隔离标识 |
| `--source` | 是（`--retry-incomplete` 时可省略） | Markdown 目录绝对路径；重试模式下缺省沿用上次导入记录的源目录 |
| `--retry-incomplete` | 否 | 只重试上次未完成的文件：读 `<scope>/.ki-import-incomplete.json`，只处理清单内文件；已完成文件不重传、不重算 embedding、不产生 `_1` 副本。详见 [ki import 详解](./import.md#部分成功可用与只重试未完成) |
| `--group` | 否 | 目标 Group 落点（不存在时自动新建，含父路径，支持多级如 `wiki/部署运维`）。缺省时：目录导入按顶层子目录名各建根节点，单文档导入用 scope name |
| `--chunk-size` | 否 | 切分块大小（字符，默认 1000，取值 100–4000） |
| `--chunk-overlap` | 否 | 相邻 chunk 重叠（字符，默认 150，取值 0–500，且须小于段长） |
| `--tags <t1,t2>` | 否 | 文档级自定义标签（逗号分隔）：为导入文件附加标签，每个 tag 各写一条内容向量，可被 `ki search -t <tag>` 召回；`--no-vector` 时仅持久化到 `relation.tags`（后续 `restore --rebuild-vector` 可恢复）。注意：不带 `--tags` 重导会清除该文件已有标签（导入为覆盖语义，区别于重建的只增不减） |
| `--conflict-mode` | 否 | 同名文档处理策略，默认 `incremental`（增量导入：内容未变则跳过重算；同名不同来源直接覆盖）；另有 `overwrite` / `skip`（已存在的一律不动，只导入新文件） / `suffix` |
| `--conflict-suffix` | 否 | 自动后缀模板，必须包含且只能包含一个 `{n}`，默认 `_{n}`；例如 `-副本_{n}` |
| `--no-vector` | 否 | FTS-only 模式：不调用 embedding、不写 dense 向量；写入独立全文 Collection，使用 `ki search --mode fulltext` 召回。`memoryId` 仍为空，语义 hybrid 检索不会召回该文档 |

> **向量化不可用时的出路**：`ki import` 默认要向量化。
> ① **`embedding.apiKey` 未配置** → 在**扫描/切分之前**即 fail-loud（exit 1），错误信息直接给出 `--no-vector` 选项 —— 避免大目录白扫一遍才失败；
> ② 密钥无效（401/403）、欠费（402）、维度不符等**只有发请求才知道**的原因 → 走到向量化阶段失败时报「均未完成向量化」，文案同样带 `--no-vector` 出路与 `ki restore <scope> --rebuild-vector` 补齐方式。
> `--no-vector` 导入只写 FTS-only：正文与全文索引完整，`ki search --mode fulltext` 可召回；补齐 dense 向量需修好 embedding 后执行 `ki restore <scope> --rebuild-vector`。

**示例：首次导入**

```bash
ki import -s my-project --source /path/to/wiki --group wiki
```

自动切分：大文件按段落边界（`\n\n > \n > 。 > ；`）优先切分，relation 命名为 `文件名-N`（如 `deploy-01`），sourcePath 为 `文件路径#N`。切分参数持久化到 source 块。

**幂等语义**：
- 同文件重导（sourcePath 相同）→ 覆盖更新
- 同名不同文件（sourcePath 不同）→ 按 `--conflict-mode` 处理：默认（`incremental`）**直接覆盖**，`suffix` 才生成 `foo_1`、`foo_2` 等副本
- 新文件 → 正常导入

向量更新采用文档级增量策略：新向量写入成功后才清理受影响文档的旧向量，Scope 内无关文档不会被清空；新向量全部失败时旧 KB、旧 relation 和旧向量保留。

**系统性故障下的提交语义**：提交粒度为**文件级**——已成功的文件照常提交可用，失败/未处理的文件进入未完成清单（`result.partial:true`、`stats.files{total,completed,incomplete,scanned,skipped}`、`incomplete[]`），**退出码仍为 0**（stderr 有警告块）；全部未完成时仍是 fail-loud（`ok:false`）。自定义标签写入失败属**降级**：照常提交正文，只在 `errors[]` 记账并提示 `ki restore <scope> --rebuild-vector`，不产生未完成文件。只重试未完成部分：

```bash
ki import --scope my-project --retry-incomplete          # 沿用上次源目录与参数
ki import --scope my-project --source <dir> --retry-incomplete  # 源目录已移动时
```

详见 [ki import 详解](./import.md#部分成功可用与只重试未完成)。

因此重复执行同命令即同步变更（追加新文档 / 更新已有文档）。

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "stats": { "total": 15, "vectorized": 15, "errors": 0, "skipped": 0, "conflicts": 0,
             "files": { "total": 3, "completed": 3, "incomplete": 0, "scanned": 3, "skipped": 0 } },
  "partial": false,
  "incomplete": [],
  "conflicts": [],
  "groups": ["wiki", "wiki/api"],
  "source": { "dir": "/path/to/wiki" }
}
```

---

---

## datasource

本地目录用 `--source` 登记；远程仓库用 `--git-url` 登记（clone 到 `~/.ki/datasources/<scope>/repo`，`git.managed=true`）。页面可添加 Git 数据源并触发同步（普通目录手动同步冷却 30 分钟，CLI 可强制）。

```bash
ki datasource add --scope <s> --source <dir> [--type git|directory] [--group <g>] \
  [--conflict-mode incremental|overwrite|skip|suffix] [--conflict-suffix "_{n}"] \
  [--chunk-size N] [--chunk-overlap N] [--no-vector] [--force]
ki datasource add --scope <s> --git-url <url> [--branch <b>] [--subdir <path>] [-g <g>]
ki datasource sync --scope <s> [--dry-run] [--full]  # 导入 + 算候选，永不删除；单源
ki datasource prune --scope <s> [--group <g>] [--yes]  # 默认预览；每次 ≤500 篇
ki datasource list [--json]
ki datasource remove --scope <s> [--yes] [--purge]  # 默认只取消登记；--purge 同时删除托管 clone
```

`list` 默认输出对齐表格（`SCOPE / TYPE / SOURCE / LAST SYNC / STATE / PENDING`）：时间按本地时区 `YYYY-MM-DD HH:mm`；托管 Git 源显示 `host/owner/repo › 子目录 @commit`（保留 host，避免不同实例的同名仓库混淆）；`PENDING` 为 0 时显示 `-`，未计算（stale / 被闸门拦）显示 `未算`；终端较窄时 `SOURCE` 中间省略（`[同目录]` 这类标记不会被裁），**重定向 / 管道（非 TTY）不截断**；同一本地目录被多个 scope 登记会标 `[同目录]` 并在表下列出。**人类可读格式不作为稳定契约，脚本请用 `--json`。**
已启用定时计划的数据源会在表格下方追加 `定时：` 脚注（模式 + 下次运行 / 待补跑 / 已执行 + 连续失败次数；无启用计划时该脚注不出现，输出与旧版一致）。**这是只读展示** —— 定时配置的唯一入口是页面「数据源 → 定时」，没有 CLI 配置命令；`--json` 的每条 `sources[]` 增 `schedule` 字段（与 `/api/datasource/list` 同口径，含服务端算出的 `nextRunAt`）。

`--source` 规则：

- **缺省按普通目录登记，不会自动识别 Git 仓库**：目录里有 `.git` 也一样（每次同步都是全量重扫，没有 commit 增量）。
- 想要按 commit 差异增量，显式加 `--type git`；目录不是 Git 仓库时**直接报错**（不会偷偷降级成普通目录）。
- 对已登记的数据源重跑 `add` 且不带 `--type` 时**保持原类型不变**（改 `--group` 之类的操作不会把 Git 源变成普通目录）。
- 显式改类型（`--type` 与当前类型不同）必须加 `--force`：`git → directory` 会清除 Git 信息与 commit 水位，下次同步退回全量；`directory → git` 之后才开始按差异增量。

`--git-url` 规则：

- 只支持 `https://` / `ssh://` / `git+ssh://` / `user@host:path`；拒绝 `http://`、`git://`、`file://`、任意 `xxx::` 传输、URL 内嵌密码、查询串凭据（`token` / `access_token` / `private_token` / `secret` / `api_key` 等）、以 `-` 开头的值。
- 私有仓库使用**当前进程环境**的 SSH agent / credential helper（CLI 不落盘凭据；页面添加由 daemon 环境提供）。
- `--branch` 只接受远端分支（tag 会 detached，后续无法 `reset --hard origin/<tag>`）；`--subdir` 为仓库内相对路径（空 = 仓库根）。已有同 remote/分支的托管副本时，**复用前先把该副本 `fetch` 对齐远端**再校验子目录；不存在的子目录会直接报错并列出仓库顶层目录。远端不可达时不阻断添加（降级为按现有工作树校验），此时错误里会注明「目录列表可能滞后」，表示这次的判断依据是本地副本而非远端；恢复网络后重试即可拿到远端最新目录。
- **多映射（仓库子目录 → 落点 Group）只能从页面配置**（REQ-20261104-002）：CLI 的 `--subdir` / `--group` 仍只建 **1 条**映射。对已有多条映射的记录执行 `ki datasource add`（含 `--force`）会报 `MULTI_MAPPING_UNSUPPORTED`，**不会**把 N 条压成 1 条（静默丢配置）。`ki datasource list` 对多映射源的 `SOURCE` 列显示 `host/owner/repo › N 个目录`，落点脚注显示 `g1 / g2（N 条映射）`。
- clone 使用临时目录 + rename，失败不残留半成品；同一 scope 的托管目录已存在时报 `CLONE_TARGET_EXISTS`（不自动清空）。
- 首次同步必然是 `full`（无 commit 水位），之后按 `git diff <lastCommit>..HEAD` 增量；托管副本同步前 `fetch` + `reset --hard origin/<branch>` + `clean -fdx`（**禁止手工修改托管副本**）。
- `remove --purge` 只对 `git.managed=true` 生效；先删登记再删目录，删除失败时登记已删并返回 `cloneRemoved=false` + `cloneRemoveError`。
- **共享托管 clone**：同一 `remote + 分支` 已存在托管副本时，新 scope 直接复用该副本（不重复 clone）；`repoRoot` 可能属于先登记的 scope，各 scope 只用自己的 `relativeRoot`。
  - `remove --purge` / `scope delete` 按**引用计数**：还有其他 scope 引用时保留 clone，最后一个引用删除时才清理。
  - 共享副本的同步、子目录校验与删除由 clone 级锁串行化，避免多个 scope 同时 reset/clean 同一工作树。
- `ki scope delete <scope> --yes` 会一并删除该 scope 的托管 clone（预览中显示路径；共享副本会按引用计数保留）。
- `remove --purge --yes` 在该 scope **没有登记**时也会清理遗留的 `<cloneRoot>/<scope>` 目录（用于 add 失败/手工删登记后的恢复）。若 `datasource.json` 损坏（`CORRUPT`），先 `ki scope delete <scope> --yes` 删除登记与 KB，再执行 `remove --purge --yes` 清理遗留 clone。
- 测试/离线环境变量（**生产 daemon 不要设置**）：`KI_DATASOURCE_ALLOW_FILE_URL=1` 放开 `file://`（任何有权限的调用者都能借此读取服务器本地 git 仓库）；`KI_DATASOURCE_CLONE_ROOT` 覆盖托管根目录。


---

## group

Group 管理：`create` / `delete` / `list`。组的位置只由单一路径表达，**不提供** `--parent` / `--name` / `--parents`。

### `ki group create`

```bash
ki group create <path> [--scope <s>]
```

- 只创建单个节点，父路径必须已存在；近似路径直接报错并给候选（不做语义补全）。
- scope 不存在时自动创建并返回 `createdScope: true`。
- 开启 `wikiSync` 时会在 `wikiSync.sourceDir` 下创建同名目录并返回 `wikiDir`（创建失败返回 `wikiWarning`，不影响建组）。
- 例：`ki group create "我的项目/API" --scope my-project`。

### `ki group delete`

```bash
ki group delete <path> [--yes] [--scope <s>]
```

- 不带 `--yes` 时**只输出预览**（relations / KB 文件 / assets / 向量 / FTS / 保留的 wiki 路径），零写入。
- 带 `--yes` 才执行：删除 relations 分片、`kb/<scope>/<group>/`（含 assets）、group-index 树节点、dense 向量与 FTS。
- **不触碰** `source.dir` / wiki 目录；不存在 `.ki/trash`。
- 例：`ki group delete "我的项目/API" --yes --scope my-project`。

### group list

`list` 承接原查询命令的全部能力（评分分区 + 语义兜底 + 树渲染），参数与输出见后文「group list」章节。

## scope

scope 生命周期管理，**同时作用于 KB 目录层与向量语义层**。包含 `list` / `readonly` / `delete` / `clear` 四个子命令。

> **两层一致性**：`delete` / `clear` 为破坏性操作，需向量服务可用且强制 `--yes`；向量服务不可用时拒绝执行，以免两层不一致。
>
> **只读库的破坏性运维**：若目标 scope 已设为只读，`delete` / `clear` 还须额外传 `--force-readonly`（`--yes` 不足以确认清空一个只读库）。

### `list` 子命令

列出所有 scope（KB 目录层 + 向量语义层并集），标注每个 scope 存在于哪层、是否已在配置注册。

```bash
ki scope list          # 人类可读表格
ki scope list --json   # JSON（脚本解析用）
```

输出（`--json`，字段节选）：
```json
{
  "ok": true,
  "scopeMode": "default",
  "vectorAvailable": true,
  "count": 2,
  "scopes": [
    { "scope": "default", "kb": true, "vector": true, "registered": true,
      "wikiCount": 12, "ftsOnlyDocCount": 0, "ftsDocCount": 12,
      "topGroups": ["项目"], "topGroupsStale": false },
    { "scope": "my-project", "kb": true, "vector": false, "registered": false,
      "wikiCount": 30, "ftsOnlyDocCount": 0, "ftsDocCount": 0,
      "topGroups": ["Wiki"], "topGroupsStale": false }
  ]
}
```

| 字段 | 说明 |
|------|------|
| `kb` | 该 scope 在 KB 目录层存在（`dataDir/{scope}/`） |
| `vector` | 该 scope 在向量语义层存在（zvec collection 的 `scope` 字段） |
| `registered` | 该 scope 已在 `config.scopes` 中注册 |
| `wikiCount` | KB 层文档数（文件级 relation 数） |
| `ftsOnlyDocCount` / `ftsDocCount` | 仅 FTS 的文档数 / 有 FTS 索引的文档数 |
| `topGroups` / `topGroupsStale` | 顶层组名（第一层）/ 该结果是否可能过期 |

> 向量服务不可用时降级：`vectorAvailable:false` + `vectorReason`，`scopes` 仅依 KB 目录与配置列出。

### `readonly` 子命令

设置 / 解除某个 scope 的**只读**状态。状态存于配置文件顶层 `scopeReadonly`，**不写进 `scopes` 条目**（因此不会让该 scope 变成 registered）。

```bash
ki scope readonly my-project          # 设为只读
ki scope readonly my-project --off    # 解除只读（恢复可写）
```

> **数据源 scope 自动只读（REQ-20261222-001）**：配置了数据源的 scope（存在 `<scope 数据目录>/datasource.json`）自动识别为只读，**数据源存在期间禁止 `--off`**（返回 `SCOPE_READONLY_LOCKED`）；手工从配置删名单无法绕过。移除数据源（`ki datasource remove`）后保持只读（自动写入 `scopeReadonly` 名单），此时可手动 `--off` 解除，或配置可用 `wikiSync`（`enabled !== false` 且 `sourceDir` 非空）自动解除。可用 wikiSync 存在时 `--on` 不生效（CLI 会给出警告）。

只读语义（**边界极重要**）：

| 通道 | 只读下的行为 |
|------|-------------|
| `ki import`、`ki datasource sync`（含 Web 数据源页「同步」） | ✅ **放行** —— 内容仍可批量更新 |
| `ki scope clear / delete`、`ki restore`、`ki rebuild-vector` | ✅ 放行（`clear/delete` 需额外 `--force-readonly`） |
| Web 的知识写入页（上传导入 / 手动写入）、阅读页「编辑文档 / 添加链接」 | ⛔ 拒绝（HTTP 409 / `SCOPE_READONLY`） |
| MCP 写工具（`ki_store`、`ki_sync_relation` 等 8 个） | ⛔ 拒绝 |
| CLI 单条写入（`ki store`、`ki sync-relation`、`ki group create` 等） | ⛔ 拒绝 |
| 检索 / 浏览 / 导出 / 备份 | ✅ 不受影响 |

输出（`--json` 字段节选）：
```json
{ "ok": true, "scope": "my-project", "readonly": true, "changed": true,
  "configPath": "/root/.ki/config.yaml" }
```

> `changed:false` 表示状态本就如此（幂等）。stderr 会额外回显一行「`my-project` 现在 只读/可写」——`--off` 语义是**解除只读**，回显可避免反向误读。
>
> ⚠️ 无配置文件时该命令 **fail-loud**（提示先 `ki config init`），不会静默成功。

### `delete` 子命令

彻底删除 scope：清向量文档 + 删 KB 目录 + 移除 `config.scopes` 条目（尽力而为）。`default` 不可删除。

```bash
ki scope delete <name> --yes
```

**示例：预览（不带 `--yes`，仅回显将删项并拒绝）**

```bash
ki scope delete my-project
```

输出：
```json
{
  "ok": false,
  "error": "破坏性操作需 --yes 确认：将删除向量 15 条 + KB 目录 + 配置条目",
  "requireConfirm": true,
  "willDelete": { "vectorCount": 15, "kbExists": true, "registered": true }
}
```

**示例：确认删除**

```bash
ki scope delete my-project --yes
```

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "deletedVectors": 15,
  "kbRemoved": true,
  "configRemoved": true
}
```

### `clear` 子命令

清空 scope 内容但**保留 scope 与配置**：清向量文档 + 清 KB 目录内容（保留目录本身）。带 `--tags` 时仅清向量层对应 tag，不动 KB 目录（tag 是向量层概念，KB 层无 tag）。

```bash
ki scope clear <name> [--tags t1,t2] --yes
```

| 参数 | 说明 |
|------|------|
| `<name>` | scope 名称（必填） |
| `--tags <tags>` | 仅清指定标签，逗号分隔多值（省略则清全部并清 KB 目录内容） |
| `--yes` | 确认执行（缺省则仅预览并拒绝） |

**示例：清空整个 scope（保留目录与配置）**

```bash
ki scope clear my-project --yes
```

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "tags": "all",
  "deletedVectors": 15,
  "kbCleared": true
}
```

**示例：仅清向量层指定 tag**

```bash
ki scope clear my-project --tags api --yes
```

输出（`kbCleared:false`，不动 KB 目录）：
```json
{
  "ok": true,
  "scope": "my-project",
  "tags": ["api"],
  "deletedVectors": 8,
  "kbCleared": false
}
```

---

## view

**知识视图**：一个带名字的有序 scope 列表，可当 scope 用于**所有读命令**。

```bash
ki view list   [--json]
ki view show   <name> [--json]
ki view create <name> --members a,b      # 或 --add a --add b
ki view add    <name> <scope>
ki view remove <name> <scope>
ki view delete <name> --yes
```

### 语义

| 方面 | 规则 |
|---|---|
| 命名空间 | 视图名与 scope 名**共用且唯一**，撞名即拒绝。保留名：`all` / `default` / `__global__` / `__root__` / `__proto__` / `prototype` / `constructor` |
| 字符集 | 支持中文；禁空格 / 半角全角逗号 / 斜杠 / `..` / 控制字符，以及 **shell 元字符**（`$ ( ) \` ; \| & < > * ? ! # { } [ ] ~ ^ ' "`） |
| 成员 | 必须是真实 scope；**不支持嵌套视图**，也不支持引用自身 |
| 只读使用 | `ki search / group list / tag list / doc list / get-module-info` 均可 `--scope <视图名>`；视图**只有一个成员**时返回结构与多成员一致（`view` + 一个桶） |
| 写入 | **一律拒绝**（`VIEW_NOT_WRITABLE`）并给出逐成员命令 —— 视图不是知识库，没有落点 |
| 空视图 | 拒绝（至少要有一个成员）；移空成员也会被拒，解散请用 `ki view delete` |
| 删除 | 只解散组合，**不动任何知识库数据** |
| 授权联动 | `ki view add` / `ki view create` 会**直接列出**「已授权该视图但缺少成员授权」的 Token 及其 id；`ki view audit-grants` 可随时复查 |

> `ki tag list --scope <视图>` 会合并各成员库的 tag；成员很多时可能只合并到一部分，
> 响应里的 `skipped` 会标注没合并到哪些库。
>
> 多库一起查询时结果如何排序、分数怎么读，见 [多库联合查询的排序规则](./multi-scope-ranking.md)。

### 存储

视图定义存 `<config 所在目录>/views.json`（默认 `~/.ki/views.json`），不是 `config.yaml` 的字段。
这样回滚到不支持视图的旧版本时，旧版本完全看不见该文件，其余命令照常可用。

### 示例

```bash
ki view create team --members kisearch,kisearch-memory
ki search "登录流程" --scope team          # 一次检索两个库，命中带来源 scope
ki group list --scope team --json          # 按库分桶返回（buckets）
ki tag list --scope team                   # 合并各库 tag 并累加计数
ki store --scope team "..."                # 拒绝：视图不能作为写入目标
ki view delete team --yes
```

> 用视图检索时 stderr 会多打一行展开提示（如 `[view] team → 2 个成员`），只作提示，不影响结果。

---

## user

Web 登录账号管理（**只用于登录 Web 页面**，与 MCP Token 相互独立）。

### 用法

```bash
ki user create <username> --role <admin|editor|viewer> [--password-stdin] [--expires-at <ISO>]
ki user list [--json]
ki user reset-password <username> [--password-stdin]
ki user set-role <username> --role <admin|editor|viewer>
ki user disable <username>
ki user enable <username>
ki user delete <username> --yes
```

- **角色**：`admin`（全部权限，含数据源与用户管理）、`editor`（写知识；数据源页面只读；无运维/账号权限）、`viewer`（只读 + 聊天，工具只读）。
- **密码**：交互终端下隐藏输入并二次确认；自动化用 `--password-stdin`。不接受 `--password <明文>`，避免进入进程列表/命令历史。
- **唯一管理员**：系统只允许一个 `admin`；管理员不可在 Web 上创建，也不能降级、禁用、删除或设置有效期，只能改密码。历史多管理员数据可通过 CLI 逐个清理（最后一个启用中的管理员仍受保护）。
- **账号有效期**：`--expires-at` 接受 ISO 时间（如 `2026-12-31T23:59`）；缺省永久。过期账号无法登录，现有会话与名下 Token 立即失效。
- **删除清理**：`ki user delete` 同时删除该账号名下的 MCP Token，避免残留失效记录。
- **生效时间**：创建/改密/改角色/禁用后无需重启 daemon，下一请求立即生效（鉴权每次重读账号文件）。

### 账号文件

`~/.ki/users.json`（目录 0700、文件 0600）。密码使用 scrypt 哈希，不落明文；文件损坏时登录返回 `USER_STORE_CORRUPT`，`ki user list` 会拒绝覆盖并提示人工检查。

### 示例

```bash
ki user create admin --role admin
ki user create alice --role editor
ki user create guest --role viewer
ki user list
ki user disable alice
ki user delete guest --yes
```

> 本机 `127.0.0.1` / `localhost` 默认免登录自动管理员（可用 `--no-local-admin` 或配置 `mcp.http.localAdmin: false` 关闭）。远程访问需要登录账号；MCP 客户端仍需 Bearer Token。

## tag

向量层 tag 发现（**只读**）。tag 是文档上的标量字段，无独立生命周期；本命令用于发现某 scope 下用过哪些 tag，便于后续 `ki search` / `ki doc list --tags` 精确过滤。

> 删除某 tag 下内容请用 `ki doc delete` / `ki scope clear --tags`；tag 本身无单独删除 / 改名语义。

### `list` 子命令

列出指定 scope 下用过的 tag（含文档数，按数量降序）。

```bash
ki tag list [--scope <scope>] [--scan-limit <n>]
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `--scope <scope>` | 项目隔离标识 | `default` |
| `--scan-limit <n>` | 扫描上限（显式指定则为硬上限，结果为近似 `truncated:true`；缺省取全） | 不限制 |

**示例：**

```bash
ki tag list --scope my-project
```

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "count": 2,
  "scanned": 23,
  "truncated": false,
  "tags": [
    { "tag": "api", "count": 15 },
    { "tag": "note", "count": 8 }
  ]
}
```

> 引擎无 distinct：一次扫描 + 内存去重计数；`scanned` 为实际扫描条数，超过 `--scan-limit` 时 `truncated:true` 表示结果为“已扫描范围内”的近似值。

---

## assets

附件（图片）治理。**删文档只删正文，图片会留在原处** —— 本命令找出「没有被任何文档引用」的那些图片。

默认 **dry-run**：只列清单与可回收字节，不删任何文件；加 `--apply` 才真删。

> 图片没有回收站，`--apply` 之后就回不去了（只能靠备份）。建议先看清清单再执行。
>
> 删除文档时不会自动触发清理：删除结果里只带一条 `assetsOrphan`（几张图、多大），什么时候清由你决定。

### `gc` 子命令

```bash
ki assets gc [--scope <scope>] [--group <组>] [--min-age-days <n>] [--apply] [--sample-limit <n>]
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `--scope <scope>` | 项目隔离标识 | `default` |
| `--group <组>` | 只处理这个 group（缺省 = 整个库） | 不限制 |
| `--min-age-days <n>` | 只清理「最后修改时间早于 N 天」的孤儿，给保留期留出口 | `0`（不限） |
| `--apply` | 真正删除 | 关（dry-run） |
| `--sample-limit <n>` | 每组列多少条样本（1~200） | `20` |

**示例：**

```bash
ki assets gc --scope my-project              # 先看
ki assets gc --scope my-project --apply      # 确认后再删
```

输出（dry-run）：

```json
{
  "ok": true,
  "scope": "my-project",
  "apply": false,
  "minAgeDays": 0,
  "scannedGroups": 3,
  "files": 137,
  "totalBytes": 16166400,
  "orphanCount": 2,
  "orphanBytes": 4096,
  "groups": [
    {
      "group": "资料",
      "files": 137,
      "totalBytes": 16166400,
      "orphanCount": 2,
      "orphanBytes": 4096,
      "sample": [{ "rel": "images/old.png", "bytes": 2048 }],
      "danglingRefs": []
    }
  ],
  "hint": "以上仅为扫描结果（dry-run）…"
}
```

字段怎么读：

- `orphanCount` / `orphanBytes`：没被任何文档引用的文件数与可回收字节
- `danglingRefs`：反过来 —— 正文引用了但磁盘上没有的图（说明图丢了，**不会**被删）
- `deleted` / `deletedBytes`：仅 `--apply` 时出现，实际删掉的数量
- `errors`：删除失败的条目（路径越界、权限问题等）

## 数值参数语义

| 参数 | 出现命令 | 语义 |
|------|----------|------|
| `--limit <n>` | `search` / `doc list` | **返回条数上限**（结果截断，非扫描上限）；`search` 未传 `--tags` 时内部按 tag 取候选，最终仍按该值截断；默认 `10` |
| `--hot-count <n>` | `ki group list` | 热门分区展示个数；默认 `5` |
| `--scan-limit <n>` | `tag list` | **扫描上限**（引擎扫描条数上限，超出则 `truncated:true` 近似）；默认 `10000` |

> 三者语义不同：`--limit` 截断**返回**条数，`--scan-limit` 限制**扫描**条数，`--hot-count` 控制展示个数。参数名沿用历史命名，注意不要互相替代。

---

## doc

向量层文档的查看与删除（管理面）。包含 `list` / `delete` 两个子命令。

### `list` 子命令

列出指定 scope 下文档（**顺序不保证**，引擎无排序 / 时间字段）。

```bash
ki doc list [--scope <scope>] [--limit <n>] [--tags t1,t2] [--full]
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `--scope <scope>` | 项目隔离标识 | `default` |
| `--limit <n>` | 返回条数上限 | `10` |
| `--tags <tags>` | 过滤标签，逗号分隔多值 | 不传则返回全部 |
| `--full` | 显示完整内容（默认截断预览 200 字） | `false` |

**示例：**

```bash
ki doc list --scope my-project --limit 5
```

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "tags": "all",
  "count": 2,
  "docs": [
    { "docId": "abc123", "scope": "my-project", "tags": ["api", "auth"], "content": "用户登录接口的实现…" },
    { "docId": "def456", "scope": "my-project", "tags": ["api"], "content": "数据查询接口的实现…" }
  ]
}
```

### `delete` 子命令

按 docid 删除向量层记忆（可多个）。删前自动取回用于预览 / 核对（docid 不透明，防删错）。

> **scope 护栏**：docid = `sha256(text+scope)`，一条 doc 只属于一个 scope。delete **只删归属 `--scope` 指定 scope 的 docid**；传入的 docid 若属于其他 scope，会被列入 `scopeMismatch` 并**跳过不删**（防跨 scope 误删）。

```bash
ki doc delete <docid...> [--scope <scope>] --yes
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `<docid...>` | 一个或多个 docid（必填） | — |
| `--scope <scope>` | 项目隔离标识（护栏：仅删归属该 scope 的 docid，跨 scope 跳过） | `default` |
| `--yes` | 确认执行删除（缺省则仅预览并拒绝） | `false` |

**示例：预览（不带 `--yes`）**

```bash
ki doc delete abc123 zzz999 --scope my-project
```

输出（回显将删项 + 未找到项 + 跨 scope 跳过项）：
```json
{
  "ok": false,
  "error": "破坏性操作需 --yes 确认：将删除 1 条（1 条未找到）",
  "requireConfirm": true,
  "willDelete": [{ "docId": "abc123", "scope": "my-project", "tags": ["api", "auth"], "content": "用户登录接口…" }],
  "notFound": ["zzz999"],
  "scopeMismatch": []
}
```

**示例：确认删除**

```bash
ki doc delete abc123 --scope my-project --yes
```

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "requested": 1,
  "deleted": 1,
  "errors": []
}
```

> ⚠️ `doc delete` 仅删向量层单条记忆；若该 docid 来自 `ki import` / `sync-relation`，KB 层 `relations-cache` 的 `memoryId` 会变悬空引用。删关系请用 `ki delete-relation`。

---

## search

检索知识库内容（默认 **hybrid 混合检索**；`fulltext` 模式只查全文索引，不调用 embedding）。

```bash
ki search "<自然语言查询>" [-s <scope>] [--limit <n>] [--threshold <score>] [--tags t1,t2] [--mode hybrid|fulltext] [--timeout <seconds>]
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `<query>`（位置） | 自然语言查询文本（**必填**；`-q/--query` 等效，位置参数优先） | - |
| `-s, --scope <scope>` | 项目隔离标识（**多个用逗号分隔聚合检索**：单次查询跨 scope 召回，结果按得分统一排序，每条命中标注来源 `scope`；strict 模式下未注册的多传 scope 会被跳过并在 `skipped` 中提示；**库名写错 / 尚未导入**时不再静默返回空结果——只传一个库会直接报错退出（错误里提示核对库名，若以为是知识视图请用 `ki view list` 查看），多库则只跳过该项并在 `skipped` 中说明；引擎候选上限等召回受限也会写入 `skipped`） | `default` |
| `--limit <n>` | 返回条数上限（整次检索的总条数；引擎单次候选上限 1000） | `10` |
| `--threshold <score>` | 融合得分阈值，过滤低于此值的命中 | `0`（不过滤） |
| `--tags <tags>` | 过滤标签（逗号分隔多值，OR 组合：命中所选任一标签即返回） | 不传则**不按标签过滤**（返回全部文档；最终总条数仍不超过 `--limit`） |
| `--mode <mode>` | 检索模式：`hybrid`（默认）或 `fulltext`（仅全文，不调用 embedding） | `hybrid` |
| `--timeout <seconds>` | 查询 embedding 等待超时；超时后降级为关键词检索，范围 `0.001-60` 秒 | 配置 `embedding.queryTimeoutMs`（未配置为 `3` 秒） |
| `--original` | 返回 local KB 文件级原文（`original` 字段，未清洗；同一文件多 chunk 命中去重） | 不传（默认仅返回向量匹配数据，不含 `original`） |

> 位置参数与 `-q/--query` 双通道均可（位置参数优先）；两者都缺时明确报错。

> **向量不可用不阻塞全文检索**：`hybrid` 模式下若向量能力不可用（未配置/无效 key、向量库被占用）、或向量库里没有任何 dense 索引（库内文档全是 `--no-vector` 导入的 FTS-only 内容），命令**不再以 `ok:false` 报错**，而是自动降级为全文检索并返回结果，响应里带 `mode:"fulltext"` + `degraded:true` + `degradedReason`。降级后的分数是 BM25 口径（与混合 RRF 不可比）。

**示例：**

```bash
ki search "仪表盘配置" -s monitor

# 多 scope 聚合检索（逗号分隔；响应额外含 scopes[]，命中带来源 scope；limit 为总量上限）
ki search "告警静默策略" -s monitor,alerting
```

输出（`score` 的量级随检索范围不同：单库是融合分、通常 `0.0x`；多库 / 视图是「语义相似度 + 字面分 ÷ 100」、通常 `0.3 ~ 4` —— 数值小或大都不是异常；`content` 为向量层存储文本）：

```json
{
  "ok": true,
  "scope": "monitor",
  "results": [
    {
      "memoryId": "6271ebe0…",
      "content": "本文件面向“钉钉通知渠道”的集成与使用…",
      "score": 0.0327,
      "tags": ["api", "dingtalk"],
      "group": "BKMonitorWiki/告警系统设计/通知渠道管理",
      "relation": "钉钉集成"
    }
  ]
}
```

**定位字段**：`content` 是向量层存储文本（清洗后的 chunk 原文，不再拼接任何前缀；local KB 的文件级原文经 `--original` 获取）。每条结果按 `memoryId` 反查 relations 元数据（`.relations/` 分片），附加定位字段（命中 KB 条目时存在，否则缺省）：

| 字段 | 含义 |
|------|------|
| `group` | 该记忆所属 Group 路径（定位到模块） |
| `relation` | 文件级 relation 名（`hot_relation.text`，文件名去扩展名；用于定位原文，非原文全文） |
| `original` | local KB 文件级原文（**仅 `--original` 开启时**；`originalRetrieved` 标记获取成功，多 chunk 命中仅首条携带并标 `deduplicated`，失败降级 `originalHint`） |

> `keywords` 与 `isFullText` 字段已从 search 输出与 relations-cache 移除。

**响应顶层字段**（与命中无关的元信息）：

| 字段 | 含义 |
|------|------|
| `durationMs` | **纯后端检索耗时（ms）**：scope/视图展开 → 向量+全文 fan-out → 跨库重排 → 原文回填，**不含**传输与排队。成功、0 命中、失败（`ok:false`，含异常）三种出口都带；失败时这个数字是判断"是不是慢到超时"的唯一依据 |

反查使用**内存缓存**：首次构建 `Map<memoryId, …>` 后复用，文件 mtime/size 变化或 10 分钟 TTL 过期才重建，`ki search` 连续调用无额外 IO 开销。

> `restore --rebuild-vector` 与 `ki import` **同构**：读取 local KB（index.json）的文件级原文后，执行同一套清洗（`clean.rules` / hooks）与切分（取 `group-index.source` 记录的 `chunkSize` / `chunkOverlap`），按 **chunk 级**写入内容向量——因此重建结果与 import 的 docId 一致、幂等可重跑。`ki-relation` / `ki-path` 辅助向量已取消：Group 路径与 Relation 名称匹配改走本地二元组匹配，不再写入向量。

**关于相关性**：hybrid 检索 = 向量语义 + 全文（BM25）两路融合。头部结果由向量语义主导（通常高度相关）；当查询含宽泛词（如"配置"、"API"）时，全文路可能召回较多低分边缘结果——这是混合检索"召回广"的设计特性，非数据异常。若需收紧，用 `--threshold` 过滤低分命中：

```bash
ki search --query "仪表盘配置" --scope monitor --threshold 0.03
```

（示例取值偏严格：保留两路都强命中的高度相关结果、过滤边缘结果；具体阈值建议按实际数据微调——RRF 融合分与 topk 相关。）

**threshold 建议区间**：`0.02 ~ 0.03`。RRF 融合分（`rankConstant=60`）的理论上限约 **0.033**（向量 + 全文两路都排第 1 时），因此：
- `0.03`：最严格，只留两路强命中的高度相关结果
- `0.02`：宽松，额外保留单路强命中
- **超过 0.033 会过滤掉所有结果**（空返回）

> 结合 `ki tag list --scope <scope>` 发现可用标签，用 `--tags` 精确过滤。

---

## group list

查询 Group 树和 Relation 分区。

```bash
ki group list --scope <scope> [--groups <g1,g2>] [--mode <mode>] [--hot-count <count>] [--depth <depth>]
```

| 参数 | 说明 | 默认值 |
|------|------|--------|
| `--scope` | 项目隔离标识 | 必填 |
| `--groups` | 逗号分隔的 Group 路径（展示各 Group 的 **Relations**；与位置参数互斥） | - |
- **位置参数 `<path>`**：以指定 Group 路径为根输出子树结构（结构导航视角；与 `--groups` 互斥） - |
| `--mode` | 展示分区：`hot` / `warm` / `cold` / `emerging` / `unused` / `full`（支持逗号分隔） | `hot` |
| `--hot-count` | 热门展示个数 | `5` |
| `--depth` | 索引层级深度（位置参数时从子树根起算） | `4` |

**mode 说明**：
- `hot`：热门索引（高频使用）
- `warm`：常温索引
- `cold`：冷区索引（低频使用）
- `emerging`：新兴热区（近期活跃）
- `unused`：无调用（评分 0 / 无使用记录，不参与热/常温/冷分区）
- `full`：完整索引树

> **分区上限语义（仅展示，非存储上限）**：**新兴席位与历史热区席位预算相互独立**——新兴席位最多 `partition_config.reservedEmerging`（默认 `10`）个，历史热区席位最多 `maxHotCount`（默认 `10`）个（受 `hotPercent`/`minHotCount` 计算的比例席位约束），两类互不挤占，因此 `hot` 分区合计最多展示 `reservedEmerging + maxHotCount`（默认 **20**）条，且历史热区席位还要求候选 `score ≥ minHotScore`（默认 `0.5`，绝对分门槛）；warm/cold 分区上限分别为 `maxWarmCount`（默认 `50`）/ `maxColdCount`（默认不截断）。**存储层（relations 元数据中的 `hot_relations`）不设上限**；`full` 模式按分区展示 Relation，但**每区最多渲染 50 条**（超出时输出「还有 N 个未展示」并附上查看该区完整列表的命令）。注意区分：`--hot-count`（默认 `5`）是单次查询的展示条数，再次截断分区结果，与 `maxHotCount` 是两个独立旋钮。**两个旋钮的截断都可感知**：非 `full` 模式被 `--hot-count` 截断时，标题追加 `/ 本区共 N` 并输出「还有 N 个未展示；查看本区完整列表：`--mode <区> --hot-count <N>`」（默认 `--mode hot --hot-count 5` 同样适用，不会静默只给 5 条）。
>
> **分区守恒不变量**：被上限挤出的条目**回流到下一层分区**（热区溢出 → 常温/冷区，常温溢出 → 冷区），因此 `hot + warm + cold + unused` 恒等于全量条目数（评分 0 的条目归 `unused`，不占热/常温/冷席位），统计信息的四区之和与「总索引数」自洽，任何 Relation 都能在某个分区下查到（不再有「所有 mode 都查不到」的展示黑洞）。唯一例外是显式配置 `maxColdCount` 时对冷区末端的截断（冷区已是最后一层，无处回流；默认 `null` 不截断）。**注意**：守恒说的是**分区归属**，不等于一次渲染出全部条目——`full` 模式渲染层每区有 50 条上限（见上），非 `full` 模式受 `--hot-count`（默认 5）截断；两者均会输出未展示计数与可执行的完整查看命令，按提示用 `--mode <区> --hot-count <N>` 取完整列表。
>
> **配比基准**：`warmPercent`（默认 `0.5`）以「热区之外的候选池」为基准计算，使常温/冷区配比与热区规模解耦。
>
> **Group 聚合分**：Group 的 score 取其下 Relation 评分的**均值**（非求和），反映「平均活跃度」，避免条目多但冷的 Group 仅凭规模压过条目少但活跃的 Group；空 Group 记 0 分并归入 `unused`（无调用，不参与热/常温/冷分区）。
>
> **`minHotScore`（历史热区绝对分门槛，默认 `0.5`）**：相对分位（`hotPercent`）在候选普遍低分时会拿低分组凑满热区席位——加上门槛后，分数低于 `minHotScore` 的候选**不占历史热区席位**（回流常温/冷区，分区仍守恒，宁可热区空着也不标低分为 `[热]`）。刻度含义：`0.5` 恰是「`useCount=1` 的知识在 24h（默认 `halfLifeHours`）前被用过一次」的分数，对 group 均值分而言大致表示「组内平均每个条目相当于过去 24h 被用过一次」。`minHotScore` 只约束历史热区，**新兴席位不受它限制**（与 `maxHotCount` 同理）；设 `null` 表示不启用门槛，设 `0` 表示门槛为 0。group 与 relation 分区默认启用，scope 冷热不受此配置约束（scope 分数是调用量量级）。
>
> **`maxHotCount: 0`** 表示**历史热区**不展示（不是「不限制」）；**新兴席位不受影响**（要连新兴一起关掉，需同时设 `reservedEmerging: 0`）。历史热区不限制请置为 `null`（与 `maxWarmCount` / `maxColdCount` 同语义）。
>
> **Group 新兴判定（占比口径）**：组内近 `recentHours`（默认 48h）使用过的 Relation 占比 **≥ `emergingMinRatio`（默认 `0.2`）** 才判为新兴，取代原「任意一条近期用过即算新兴」——避免大组只因 1 条被用过就贴上 `[新兴热]` 并占保底席位。`emergingMinRatio` 仅在 group 分区生效；Relation 自身按「近 `recentHours` 内被用过」判定。老库 `partition_config` 未写该字段时自动按默认 `0.2` 回退；设为 `0`（或负数，归一为 `0`）表示「只要有近期使用即算新兴」，近期 0 使用的组仍不判新兴。

**💡 向量语义兜底**：当 `--groups` 指定的 Group 路径在索引树中不存在时，自动通过向量搜索进行模糊匹配。例如输入部分名称 `"部署运维"` 可匹配到 `"部署与运维"`，`"通知渠道"` 可匹配到 `"告警系统设计/通知渠道管理"`。命中后输出带 `💡 近似匹配` 前缀的提示。

**示例：模糊 Group 路径匹配**

```bash
ki group list --scope monitor --groups "部署运维"
```

输出：
```
💡 近似匹配："部署运维" → "BK-Monitor-Wiki/部署与运维"（score: 0.89）

=== BK-Monitor-Wiki/部署与运维 ===

🔥 热门知识 (Top 5):
├── Kubernetes集群管理 (score: 0) [📥]
└── 容器化部署 (score: 0) [📥]
```

**示例：子树导航（某 Group 下有哪些子 Group）**

```bash
ki group list "项目根/监控" --scope monitor
```

输出（结构导航视角，节点带 score 与分区标签；叶子 Group 则提示无子 Group 并附自身 Relations 概要）：
```
=== 子树: 项目根/监控 ===
项目根/监控/ (score: 16.8) [热]
├── 告警中心 (score: 9.6) [新兴热]
└── 日志查询 (score: 7.2) [热]
```

**示例：查看热门索引**

```bash
ki group list --scope my-project
```

输出：
```
=== 知识索引 [scope: my-project] ===

🔥 热门索引 (Top 5):
├── 项目/API (score: 8.5) [热]
├── 项目/前端/状态管理 (score: 6.2) [热]
├── 项目/后端/数据库 (score: 4.8) [常温]
├── 项目/部署/CI-CD (score: 3.2) [常温]
└── 项目/文档/README (score: 1.5) [冷]

📊 统计信息:
- 总索引数: 15
- 热区索引: 5 (新兴热: 2, 历史热: 3)
- 常温区索引: 6
- 冷区索引: 4
- 无调用索引: 0
```

**示例：查看特定 Group 的 Relations**

```bash
ki group list --scope my-project --groups "项目/API"
```

输出：
```
=== 项目/API ===

🔥 热门知识 (Top 5):
├── 用户登录接口 (score: 8.5) [热]
├── 数据查询接口 (score: 6.2) [热]
├── 文件上传接口 (score: 4.8) [常温]
├── 权限验证接口 (score: 3.2) [常温]
└── 日志记录接口 (score: 1.5) [冷]
```

**示例：查看多个分区**

```bash
ki group list --scope my-project --mode hot,warm
```

输出：
```
=== 知识索引 [scope: my-project] ===

🔥 热门索引 (Top 5):
├── 项目/API (score: 8.5) [热]
├── 项目/前端/状态管理 (score: 6.2) [热]
├── 项目/后端/数据库 (score: 4.8) [常温]
├── 项目/部署/CI-CD (score: 3.2) [常温]
└── 项目/文档/README (score: 1.5) [冷]

📊 统计信息:
- 总索引数: 15
- 热区索引: 5 (新兴热: 2, 历史热: 3)
- 常温区索引: 6
- 冷区索引: 4
- 无调用索引: 0
```

**示例：查看完整索引树**

```bash
ki group list --scope my-project --mode full
```

输出：
```
=== 知识索引 [scope: my-project] ===

📁 完整索引树:
我的项目/ (score: 25.2) [热]
├── API/ (score: 15.5) [热]
│   ├── 用户管理/ (score: 8.5) [热]
│   ├── 数据查询/ (score: 6.2) [热]
│   └── 文件操作/ (score: 4.8) [常温]
├── 前端/ (score: 6.2) [热]
│   ├── 状态管理/ (score: 6.2) [热]
│   └── 组件库/ (score: 3.2) [常温]
└── 部署/ (score: 3.2) [常温]
    ├── CI-CD/ (score: 3.2) [常温]
    └── 监控/ (score: 1.5) [冷]

📊 统计信息:
- 总索引数: 15
- 热区索引: 5 (新兴热: 2, 历史热: 3)
- 常温区索引: 6
- 冷区索引: 4
- 无调用索引: 0
```

---

## get-module-info

按 Group + Relation 读取本地 KB 中的 Markdown 原文。支持 Relation 名称的向量语义兜底：精确名称未命中时自动尝试模糊匹配。

支持批量：`--relation` 传入逗号分隔的多个名称（**≤10 条**，须同 Group，超限报错），一次查询返回逐条 `results`（部分失败不影响其他条目）。MCP 工具 `ki_get_module_info` 用 `relations` 数组参数等价批量查询。

```bash
ki get-module-info \
  --scope <scope> --group <group> --relation <relation>[,<relation2>,...]  # 多个逗号分隔 = 批量（≤10 条）
```

**示例：读取模块原文**

```bash
ki get-module-info --scope my-project --group "项目/API" --relation "用户登录接口"
```

**示例：批量读取（逗号分隔，返回 JSON results）**

```bash
ki get-module-info --scope my-project --group "项目/API" --relation "用户登录接口,鉴权中间件"
```

**分段读取超长文档**

默认返回全文。文档很长、或调用方对单次长度有上限时，用 `--max-chars` 限定本次返回的字符数，再按返回的 `nextStart` 继续读：

```bash
# 第一次：读前 8000 字符
ki get-module-info --scope my-project --group "项目/API" --relation "用户登录接口" --max-chars 8000
# 续读：把上次返回的 nextStart.line 传给 --start-line
ki get-module-info --scope my-project --group "项目/API" --relation "用户登录接口" --max-chars 8000 --start-line 121
```

| 选项 | 说明 |
|------|------|
| `--max-chars <n>` | 本次正文的字符上限；**不传 = 返回全文**（与以前完全一致） |
| `--start-line <n>` | 起始行（1-based，默认 1）；**必须同时给 `--max-chars`**，只给起点会直接报错 |
| `--start-char <n>` | 起始行内字符偏移（默认 0）；仅当上次返回的 `nextStart.char > 0` 时才需要 |

分段时返回体额外带 `startLine` / `endLine` / `totalLines` / `truncated` / `nextStart`：

- `truncated: true` = 后面还有内容，按 `nextStart` 继续读；`truncated: false` = 已到文末；
- 分段边界落在**整行**上，返回的 JSON 始终完整可解析；
- `revision` 始终是整篇的修订号，分段读取不影响后续编辑；
- 批量（逗号分隔多个 relation）不支持 `--start-line`（传了会直接报错）；`--max-chars` 会按条数均分给每条。

输出：
```markdown
## 登录流程

用户输入账号密码后进入认证流程，服务端校验成功后返回 token。

### 接口参数

- `username`: 用户名（必填）
- `password`: 密码（必填）

### 返回结果

```json
{
  "code": 200,
  "data": {
    "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
  }
}
```
```

---

## delete-relation

只删除**单个 Relation** 及其关联数据（relations-cache + 本地 KB 原文 + wiki 源文件 + 向量 + 全文索引）。

> ⚠️ **文档级删除会先存一份进回收站**（正文 + 元数据 + 本篇引用的图片），默认保留 7 天后才彻底清除，期间可在「知识治理 → 回收站」恢复。
>
> 但两项是**物理删除、不进回收站**：wiki 源文件（`unlink`）、以及组级删除以外的分组结构。删组请用 `ki group delete`（会存组快照）。

### 文档级删除（`--group` + `--relation`，两者必填）

```bash
ki delete-relation --scope <scope> --group <group> --relation <relation>
```

删除单条 Relation。向量删除优先按 `memoryId` 精确删除，无 `memoryId` 时用向量搜索严格匹配兜底。
wiki 文件按 `<wikiSync.sourceDir>/<group>/<relation>.md` 定位；文档记有 `sourcePath` 时，还要求它与该路径指向同一个文件，否则拒绝删除（硬删无回收站，宁可删不掉也不误删同名文件）。

### 附件（图片）会怎样

删除文档**不会**连带删掉它引用的图片 —— 同一张图可能被同组其它文档共用，删了就破图。

结果里的 `assetsOrphan` 只说明「删完之后这几张图没人用了」：

```json
{ "assetsOrphan": { "count": 1, "bytes": 2048, "sample": ["images/old.png"] } }
```

真正清理请用 [`ki assets gc`](#assets)（默认 dry-run，看清清单再执行）。

### 批量删除（`--input`）

```bash
ki delete-relation --scope <scope> --input items.json
```

`items.json` 格式：`{"items":[{"group":"...","relation":"..."}]}`，逐条文档级删除并按条返回结果（单条失败不影响其余），汇总 `total` / `failed`。
`--scope` 在 strict 模式下必填（与单条模式同规则）。

### 删组请改用 `ki group delete`

```bash
ki group delete "<group>" --yes   # 缺省只预览，--yes 才执行
```

`delete-relation` **不再支持**"只传 `--group` 删整组"——会直接报错并提示改用 `ki group delete`。
组级删除只清 relations 分片 / `kb/{scope}/{group}/` / group-index 树节点 / 向量 / FTS，**不触碰 `source.dir` 下的 wiki 文件**；语义与安全约束见 [group.md](group.md)。

> **安全约束**：不可逆的破坏性操作。可通过三条通路触达：① CLI（本文档）；② MCP 工具 `ki_delete_relation` **仅支持文档级单条删除**（`relation` 必填）；③ Web 导入页的「同步清理」（`POST /api/import/prune`，**需开关开启 + 逐条勾选 + token 校验**，单次上限 500 篇，见 [mcp-http.md](mcp-http.md)）。

---

## sync-relation

把 Relation 和模块说明写入本地索引。支持单条模式和批量模式。

### 单条模式

```bash
ki sync-relation \
  -s <scope> -g <group> \
  -r <text> --module-info <markdown>
```

> **超长警告**：`--module-info` 超过 4000 字符时输出警告——**首选出路是外置成详细文档**（`ki import --source <dir>` 或 `ki-client upload`，自动切分），主条目只留结论与指向；只有内容**确实分属不同主题**时才拆成多条写入，同一主题不要拆条（拆了会变成两份互不相认的记忆，检索只命中一半）。`sync-relation` 不自动切分（保持单条关系语义）。4000 字符大约能放下「一张 25 节点左右的流程图 + 800 字说明」，再长就该外置。**CLI 走 stderr，MCP 工具 `ki_sync_relation` / `ki_bulk_sync_relation` 走返回体的 `warning` 字段**（批量时逐条各带一条），两者共用同一份文案与阈值。

> **FTS-only 模式（`--no-vector`）**：写 KB 层并把正文写入独立全文 Collection，**不调用 embedding API、不写 dense 向量**——使用 `ki search --mode fulltext` 召回；语义 hybrid 检索仍不会召回该文档。单条与批量模式均支持：
> ```bash
> # 单条非向量化
> ki sync-relation -s <scope> -g <group> -r <text> --module-info <md> --no-vector
> # 批量非向量化
> ki sync-relation -s <scope> -i batch.json --no-vector
> ```
> 单条模式返回值 `vectorStored: false` + `vectorReason` 说明；批量模式（向量化时）返回 `vectorStored: false` + 各条 `vectorReason` 说明。
>
> **MCP 工具 `ki_sync_relation` 同样支持**：入参 `vector: boolean`（默认 `true`），传 `false` 即非向量化——CLI 与 MCP 行为一致。

> **自定义标签（`--tags` / MCP `tags`）**：为**文档内容**（`module-info`）指定多个业务标签（逗号分隔）。
> **一份内容一条向量**，标签存为该向量的 `tags` 数组字段，不影响 docId。不传则不打标（`tags` 为空数组）。指定后可按 `ki search --tags <标签>` 定向召回：
> ```bash
> # 内容打 api + auth 两个标签（同一条向量）
> ki sync-relation -s <scope> -g <group> -r <text> --module-info <md> --tags "api,auth"
> ```
> - **没有保留名**：`ki-search` / `ki-relation` / `ki-path` 与 `api`、`auth` 一样是普通标签，可以自由使用
> - 返回值透出 `contentTags`（dense 与 FTS-only 两种模式均为 `[...自定义标签]`）
> - **重复同步**同一 relation 时，新标签整体覆盖旧标签（标签是数组字段，随向量一起 upsert）
> - MCP 工具 `ki_sync_relation` 同样支持入参 `tags`（逗号分隔字符串）

**示例：写入单条知识**

```bash
ki sync-relation \
  -s my-project \
  -g "项目/API" \
  -r "用户登录接口" \
  --module-info "## 登录流程\n用户输入账号密码后进入认证流程，服务端校验成功后返回 token。"
```

输出：
```json
{
  "ok": true,
  "scope": "my-project",
  "relation": "用户登录接口",
  "evicted": null,
  "vectorStored": true,
  "wikiSynced": true,
  "wikiFile": "/path/to/wiki-content/API/用户登录接口.md"
}
```

**从「只写全文索引」切回向量化**：文档此前用 `--no-vector` 写入（或导入时关掉了向量化），本次改走向量化写入时，系统会在新向量写入成功**之后**清掉旧的全文索引记录，并在输出里给出结果：

- `ftsRemoved`：本次清掉的旧全文索引条数（没有可清理的旧索引时不出现）
- `ftsCleanupFailed` / `ftsCleanupReason`：清理失败条数与原因。失败时旧记录仍登记在文档上，下次写入会重试——不会出现「元数据说干净、旧内容还能被搜到」
- 若本次向量写入没成功，旧全文索引会被**保留**（否则文档在两套索引里都不存在），此时只给 `ftsCleanupReason` 说明原因

> 为什么要清：旧全文索引里存的是上一次的正文。留着它，`ki search --mode fulltext`（以及向量服务不可用时自动降级的那次检索）会返回一段当前文档里**已经不存在**的旧文字。

**Wiki 写回**：sync-relation 写入 KB 后，会自动尝试将内容同步写回外部 Wiki 文件（Markdown 格式）。写回目录**只认** `config.yaml` 中 scope 级 `wikiSync.sourceDir`；未配置（或 `enabled: false`）时不写回。

如果 `wikiSynced` 为 `false`，输出中会包含 `wikiReason` 说明原因（如未配置 Wiki 目录、relation 含非法路径字符等）。Wiki 写回失败不阻塞主流程，仅记录警告。

> **注意**：`wikiSync.enabled: false` 会禁用**一切** Wiki 写回（含走 source 块路径的场景）。
>
> **历史补齐**：Wiki 写回是事件驱动的——只覆盖 `sync-relation` 执行之后的关系。历史关系的补齐有两条路径：
> - **自动**：写回时检测到 wiki 目标目录不存在或为空 → 自动全量补齐后写入本条（`wikiSync.autoBackfill: false` 可关闭）
> - **手动**：`ki wiki-backfill <scope>`（已存在文件跳过、不刷新时间戳；`--force` 全量覆盖）
>
> **Group / 导入同步**：开启 wikiSync 时，`ki group create` 会在 `wikiSync.sourceDir` 下创建同名目录；
> CLI `ki import`、Web 上传页与对外上传接口（`/open/v1/import/upload`）都会把本次导入成功的文档
> 按 wiki 格式写入 `<sourceDir>/<group>/<relation>.md`（已存在文件跳过、导入源在 wiki 内不自我复制；
> `ki datasource sync` 不写回）。
> 写回结果在导入 JSON 的 `wikiWriteback` 字段（`targetDir/written/skipped/failed`），失败不阻塞导入。

### 批量模式

```bash
ki sync-relation \
  -s <scope> -i <jsonFile>
```

**示例：批量写入**

```bash
ki sync-relation -s my-project -i batch-input.json
```

**批量模式默认向量化**（`--no-vector` 关闭）：一次 embedding HTTP + 一次向量批量写入，取代多次单条调用的 N 次独立 embedding + N 次串行写入，性能显著提升。

> ⚠️ **行为变更（breaking）**：旧版 `sync-relation --input` 的参数虽叫 `vector=true`，但**实际只写 KB 层**（不产生向量与 `memoryId`）。新版批量模式默认真正向量化——存量调用方若依赖旧的「仅 KB」行为，需显式加 `--no-vector` 保持原语义。

> **批量写入策略**：虽然一次可传大量 `items`，但一次性组织大量文档数据耗时、占上下文、易出错。推荐**分批调用，每批 ≤5 条**（分多次 `--input` 文件调用）。服务端每次仍是批量 embed + 批量写入，总耗时几乎不变，但组织成本更低、单批失败只重试该批。

`batch-input.json` 格式：
```json
{
  "items": [
    {
      "group": "项目/API",
      "relation": "用户登录接口",
      "module_info": "## 登录流程\n用户输入账号密码后进入认证流程...",
      "tags": "api,auth"
    },
    {
      "group": "项目/API",
      "relation": "数据查询接口",
      "module_info": "## 查询流程\n支持分页查询和条件筛选..."
    }
  ]
}
```

> - `tags` 可选：文档内容自定义标签（逗号分隔多个，行为同单条模式 `--tags`；不传则不打标）
> - 各条目的 `group` 会做路径自动补全（对齐单条模式的 `resolveGroupPath` 逻辑）
> - 单条写入异常不中断整个批量（该条标记 `skipped` + 计入 `failed`，其余继续）

输出：
```json
{
  "ok": true,
  "results": [
    {
      "group": "项目/API",
      "relation": "用户登录接口",
      "evicted": null,
      "contentTags": ["api", "auth"],
      "vectorStored": true,
      "wikiSynced": true
    },
    {
      "group": "项目/API",
      "relation": "数据查询接口",
      "evicted": null,
      "contentTags": [],
      "vectorStored": true,
      "wikiSynced": true
    }
  ],
  "total": 2,
  "succeeded": 2,
  "failed": 0,
  "skipped": 0,
  "vectorStored": true
}
```

## store

只写向量层的单条文本存储（不写 relations-cache 与本地 KB）。

```bash
ki store "待向量化文本" [-s <scope>] [--tags t1,t2]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `<text>`（位置） | 待向量化文本；`--text` 保留兼容 | 必填 |
| `-s, --scope` | 项目隔离标识 | `default` |
| `--tags` | 标签（逗号分隔） | 不传则不打标 |

> 只写向量层意味着没有 relation 归属，会产生「搜得到但列表里没有」的孤立向量。持久化知识请用 `sync-relation`。

## bulk-store

批量写向量层，参数从 JSON 文件读取。

```bash
ki bulk-store -s <scope> -i batch.json
```

## mcp

启动 MCP (Model Context Protocol) Server，向 AI Agent 暴露知识索引能力。支持两种传输：

- **stdio（默认）**：每个客户端各自拉起一个子进程，适合单机单 IDE。
- **HTTP 共享单例（`--http`）**：以单进程 HTTP 服务运行，作为向量库唯一持锁者，多个 IDE（本地/远程）经 URL 共享同一进程，从根本上消除多进程锁冲突。详见 [MCP HTTP 共享单例模式](./mcp-http.md)。

```bash
ki mcp                                  # stdio 模式（默认，启动时经多实例冲突守卫）
ki mcp --http                           # HTTP 模式，默认绑定 127.0.0.1:7423（回环，本机免登录，开箱即用）
ki mcp token generate --scope team-a    # 生成授权 Token（必须指定 scope：单个/逗号分隔多个/all）
ki mcp token generate --scope team-a --read-only  # 生成只读 Token（看不到也调不动写工具）
ki mcp token list                       # 列出所有 Token（含明文、授权 scope、访问模式）
ki mcp token update <id> --scope all    # 修改指定 Token 的授权 scope
ki mcp token update <id> --read-only    # 只切访问模式，不动授权 scope（--read-write 切回读写）
ki mcp token delete <id>                # 删除指定 Token（立即失效）
ki mcp token adopt                       # 把旧版无归属 Token 迁移给唯一启用管理员
ki mcp token -h                         # 查看 token 子命令与参数说明
ki mcp --http --host 0.0.0.0            # 对外监听（远程/跨机共享），鉴权基于多 Token 存储
ki mcp --http --web                     # HTTP 模式 + 可视化前端页面（浏览器访问 http://127.0.0.1:7423/）
ki mcp --http --daemon                  # HTTP 模式后台常驻运行（-d 同义，脱离终端；--web 组合同样生效）
ki mcp restart                          # 重启 HTTP 单例（仅 HTTP 模式，后台常驻；幂等）
ki mcp status                           # 只读查看 HTTP 单例运行状态（跳过预检）
ki mcp stop                             # 一键关闭本机所有 ki mcp 实例（stdio + HTTP）并清理残留 lock
```

stdio 模式无需任何参数，启动后通过 JSON-RPC 协议与 AI Agent 通信，并桥接到本机 daemon。

> **启动守卫（stdio 与 HTTP）**：HTTP daemon 启动前执行预检并成为唯一 zvec owner；stdio 只连接/桥接对应 daemon，缺失时自动拉起，不直接打开 Collection。多个 CLI、stdio 和 HTTP 请求进入同一 daemon 调度器；配置指纹或协议不匹配时 fail-loud。详见 [MCP HTTP 共享单例模式](./mcp-http.md)。

### HTTP 模式参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--http` | — | 启用 Streamable HTTP 传输（不传则走 stdio） |
| `--host <h>` | `127.0.0.1` | 监听/对外地址。`127.0.0.1` 或具体 IP：既绑定也当对外地址；**域名**（`www.example.com`）：绑定 `0.0.0.0` 并把域名当作唯一对外身份，只接受以该域名访问（其他 Host 默认 403 `Forbidden`，可用 `mcp.http.hostReject: drop` 改为直接断连），文档链接也用它；`0.0.0.0`/`localhost`：只监听、不生成文档链接。默认回环下本机免登录；非回环（含域名）启动时需已有 Token 或至少一个启用账号 |
| `--port <n>` | `7423` | 监听端口（1-65535） |
| `--token <t>` | — | 全权临时 Token（进程级，优先级高于多 Token 存储，也可用环境变量 `KI_MCP_TOKEN`）。非回环绑定时 Token 与 Web 账号至少存在一个；MCP 远程客户端仍需 Token |
| `--allowed-hosts <a,b>` | — | 开启 DNS rebinding 保护并限定允许的 Host 头（逗号分隔） |
| `--no-local-admin` | — | 关闭本机回环免登录（本机访问也需登录）；等价于配置 `mcp.http.localAdmin: false` |
| `--web` | — | HTTP 模式下同时提供可视化前端静态页面（`web/dist`，浏览器访问 `http://<host>:<port>/`）；未找到构建产物时提示但不阻塞 MCP 启动。含 `/api/*` 扩展路由（`/api/health`、`/api/search-config`、`/api/doc/list`、`/api/import/*`），详见 [MCP HTTP 共享单例模式](./mcp-http.md) |
| `--no-web` | — | 显式关闭前端页面（`--web` 的反义）。主要用于 `restart` 时覆盖上次 `--web` 的自动延续；与 `--web` 同时出现时 `--no-web` 优先 |
| `--no-upload-api` | — | 关闭第三方程序上传接口（`/open/v1/import/*` 返回 404）。Web 页面、`/mcp` 工具、`/healthz` 不受影响；也可用配置 `mcp.http.uploadApi: false` |
| `--upload-api` | — | 显式开启上传接口（`--no-upload-api` 的反义）。用于 `restart` 时覆盖上次的关闭状态；两者同时出现时 `--no-upload-api` 优先 |
| `--daemon` / `-d` | — | **仅 HTTP 模式**：后台常驻运行，脱离终端/父进程组，SSH 断开后服务仍存活（`--web` 组合同样生效）；不带 `--http` 时报错（`MCP_DAEMON_REQUIRES_HTTP`） |

> **子命令 `ki mcp status`**（可带 `--host` / `--port` 覆盖探测目标）：只读诊断——探活 `/healthz` 并读取当前身份的 `~/.ki/mcp-http-<fingerprint>.lock`，输出 JSON 状态（含多 Token 存储数量 `managedTokens.count`；不启动服务、跳过预检）。旧写法 `ki mcp --status` 仍可用但会提示改用子命令形式。

### 关闭实例（`ki mcp stop`）

按 lock 文件 + healthz 探活定位本机所有 ki mcp 服务进程（stdio 与 HTTP），先 SIGTERM 优雅退出、超时 SIGKILL 兜底，最后清理残留 lock，输出 JSON 报告。直接对真正的服务进程发信号，避免手动 kill 顶层壳时留下持锁孤儿进程的多层进程链问题；杀前校验 `/proc/<pid>/cmdline` 防止 pid 复用误杀无辜进程。

> 若被关闭的 stdio 实例由 IDE 以 command 型配置拉起，IDE 可能自动重启它；stdio 会在 daemon 恢复后重新桥接，无需迁移为 URL 型接入。

> 查看该子命令自己的参数：`ki mcp stop -h`。

### 重启实例（`ki mcp restart`）

仅 HTTP 模式：一键重启 HTTP 单例，语义 = 关闭现有实例 + 以守护进程方式后台常驻重启。`host`/`port` 解析优先级为 CLI 参数 > lock 文件（上次运行值）> 配置文件 > 默认值；其余参数（`--token`/`--allowed-hosts`/`--web`/`--no-web`/`--upload-api`/`--no-upload-api`）透传给重启后的进程。上次以 `--web` 启动时重启自动延续 `--web`（lock 记录），可用 `--no-web` 显式关闭。无运行实例时等价于直接启动（幂等）。输出 JSON 报告（`target`/`stopped`/`cleanedLocks`）。

参数清单与错误码请直接看 `ki mcp restart -h`（每个子命令都有独立帮助：`restart` / `status` / `stop` / `token`）。详见 [MCP HTTP 共享单例模式](./mcp-http.md)。

### 多 Token 子命令（scope 授权）

| 命令 | 说明 |
|------|------|
| `ki mcp token generate --scope <scope> [--label <name>] [--read-only]` | 生成强随机 Token（32 字节熵）+ 短 ID，落盘到 `~/.ki/mcp-tokens.json`（0600）。**必须显式指定 `--scope`**（单个 / 逗号分隔多个 / `all` 表示全部），缺省报错（`MCP_TOKEN_SCOPE_REQUIRED`）；`--label` 设置展示名；`--read-only` 生成只读 Token。CLI 创建的 Token 默认归属唯一管理员 |
| `ki mcp token list` | 列出所有 Token（含短 ID、名称、归属、创建者、明文、授权 scope、访问模式、创建时间） |
| `ki mcp token update <id> [--scope <scope>] [--read-only\|--read-write]` | 改授权 scope / 切换访问模式，两项至少给一个（否则 `MCP_TOKEN_UPDATE_NOTHING_TO_DO`）；可只改其中一项；id 不存在报错（`TOKEN_NOT_FOUND`） |
| `ki mcp token delete <id>` | 按短 ID 删除 Token，立即失效；id 不存在报错（`TOKEN_NOT_FOUND`） |
| `ki mcp token adopt [--owner <admin>] [--id <tokenId>]` | 把旧版本**无归属**（无 `ownerId`）的 Token 显式迁移给管理员；`--owner` 可用用户名或 id，缺省为唯一启用中的 admin（无 admin 记录时为 local-admin）；`--id` 只迁移一个。已归属 Token 不会被改动（`TOKEN_ALREADY_OWNED`）；迁移前旧 Token 仍可正常鉴权 |

> **帮助**：`ki mcp token -h`（或 `--help`）列出全部子命令与可用参数，不启动服务、不读写 Token 存储。
>
> **并发写入**：Token 创建/更新/删除/归属迁移使用 `~/.ki/mcp-tokens.json.lock` 文件锁串行化；锁等待超过 5 秒返回 `MCP_TOKEN_LOCKED`，异常退出后 30 秒可自动恢复 stale 锁。纯读取不加锁。

> **只读 Token**：远程 MCP 客户端连上后只看到 6 个读工具（写工具不出现在 `tools/list`），且即使构造 `tools/call` 调用写工具也会被 `403 TOKEN_READONLY` 拒绝；会话还会通过 MCP `instructions` 告知 AI「当前为只读」。改动对所有新请求立即生效，但已连接的客户端需重连才会刷新工具列表。只读同时约束 `/mcp`、`/api/*` 写接口与 `/open/v1` 写接口（`/api` 写接口返回 `403 TOKEN_READONLY`，chat 里的写工具也不可见）；读取与检索不受影响，但**发起 AI 追问**会被拒绝（`403 TOKEN_MODEL_FORBIDDEN`，与 `/mcp` 的 `ki_ask` 同口径），查看历史追问记录与停止追问仍可用。语义细节与已知边界见 [MCP HTTP 共享单例模式](./mcp-http.md#只读-token动作维度)。

> **默认回环（secure by default）**：`ki mcp --http` 默认绑定 `127.0.0.1`，无网络暴露面、开箱即用，覆盖本机多 IDE 共享；需远程/跨机共享时才显式 `--host 0.0.0.0` 主动开启（配合多 Token 存储、`--token` 全权临时 Token 或 `ki user` 创建 Web 账号）。
>
> **条件鉴权 + scope 越权校验**：绑定回环地址时本机免登录（`--no-local-admin` 可关闭）；绑定非回环地址（`0.0.0.0`/外网 IP）时，启动需有 Bearer Token 或至少一个启用的 Web 账号。MCP 请求须携带 `Authorization: Bearer <token>`，按 Token 明文在存储中匹配（常量时间比较）得到授权 scope 集合，再校验请求（MCP `tools/call` 的 `scope` 参数 / `/api/*` 的 scope）是否在授权内，越权返回 403；只读 Token 调用 `/api` 写接口另行返回 `403` + `TOKEN_READONLY`。Token 来源：`--token`/`KI_MCP_TOKEN`（全权临时）优先于多 Token 存储 `~/.ki/mcp-tokens.json`，**绝不写入配置文件**。Web 账号与 Token 相互独立，账号只用于页面登录。
>
> **幂等单例**：`ki mcp --http` 启动时先探活 `GET /healthz`（在启动预检之前），若目标地址已有健康的 kisearch 实例则复用并退出——即使当前 shell 环境不完整（如缺 embedding Key）也能正常复用，重复运行在任何环境下都安全。运行中写 `~/.ki/mcp-http-<fingerprint>.lock`（记录 pid/host/port）供排查。
>
> **状态自查**：`ki mcp status` 组合 `/healthz` 探活与 lock 文件，输出 `{ ok, running, target, healthz, lock, stdioInstances, managedTokens, hint }` JSON（`stdioInstances` 为存活 stdio 实例列表、`managedTokens.count` 为多 Token 存储数量），用于确认实例全貌（HTTP 单例与多个 stdio 实例）；详见 [MCP HTTP 共享单例模式](./mcp-http.md)。

### 暴露的 MCP 工具

| 工具名 | 类型 | 功能 | 对应 CLI 命令 |
|--------|------|------|--------------|
| `ki_group_list` | 读 | 查询 Group 树 + Relations 分区 | `ki group list` |
| `ki_get_module_info` | 读 | 读取本地 KB Markdown 内容 | `get-module-info` |
| `ki_scope_list` | 读 | 列出所有 scope（KB + 向量两层并集） | `scope list` |
| `ki_tag_list` | 读 | 列出指定 scope 下用过的 tag（含文档数） | `tag list` |
| `ki_search` | 读 | 检索（默认 hybrid；支持 `mode=fulltext` 仅全文且不调用 embedding，输出 group/relation 定位字段） | `search` |
| `ki_ask` | 问答 | 让 ki 用自己的模型 + 指定知识库回答一个问题：内部自动多轮检索再合成，返回答案与来源。默认每次独立；要追问把上一次返回的 `contextId` 作为 `context_id` 传回（10 分钟**滑动** TTL，≤20 条 / 60K 字符；短会话 `ka-*` 不进 web 会话列表）。可选 `background` 交代简短前提（≤2000 字符，只对本轮生效、**不落盘**）。耗时通常 5~30 秒，超 45 秒返回部分答案（`truncated=true`） | 仅 MCP |
| `ki_group_create` | 写 | 创建 Group 节点 | `ki group create` |
| `ki_sync_relation` | 写 | 写入单条 Relation + 模块说明（可非向量化） | `sync-relation` |
| `ki_edit_relation` | 写 | 对已有大 Relation 多轮局部修改，完成后一次性更新索引 | 仅 MCP |
| `ki_bulk_sync_relation` | 写 | 批量写入 Relation + 模块说明（一次 embed + 一次向量写入，比多次并发调用快 N 倍） | `sync-relation --input` |
| `ki_store` | 写 | 向量化存储单条知识 | `store` |
| `ki_bulk_store` | 写 | 批量向量化存储知识 | `bulk-store` |
| `ki_delete_relation` | 写 | 删除 Relation（cache + KB + wiki + 向量四层清理） | `delete-relation` |

> **安全约束**：MCP 工具集不含 scope / doc 级破坏性操作（无 `scope delete` / `doc delete` 等价物）；仅 `ki_delete_relation` 可按 Group + Relation 删除单条知识条目。

### MCP 客户端配置

**stdio 模式**——在 MCP 客户端配置文件（如 `~/.qoder/shared_client/mcp.json`）中添加：

```json
{
  "mcpServers": {
    "ki": {
      "command": "ki",
      "args": ["mcp"]
    }
  }
}
```

**HTTP 共享单例模式**——先在服务器上手动跑一次 `ki mcp --http`（幂等），各 IDE 用 URL 型条目接入：

```json
{
  "mcpServers": {
    "ki": {
      "url": "http://<host>:7423/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

> 绑定回环地址（仅本机）时本机免登录，可省略 `headers`；可用 `--no-local-admin` 关闭本机免登录。完整说明见 [MCP HTTP 共享单例模式](./mcp-http.md)。

### 工具参数说明

#### `ki_group_list`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `scope` | string | 是 | — | 项目隔离标识 |
| `groups` | string | 否 | — | 逗号分隔的 Group 路径（支持模糊匹配） |
| `hot_count` | number | 否 | 5 | 热门展示个数 |
| `depth` | number | 否 | 4 | 索引层级深度（1-10） |
| `mode` | string | 否 | `hot` | 展示分区：hot/warm/cold/emerging/unused/full |

#### `ki_get_module_info`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `scope` | string | 是 | 项目隔离标识 |
| `group` | string | 是 | Group 路径（支持模糊匹配） |
| `relation` | string | 二选一 | Relation 名称（单条查询） |
| `relations` | string[] | 二选一 | 同 Group 下批量查询（**≤10 条**，超限报错）；逐条返回 `results`（含 `matchedRelation` 近似命中名），部分失败不影响其他条目；Group 解析与 localKB 读取只做一次 |
| `start_line` | number | 否 | 分段读取的起始行（1-based，默认 1）；与 `relations` 互斥，同时传会报错 |
| `start_char` | number | 否 | 起始行内字符偏移（默认 0）；仅当上次返回的 `nextStart.char > 0` 时需要 |
| `max_chars` | number | 否 | 本次正文的字符上限；**不传 = 返回全文**。批量时该上限按条数均分给每条 |

单条查询成功时还返回 `revision`（正文 SHA-256）与 `totalLines`，供 `ki_edit_relation` 进行多轮行号编辑。

传了 `max_chars` 时返回体额外带 `startLine` / `endLine` / `truncated` / `nextStart`：`truncated: true` 表示后面还有内容，按 `nextStart`（`line` + `char`）继续读；分段边界落在整行上，返回的 JSON 始终完整可解析。`revision` 始终是整篇的修订号，分段读取不影响后续编辑。

> AI 对话内的调用**默认自动分段**：工具会按本轮「工具返回上限」自动取窗口，不再出现「返回被截断、JSON 不闭合且无法续读」的情况。

#### `ki_sync_relation`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `scope` | string | 是 | 项目隔离标识 |
| `group` | string | 是 | Group 路径（支持 / 层级嵌套） |
| `relation` | string | 是 | Relation 名称 |
| `module_info` | string | 是 | 本地 KB Markdown 内容 |
| `vector` | boolean | 否 | 是否写入向量层（默认 `true`；`false` = 非向量化，仅写 KB 层，无 memoryId、不可被 `ki_search` 召回） |
| `tags` | string | 否 | 文档内容自定义标签（逗号分隔多个，如 `"api,auth"`；不传则不打标） |

#### `ki_edit_relation`

适合修改已有**大 Relation**；短文档直接用 `ki_sync_relation` 提交完整正文更简单。草稿与正式 KB、Wiki、dense 向量和 FTS-only 全文索引隔离；只有 `finish` 才对最终正文建索引并清理旧 ID。行号从 1 开始，`end_line` 包含在修改范围内。wiki 写回时以该正文整文件覆盖回写目标，不生成也不改动任何 frontmatter。

1. 调用 `ki_get_module_info` 取得正式正文和 `revision`。
2. 首次 `edit` 传 `scope`、精确 `group`、`relation`、`expected_revision` 与非空 `edits`；返回 `editId` 和草稿 `revision`。每项修改包含 `start_line`、`end_line`、`new_text`，同批区域必须互不重叠，均按本次调用前的同一草稿行号定位。`new_text` 为空字符串表示删除该行区间。
3. 后续 `edit` 传 `edit_id` 与最新草稿 `expected_revision`；`view` 可用可选的 `start_line` / `end_line` 查看局部正文。版本冲突、越界或重叠时，整次修改不生效。
4. 最终调用 `finish`，传 `edit_id`、最新 `expected_revision` 和调用方生成的 `request_id`。工具立即返回 `queued`；用 `view` 查询 `running`、`published` 或 `failed`。失败后沿用同一 `request_id` 重试，已发布但旧索引清理失败时只重试清理。未开始发布的草稿可用 `cancel` 放弃。

`finish` 会沿用文档原有的 dense 或 FTS-only 模式；导入文档保持 chunk、标签及原文行号定位。`view` 返回 `wikiSynced` / `wikiReason` 以报告可选 Wiki 写回状态。

#### `ki_bulk_sync_relation`

批量写入多条 Relation（一次 embedding + 一次向量写入，比多次并发调用 `ki_sync_relation` 快 N 倍）。适合一次沉淀多条知识时使用。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `scope` | string | 否 | 项目隔离标识（省略则用 `default`；strict 模式下必须传且须在白名单内） |
| `items` | array | 是 | 批量条目（**单次最多 50 条**，超出请分批调用），每项含 `group`（Group 路径）、`relation`（Relation 名称）、`module_info`（KB Markdown）、`tags`（可选，自定义标签，逗号分隔） |
| `vector` | boolean | 否 | 是否写入向量层（默认 `true`；`false` = 非向量化，仅写 KB 层） |

> 返回：`{ ok, scope, total, succeeded, failed, skipped, results: [{ group, relation, evicted, contentTags, vectorStored, vectorReason?, ftsRemoved?, ftsCleanupFailed?, ftsCleanupReason?, wikiSynced?, wikiFile?, wikiReason?, skipped?, skipReason? }], vectorStored, hints? }`
> - `results[].vectorStored`（逐条）：该条**内容向量是否成功写入**（成功即可被 `ki_search` 召回；配合 `vectorReason` 感知不完整）
> - `vectorStored`（顶层）：**所有需向量化的条目全部完整写入成功**才为 `true`；任一条失败（含部分 tag 失败）即为 `false`。⚠️ 注意：顶层与逐条粒度不同——顶层 `false` 不代表每条都失败，需结合 `results[].vectorStored`/`vectorReason` 定位
> - `results[].ftsRemoved` / `results[].ftsCleanupFailed` / `results[].ftsCleanupReason`（可选）：该条从「只写全文索引」切到向量化时清掉的旧全文索引条数 / 清理失败条数 / 失败原因，语义与单条模式同名字段一致
> - `hints`（可选）：Group 路径解析提示（自动补全 / 多候选歧义 / 未匹配），供调用方感知路径是否精确命中

#### `ki_group_create`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `scope` | string | 是 | 项目隔离标识 |
| `name` | string | 是 | 新节点名称（不能包含 /） |
| `parent` | string | 否 | 父节点路径（省略则挂在根层） |

#### `ki_scope_list`

无参数，返回所有 scope 及顶层 Group。

#### `ki_scope_list`

无参数，返回所有 scope（KB 目录层 + 向量语义层并集），标注每个 scope 存在于哪层、是否已在配置注册。

#### `ki_tag_list`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `scope` | string | 否 | `default` | 项目隔离标识（省略则用 default） |

#### `ki_search`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `scope` | string | 否 | `default` | 项目隔离标识（省略则用 default；strict 模式下必须传且须在白名单内） |
| `query` | string | 是 | — | 自然语言查询文本 |
| `limit` | number | 否 | 10 | 返回条数上限（整次检索最多返回的文档数；未传 `tags` 时内部按 tag 取候选，最终仍按该值截断） |
| `threshold` | number | 否 | — | 相似度阈值（0-1，过滤低分命中） |
| `tags` | string | 否 | — | 过滤标签（不传则搜索全部；多个用逗号分隔，OR 组合） |
| `timeout` | number | 否 | 配置值 / 3 | 查询 embedding 等待超时（秒，范围 `0.001-60`）；超时后降级为关键词检索 |
| `mode` | `hybrid \| fulltext` | 否 | `hybrid` | `fulltext` 只查询全文索引，不调用 embedding；`hybrid` 为语义 + BM25 混合检索 |

#### `ki_store`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `scope` | string | 否 | `default` | 项目隔离标识（省略则用 default；strict 模式下必须传且须在白名单内） |
| `text` | string | 是 | — | 待向量化文本 |
| `tags` | string | 否 | 无 | 逗号分隔 tags（不传则不打标） |

#### `ki_bulk_store`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `scope` | string | 否 | `default` | 项目隔离标识（省略则用 default；strict 模式下必须传且须在白名单内） |
| `input` | string | 是 | — | 批量数据 JSON 文件路径（数组：`[{ "text": "...", "tags": "..." }]`） |

#### `ki_delete_relation`

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `scope` | string | 否 | `default` | 项目隔离标识（省略则用 default；strict 模式下必须传且须在白名单内） |
| `group` | string | 是 | — | Group 路径（支持模糊匹配） |
| `relation` | string | 是 | — | Relation 名称（精确匹配） |

---

## config

配置管理命令，用于生成和管理 ki 配置文件。

### `init` 子命令

生成配置文件模板到 `~/.ki/config.yaml`（YAML 格式，含注释），并同时创建 `dataDir` / `backupDir` / `vectorDir` 目录。

```bash
ki config init [--dir <path>] [--force]
```

| 参数 | 说明 |
|------|------|
| `--dir <path>` | 目标目录，默认 `$HOME` |
| `--force` | 强制覆盖已有的配置文件 |

**示例：生成配置文件**

```bash
ki config init
```

输出：
```json
{
  "ok": true,
  "action": "config_init",
  "configPath": "/Users/me/.ki/config.yaml",
  "existed": false,
  "createdDirs": ["/Users/me/.ki/kb", "/Users/me/.ki/backup", "/Users/me/.ki/vector"],
  "message": "配置文件已生成（YAML）：/Users/me/.ki/config.yaml\n请根据实际需要修改 dataDir / vectorDir / embedding / scopes 字段。\napiKey 为必填：可在 embedding.apiKey 中写明文，或用 ${VAR_NAME} 引用环境变量（不做隐式回退）。\nAPI 密钥获取：https://platform.qianwenai.com/home/api-keys"
}
```

**配置文件结构（YAML）**：

```yaml
dataDir: $HOME/.ki/kb       # KB 源数据目录
backupDir: $HOME/.ki/backup  # 备份目录
vectorDir: $HOME/.ki/vector  # zvec collection 根目录（每个 scope 使用独立 Collection）

vector:
  maxOpenCollections: 8      # daemon 同时保留的 Collection handle 上限（LRU）

embedding:                    # Embedding 提供方（实现恒为 OpenAI 兼容客户端，实际厂商由 baseURL 决定）
  provider: dashscope         # 自由文本，仅用于错误文案展示（不校验、不切换实现）
  baseURL: https://maas.qianwenaiapi.com/compatible-mode/v1  # 必须指向 OpenAI 兼容端点（/embeddings 协议），换厂商只改这里
  model: qwen3.7-text-embedding-flash
  dimension: 1024             # 向量维度（必须与建库时一致；存量 4096 维库请显式保留 4096 或重建向量）
  apiKey: ${DASHSCOPE_API_KEY}  # 必填：明文 sk-xxx 或 ${VAR_NAME} 引用环境变量；密钥获取：https://platform.qianwenai.com/home/api-keys
  queryTimeoutMs: 3000        # 查询 embedding 超时（ms）；timeout 参数可按请求覆盖，范围 1-60000
  scheduler:
    batchSize: 16             # 每次逻辑 provider 调用的文本数（单批约 18 万字符 ≈10s）
    maxConcurrency: 25        # 单任务并发；出现 429/超时优先下调
    maxGlobalConcurrency: 25  # daemon 全局逻辑调用槽（含重试/退避），必须 ≥ maxConcurrency
    maxPrefetchBatches: 25    # 省略时自动跟随 maxConcurrency
    maxBufferedVectorBytes: 67108864
    globalBufferedVectorBytes: 134217728
    consecutiveFailureThreshold: 3  # 熔断：连续 3 次 provider 调用失败后停止剩余批次（认证/维度/配置类错误首次即停）

scopeMode: default            # default: 自动创建 scope；strict: 必须显式注册

scopes:
  # 默认 scope：`ki config init` 自动生成，留空（{}）即数据落在 dataDir/default（ki doctor 会检查此项）
  default: {}
  # 自定义 scope（可选，按需添加）；kbDir 会在其下自动创建 kb/{scope} 子目录
  my-project:
    kbDir: /data/special-kb              # 实际数据在 /data/special-kb/kb/my-project
    wikiSync:
      enabled: true
      sourceDir: /path/to/wiki-content
```

**字段说明**：

| 字段 | 层级 | 说明 |
|------|------|------|
| `dataDir` | 顶级 | 全局默认数据存储目录，各 scope 数据默认放在 `dataDir/{scope}/` 下 |
| `backupDir` | 顶级 | 备份快照存储目录 |
| `vectorDir` | 顶级 | zvec 向量库目录，每个 scope 使用 `collections/<scope>` 独立 Collection（独立，不进备份） |
| `vector.maxOpenCollections` | `vector` | daemon 同时保留的 Collection handle 上限；达到上限后释放空闲 LRU 句柄，默认 8 |
| `embedding.provider` | 顶级 | **自由文本、不做校验**（如 `dashscope` / `siliconflow` / `openai-compatible`）：仅作为错误文案里的显示名，不切换实现（实现恒为 OpenAI 兼容客户端） |
| `embedding.baseURL` | 顶级 | **必须指向 OpenAI 兼容端点**（`/embeddings` 协议）；默认 `https://maas.qianwenaiapi.com/compatible-mode/v1`，实际厂商由它决定，换厂商只改此处 |
| `embedding.model` | 顶级 | 模型名称，默认 `qwen3.7-text-embedding-flash` |
| `embedding.dimension` | 顶级 | 向量维度，默认 `1024`，必须与建库时一致；**存量 4096 维库请显式保留 `4096` 或重建向量** |
| `embedding.apiKey` | 顶级 | API 密钥（**必填**）：支持明文（`sk-xxx`）或环境变量引用（`${VAR_NAME}`，变量名自定义）；不做任何隐式回退 |
| `embedding.queryTimeoutMs` | 顶级 | 查询 embedding 超时（ms），默认 3000，范围 1-60000；CLI/MCP/Web 可用 `timeout` 按请求覆盖 |
| `embedding.scheduler` | 顶级 | import/restore/rebuild 的有界 Embedding 并发与向量缓冲背压；默认批大小 16、单任务并发 25、daemon 全局 25、单请求超时 60s、**熔断阈值 `consecutiveFailureThreshold: 3`**（连续 3 次 provider 调用失败才停止剩余批次；认证/维度/配置类错误首次即停） |
| `scopeMode` | 顶级 | `default`：未传 `--scope` 静默落 default，任意 scope 自动创建；`strict`：必须显式传入已注册 scope |
| `scopes.default` | scope | 默认 scope，由 `ki config init` 自动生成（空对象 `{}`）；未传 `--scope` 时使用，数据落在 `dataDir/default`，`ki doctor` 会检查其是否存在 |
| `scopes.<scope>.kbDir` | scope | 覆盖该 scope 的 KB 基础目录，实际数据存于 `kbDir/kb/{scope}`（自动嵌套子目录，避免污染源目录）；未配置时回退到 `dataDir/{scope}` |
| `scopes.<scope>.wikiSync.enabled` | scope | 是否启用 Wiki 写回（默认 `true`） |
| `scopes.<scope>.wikiSync.sourceDir` | scope | Wiki 写回目标目录（**必须绝对路径**；`~`/`$HOME` 前缀可用，相对路径加载即报 `CONFIG_FIELD_INVALID`） |

> `apiKey` 是向量化功能的必需项，写在配置文件 `embedding.apiKey`：可直接写明文密钥，或用 `${VAR_NAME}` 引用任意同名环境变量（推荐，避免明文入库）。系统**不做任何隐式回退**（不会回退到固定的厂商密钥变量，如 `SILICONFLOW_API_KEY`），以免在非该厂商的 `baseURL` 下误用密钥。默认配置示例用 `apiKey: ${DASHSCOPE_API_KEY}`；密钥获取地址：<https://platform.qianwenai.com/home/api-keys>。缺少 key 时 MCP 仍会启动并提示警告；`ki doctor` 仍报告配置失败，向量化导入会报错，`sync-relation` 会返回 `vectorStored:false` 和 `vectorReason`。
>
> ⚠️ **向后不兼容变更**：旧版仅靠环境变量 `SILICONFLOW_API_KEY`（未写 `embedding.apiKey`）的配置，升级后需在配置文件显式声明 `apiKey`。

**配置优先级**：
1. `--config <path>` 命令行参数（按扩展名判定 YAML / JSON 解析器）
2. `$HOME/.ki/config.yaml` → `config.yml` → `config.json`
3. 内置默认值

**路径展开规则**：
- `$HOME` → `process.env.HOME`
- `~` → 同 `$HOME`
- 相对路径 → 相对于配置文件所在目录

---

## doctor

配置诊断命令，一次性只读检查 ki 运行环境是否就绪，输出 ✅/⚠️/❌ 分级报告。

```bash
ki doctor
```

**检查项**（约 12 项）：

| 检查项 | 说明 |
|--------|------|
| 配置文件 | 是否成功加载配置文件（`_configPath`）；加载成功即代表语法 + 字段名/类型/取值均已通过校验 |
| 配置字段 | 字段级 ⚠️ 告警（废弃的 `scopes.<scope>.sourceDir`、YAML 裸写导致的 null scope 条目） |
| dataDir / backupDir / vectorDir | 目录是否存在且可写 |
| API 密钥 | 配置 `embedding.apiKey`（明文或 `${VAR_NAME}` 引用）是否已解析出密钥 |
| 连通性 / 密钥有效性 / 向量维度 | 发起一次 embedding 探测（8s 超时、重试 1 次），映射为端点连通性、密钥有效性、维度匹配三项 |
| zvec collection | `vectorDir` 是否已初始化 |
| scopes.default | 是否配置了默认 scope |

**退出码**：存在 ❌ 失败项时退出码为 `1`，否则为 `0`（便于 CI / 脚本判定）。

> 字段校验失败（`CONFIG_FIELD_INVALID`）时报告不会输出，而是直接打印错误清单并以退出码 `1` 结束；错误项内已含字段路径与相近字段建议，修正后重跑即可。

> `ki mcp` 在启动前会自动执行健康检查，报告写入 stderr（不污染 stdio 协议）；**embedding 侧的任何失败都按 ⚠️ 警告处理并继续启动，没有例外**：网络/超时/5xx/429、未配置 `embedding.apiKey`、密钥无效（401/403）、402 账户欠费、模型不存在等其它 4xx、实测维度与 `embedding.dimension` 不符，以及 `apiKey`/`baseURL` 构造期校验失败。理由：它们只意味着「向量不可用」，而全文检索、浏览、FTS-only 导入与前端三页面的降级保护都不依赖 embedding，拒绝启动会让「向量暂缺」变成整个产品不可用。真正拒绝启动的只有本地硬失败（配置文件语法/字段校验失败、目录不存在/不可写、flock 冲突等）。`ki doctor` 保持严格诊断语义，上述 embedding 项仍以 ❌ 退出码 1 报告。

---

## log

任务运行诊断（**只读**）：按任务 ID 查看某次失败到底为什么失败。

```bash
ki log <taskId>                                  # 主形态（元信息 + 运行日志正文）
ki log --id <taskId>                             # 等价；也接受 ki log -id <taskId>
ki log --scope my-project --failed                # 某知识库最近的失败任务
ki log                                            # 最近 10 个任务
ki log <taskId> --tail 50                         # 只看最后 50 行
ki log <taskId> --full                            # 看全部行（上限 10000）
ki log <taskId> --path                            # 只打印日志文件路径（可管道）
ki log <taskId> --json                            # 脚本消费
```

**任务 ID 从哪里来**：Web 端任务详情底部「任务 ID」（`任务 ID：46aa5f08-…`），或任务列表中的短 ID 前缀（8 位即可定位）。

**输出内容**：操作 / 知识库 / 来源 / 状态 / **阶段** / 创建与结束时间 / 耗时 / 错误码 / 错误摘要 / 恢复提示 / 参数 / 文件统计，以及**运行日志正文**（最后 100 行，含 git / embedding 的原始输出，已脱敏）。

**退出码**：

| 码 | 含义 |
|---|---|
| `0` | 查到（列表模式恒为 0） |
| `1` | 任务不存在（已过保留期，或由另一份配置的服务执行） |
| `2` | 参数错误（任务 ID 非法 / `--scope` 与任务实际 scope 不符 / 位置参数与 `--id` 冲突） |

**`--scope` 的语义**：只作**一致性校验**或列表过滤，不是定位手段（任务 ID 本身全局唯一）。传了但与任务实际 scope 不符时**报错退出**，不会静默返回空结果——避免把「填错 scope」误读成「任务不存在」。

**保留期（两套产物，互不影响）**：

| 产物 | 位置 | 保留 |
|---|---|---|
| 任务台账 | `{dataDir}/.ki-tasks/<taskId>.json` | **7 天**。终态按结束时间计；**未终态按心跳计，超 1 小时即视为进程已死并清理**（两类记录分开计时，避免崩溃任务长期占用列表与顶栏告警） |
| 运行日志 | `{dataDir}/.ki-tasks/logs/<taskId>.log` | **7 天**；≤200 文件、总量 ≤50MB（硬约束，先到者清理）；单文件 2MB 滚动为 `.log.1` |

所以**保留期相同但清理机制不同**：日志可能因 50MB 总量上限先被挤掉，台账也可能因未终态心跳超时被提前清理。台账已清理而日志仍在时，输出会标注「台账已过期（保留 7 天），以下元信息来自日志头行」，日志正文仍可读。两者都没了才真正查不到。

**服务重启与中断任务**：服务只在内存中保存任务队列，重启即丢失，因此在跑的任务不会续跑。为避免「记录永远停在 running → 30s 后变状态未知 → 1 小时后消失」这种没有交代的结局，服务**启动时会扫一遍台账**，把遗留的 `queued` / `running` 记录改判为 `failed`，写入：

- `error`：`任务在执行中被服务重启打断，结果未落定`
- `recoveryHint`：`重新发起该操作；已完成的部分不会回滚，重复执行按同名/幂等策略处理`
- `result.errorCode`：`SERVICE_RESTART_INTERRUPTED`，日志正文同时追加一条同名 ERROR 行

**终态任务（成功/失败/部分完成）不受影响**，它们本来就在台账文件里，重启不删文件。

- 若 Web 端显示的「任务 ID」查不到，先确认是不是执行任务的服务用了另一份配置（`--config` 指向同一配置文件）

**能力边界**：

- CLI 的 `ki datasource add` **不写任务台账**（只有 Web 添加与 `datasource sync` 写），因此 CLI 添加失败后用本命令查不到；Web 端添加失败可正常查询
- 日志只记**状态迁移与原始错误**，不记每次进度心跳（否则长任务会被 5s 一行的噪音淹没）
- 日志中的凭据（Bearer / `token=` / `api_key=` / `access_token` / URL userinfo）已脱敏；绝对路径**保留**（排障需要）
- 日志写入失败**不会**影响任务本身：只写一条 stderr 告警（30s 节流），任务照常完成

---

## index-optimize

触发索引整理（optimize）。导入收尾会自动执行；本命令用于失败重试或存量按需整理。

```bash
ki index-optimize -s <scope> [--concurrency 1] [--timeout-ms 600000]
```

| 参数 | 说明 | 默认值 |
|---|---|---|
| `-s, --scope` | 目标 scope | - |
| `--concurrency <n>` | 整理线程数（0 = 引擎自动；建议 1） | 引擎默认 |
| `--timeout-ms <ms>` | 等待上限，超时按「中断」处理 | `600000` |

## backup

备份 scope 目录快照。

```bash
ki backup <scope>               # 备份 scope 目录快照
ki backup <scope> --list        # 列出已有备份
```

| 参数 | 说明 |
|------|------|
| `<scope>` | 项目隔离标识（必填） |
| `--list` | 列出已有备份而非执行备份 |

**示例：备份 scope**

```bash
ki backup my-project
```

输出：
```json
{
  "ok": true,
  "action": "backup",
  "scope": "my-project",
  "snapshot": "snapshot.20260616-223000.tar.gz",
  "snapshotPath": "/Users/me/.ki/backup/my-project/snapshots/snapshot.20260616-223000.tar.gz",
  "message": "scope 快照已保存：/Users/me/.ki/backup/my-project/snapshots/snapshot.20260616-223000.tar.gz"
}
```

**示例：列出备份**

```bash
ki backup my-project --list
```

输出：
```json
{
  "ok": true,
  "action": "backup_list",
  "scope": "my-project",
  "snapshots": [
    "snapshot.20260616-223000.tar.gz",
    "snapshot.20260616-210000.tar.gz"
  ]
}
```

**备份存储位置**：
- 快照：`{backupDir}/{scope}/snapshots/snapshot.{timestamp}.tar.gz`

（备份仅保留 scope 快照。）

---

## restore

从快照还原 scope 数据。

```bash
ki restore <scope> --list                  # 列出可用备份（显式 flag，与 backup --list 一致）
ki restore <scope>                         # 列出可用备份（无参兼容）
ki restore <scope> --from-snapshot [--timestamp <ts>] [--yes]
ki restore <scope> --from-snapshot --rebuild-vector   # 还原后重建向量（内容+关系+路径）
ki restore <scope> --rebuild-vector --group <path>    # 局部重建：仅重建指定 Group 子树（幂等覆盖，不清空其他向量）
ki restore <scope> --rebuild-vector --tags <t1,t2>    # 重建打标：为重建范围内文档附加标签（与已有标签合并去重）
```

| 参数 | 说明 |
|------|------|
| `<scope>` | 项目隔离标识（必填） |
| `--list` | 列出可用备份（显式 flag；无操作参数时默认同样列出） |
| `--from-snapshot` | 从 tar.gz 快照覆盖还原（破坏性操作，需 `--yes` 确认） |
| `--timestamp <ts>` | 指定快照 timestamp（可选，默认使用最新） |
| `--rebuild-vector` | 还原后（或独立）从已还原 KB 重建**内容向量**（辅助向量已取消）。与 `ki import` **同构**：读取 KB 原文后执行同一套清洗（`clean.rules`/hooks）与切分（取 `group-index.source` 记录的 `chunkSize`/`chunkOverlap`），按 **chunk 级**写入，docId 与 import 一致、幂等可重跑 |
| `--group <path>` | 重建过滤（需配合 `--rebuild-vector`）：仅重建指定 Group 子树的向量，幂等覆盖匹配子集、**不清空其他向量**；不带本参数与 `--tags` 时为全量重建（清空+重建）。限制：局部重建不会清理子树内已删除/变更条目的旧向量（不执行删除），内容发生变化的 Group 建议使用全量重建 |
| `--tags <t1,t2>` | 重建打标（需配合 `--rebuild-vector`）：逗号分隔，为重建范围内文档附加自定义标签，与已有 `relation.tags` 合并去重（只增不减）。仅传 `--tags`（不传 `--group`）时范围为全 scope：全部条目幂等刷写（不清空，成本同全量重建）；`--tags` 值缺失或解析后为空时拒绝执行，避免误降级为全量清空重建 |
| `--backup-dir <dir>` | 指定备份根目录（默认用配置 backupDir） |
| `--yes` | 跳过交互确认 |

> **局部重建与中断标记**：带 `--group` 或 `--tags` 的重建为局部重建（输出 `partial: true`），成功后**不清除**导入中断标记（库整体仍可能不完整）；仅不带过滤参数的全量重建才清除。局部重建**不可与 `--from-snapshot` 组合**：快照仅还原 KB 层（向量层不随快照还原），还原后需全量重建与快照 KB 对齐；局部重建请对当前 KB 单独执行（不带 `--from-snapshot`）。

（`--from-results` 已移除：ai-results 输入契约不再支持。）

**示例：列出可用备份**

```bash
ki restore my-project
```

输出：
```json
{
  "ok": true,
  "action": "restore_list",
  "scope": "my-project",
  "backupDir": "/Users/me/.ki/backup",
  "locations": {
    "snapshots": "/Users/me/.ki/backup/my-project/snapshots"
  },
  "available": {
    "snapshots": ["snapshot.20260616-223000.tar.gz"]
  },
  "hint": "使用 --from-snapshot 选择还原模式"
}
```

**示例：从快照还原**

```bash
ki restore my-project --from-snapshot --yes
```

输出：
```json
{
  "ok": true,
  "action": "restore_snapshot",
  "scope": "my-project",
  "snapshot": "snapshot.20260616-223000.tar.gz",
  "restoredAt": "2026-06-16T22:30:00.000Z"
}
```

**安全机制**：
- 还原前自动创建当前状态快照（安全网，写默认 backupDir）
- 快照还原失败时自动从安全网恢复
- 破坏性操作需 `--yes` 确认

---

## export

将 KB scope 中的结构化数据反向导出为 Markdown 文件目录。

```bash
ki export <scope> --output <dir> [--group <path>] [--yes]
```

| 参数 | 说明 |
|------|------|
| `<scope>` | 项目隔离标识（必填） |
| `--output <dir>` | 输出目录（必填） |
| `--group <path>` | 指定导出的 Group 路径（可选，父目录名取 group 最后一段；缺省全量导出，顶层名 = scope name） |
| `--yes` | 输出目录已存在且非空时确认覆盖（缺省则拒绝并提示加 `--yes`） |

**示例：导出 scope 为 Markdown**

```bash
ki export my-project --output ./wiki-output
```

输出：
```json
{
  "ok": true,
  "action": "export",
  "scope": "my-project",
  "outputDir": "/path/to/wiki-output",
  "stats": {
    "total": 15,
    "exported": 12,
    "empty": 3
  },
  "skipped": []
}
```

**导出格式**：

每个 Relation 导出为一个 Markdown 文件，包含 YAML frontmatter：

```markdown
---
groupPath: 项目/API
relation: 用户登录接口
exportedAt: 2026-06-16T22:30:00.000Z
---

## 登录流程

用户输入账号密码后进入认证流程，服务端校验成功后返回 token。
```

## wiki-backfill

把 KB 中已有 Relation 全量写回 Wiki（历史补齐）。

```bash
ki wiki-backfill <scope> [--force]
```

- 前置：`wikiSync.enabled` 不为 false，且存在 wiki 目标目录（`group-index` 的 `source` 块或 `wikiSync.sourceDir`）。
- 幂等：已存在的文件跳过；`--force` 全量覆盖（刷新 `exportedAt`）。

## migrate-relation-cache

把旧布局单文件 `<scope>/relations-cache.json` 显式迁移为 v3 per-Group 分片布局
（`.relations/<groupPath>/cache.json` + `.relations/manifest.json`）。

```bash
# 迁移单个 scope
ki migrate-relation-cache <scope>

# 迁移全部 scope（KB 层 ∪ config 注册）
ki migrate-relation-cache --all
```

**说明**：

- 写路径本身已带**惰性迁移**（任一正式写路径首次写该 scope 时自动转换）；本命令用于显式批量触发（迁移检查、批量运维、备份后统一转换）
- **幂等**：已迁移的 scope 直接跳过（`alreadySharded:true`）
- 旧文件改名 `relations-cache.json.bak` 保留（不自动删除）
- 输出迁移前统计（组数/relation 数）供守恒核对
- **回退**：**停机后**手动把 `.bak` 改回原名，再删除 `<scope>/.relations/` 目录（顺序不能颠倒）；回滚会丢弃迁移之后的全部写入

**目录结构**：
```
wiki-output/
├── 项目/
│   ├── API/
│   │   ├── 用户登录接口.md
│   │   └── 数据查询接口.md
│   └── 前端/
│       └── 状态管理.md
└── ...
```

**特性**：
- 仅使用 scope 本地数据（group-index.json + relations 元数据（`.relations/` 分片 + manifest，迁移前为 `relations-cache.json`）+ local KB index.json）
- 不依赖外部向量服务（使用内置 zvec 引擎）
- 自动处理 YAML 特殊字符

---

## 常用工作流

### 本地知识沉淀

1. `ki group` 创建 Group
2. `sync-relation` 写入模块说明
3. `ki group list` 检查导航与热点
4. `get-module-info` 验证原文可读性

### AI Agent 通过 MCP 使用

1. 配置 `mcp.json`（见上方 MCP 客户端配置）
2. 重启 AI Agent 客户端
3. Agent 自动调用 `ki_group_list` / `ki_get_module_info` 查询知识
4. Agent 需要沉淀知识时调用 `ki_sync_relation` / `ki_group_create`

### 外部知识库导入（原文直导，无 AI，幂等追加）

1. `ki import --scope <s> --source <dir> --group <name>`（首次导入）
2. 修改/新增 source 目录文件后，重新执行同一条命令即可（幂等追加 = 增量更新）

---

## 相关文档

- [文档索引](./README.md) - 按使用意图查找文档
- [架构与协作关系](./architecture.md) - kisearch 与向量数据库的分层关系
- [MCP HTTP 共享单例模式](./mcp-http.md) - 多 IDE 共享同一持锁进程的部署与鉴权
- [MCP 工具参考](./mcp-tools.md) - 28 个工具及参数
- [ki import 详解](./import.md) - 导入流程、参数与幂等追加语义（原文直导，无 AI）
- [异常处理与恢复建议](./error-handling.md) - 常见错误和解决方案
- [典型工作流](./workflows.md) - 完整的使用场景和最佳实践
- [备份与恢复](./backup-restore.md) - 数据备份和恢复策略
