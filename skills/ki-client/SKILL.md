---
name: ki-client
description: 用 ki-client 从远端 ki 取回图片附件与文档正文、上传文档/目录、部署知识地图图集、上报事件提交记录（commit add）。触发："把图取下来"、"这张图画的是什么"、"下载那篇文档"、"传到远端 ki"、"把图集部署到生产"、"ki-client"。
---

# ki-client：跨机取件与上传

## 概述

**目的**：本仓 **MCP 工具面不提供取图工具**（2026-11-25 移除了 `ki_get_image`）——`ki_get_module_info` 只回答「这篇文档有哪些图、`ref` 是什么」，**字节要靠 HTTP 取**。`ki-client` 就是这条通道的命令行封装：一次命令把字节落到本地，打印**绝对路径 + sha256**，再交给读图能力或编辑器。

**功能**：`remote`（多源管理）、`ping`（连通 / 鉴权 / 能力自检）、`asset get`（附件落盘）、`doc get`（正文 + 文中附件还原）、`upload` / `upload-dir`（自动分批 + 文件级增量）、`events`（挂事件前查状态）、`commit add`（当前 git 仓库提交采集并上报事件）、`atlas upload` / `atlas status`（图集远程部署）、`atlas get`（知识地图 md 下载到本地副本）。

**使用场景**：
- 要看知识库里某张图的**像素内容**（MCP 只给清单，看不到图）
- 跨机把一篇文档的正文与全部附件取回本地
- 把本地文档 / 整个目录传到远端 ki（跨机场景 `ki import --source` 够不着）
- 把知识地图图集包装到远端库并核对基线
- 把当前仓库的提交记录上报到事件（`commit add`；Issue 仍走 MCP `ki_event_record`）
- **不适用**：单条知识读写 → `use_skill("ki-memories")` 的 MCP 工具；文件已在 ki 同机 → `ki import --source`；只是想问问题 → `ki_ask`

**与产品内置 AI 对话的关系**：对话里的 `ki_get_image` **仍然存在**且返回真图片——那是服务端进程内直调，与「客户端命令行取件」是两条独立通道，不要混谈。

## 什么时候用哪条

| 要做的事 | 命令 |
|---|---|
| 只想知道有哪些图、ref 是什么 | MCP `ki_get_module_info`（看返回体 `images[]`） |
| 要**图的内容** | `ki-client asset get --scope --group --refs --out` |
| 要整篇正文 + 图 | `ki-client doc get --scope --group --relation --out` |
| 挂事件前确认能不能挂 | `ki-client events --scope <库> --event '#N'` |
| 不知道挂哪个事件 | `ki-client events --scope <库> --q <关键词>` |
| 上报提交记录（本地 git 采集） | `ki-client commit add --scope <库> --event '#N'` |
| 传单/多篇 markdown | `ki-client upload --scope <库> <文件...>` |
| 传整个目录 | `ki-client upload-dir --scope <库> <目录>` |
| 部署知识地图图集 | `ki-client atlas upload --scope <库> --file <zip>` |
| 下载知识地图 md 到本地 | `ki-client atlas get --scope <图集库>` |
| 不知道远端支持什么 | `ki-client ping --remote <源>` |

## 上传通道选择（本机文件 → 远端 ki）

**本仓只有这一条上传 skill 通道**（2026-12-04 删除了 `ki-upload`，其能力已全部由本 skill 的 `upload` / `upload-dir` 承接）：

| 情形 | 通道 | 说明 |
|---|---|---|
| 本机文档 / 目录 → 远端 ki（**默认**） | `ki-client upload` / `upload-dir` | 跨机可用；文件级增量、自动分批、保留目录结构、收图 |
| 正文已在上下文里且很短（一段结论） | MCP `ki_sync_relation` | 逐条写；**不做 chunk 切分，长文档别用**（>4000 字符会告警） |
| 文件与 ki 同机 | `ki import --source <dir>` | 最快，但要求同一台机器 |
| 人在浏览器前 | Web 导入页 | 需要人工操作，不可自动化 |

> 判定口诀：**文件在不在你手上、ki 在不在同一台机器**。文件在远端机器上而你在本机 → 只能走 `ki-client` 的上传接口。

**分类与事件**：`upload` / `upload-dir` 都支持 `--lifecycle` —— 不传 = 长期保留；`--lifecycle temp --ttl-days <n>` 到期进回收站；`--lifecycle event --event '#N'` 上传即挂成该事件的 `docs`。可用 `--visibility stage|searchable|hidden`：`stage` = 跟随阶段（可单独传，落成"不写指定"），`searchable` = 可检索、删事件后保留，`hidden` = 不可检索、删事件时普通文档进回收站（若后来成为 `isImported` 等不搬回收站的受限文档则转 `blockedAt` 黑名单屏蔽，不恢复可检索，REQ-20261223-001）（**这两档必须同时带 `--event`**，否则本地即拒；`stage` 无此限制）。默认应显式给 `--visibility`（过程 / 证据 → `hidden`、结论 / 复盘 → `searchable`），除非确实需要随阶段演进——此时**显式传 `stage`，不要用「不传」代替**：本通道不传 = **保留原值**（覆盖已有事件文档时，旧的 `hidden` / `searchable` 会原样留着）。口径见 `use_skill("event-report")` §1.1。

> **挂事件前先 `events --event '#N'` 预检**：确认存在、未收口、当前阶段与可见性、终态动作（字段保留、**收口不执行**；文档去留在删除事件时按逐篇可见性判定）。`upload` 自己**不查**事件状态，填错或已收口只会等整包传完被拒。判据见 `use_skill("event-report")` §5。

## 前置自检（三步，别跳）

1. **装了吗**：`ki-client --version`；没有则进 `ki-client/` 执行 `npm install && npm run build && npm i -g .`（或在仓内临时跑 `node ki-client/dist/cli.js`）
2. **配源了吗**：`ki-client remote list`；没有则 `echo "$KI_TOKEN" | ki-client remote add <名> <地址> --token-stdin`（token 走 stdin，不进 shell history）
3. **通吗、远端开没开**：`ki-client ping --remote <名> --scope <目标库>` —— 它会回「授权库」清单、`capabilities` 与 `limits`（取件 / 上传 / 图集是否可用、请求体上限）。**`--scope` 别省**：不传时服务端按 `default` 库判权，Token 没授权 `default` 就直接 403 `OPEN_API_SCOPE_FORBIDDEN` —— 看起来像「token 无效」，实际只是没指明库。**还不知道库名时**先 `ki mcp token list` 看授权范围（或先不带 `--scope` 探一次，这次 403 不代表 token 坏了），拿到库名再带上

> 没有配置任何源时可用环境变量做一次性调用：`KI_URL=... KI_TOKEN=... ki-client ping`。

## 取件：asset get / doc get

```bash
# 单张或多张（1~3 张，逗号分隔）
ki-client asset get --remote prod --scope kb --group wiki/部署 --refs shots/a.png --out ./tmp
# 整篇正文 + 文中附件
ki-client doc get --remote prod --scope kb --group wiki/部署 --relation 上线手册 --out ./tmp
```

口径：
- `ref` 直接用 `ki_get_module_info` 的 `images[].ref`（或 `doc get` 返回的 `images[].ref`）**原样传**，不要自己拼路径
- 落盘**保留 ref 的相对子路径**（`shots/a.png` → `<out>/shots/a.png`），拍平会让正文里的图片引用全断
- **`--scope` / `--group` 必须与库内落点完全一致**（`doc get` 还有 `--relation`），服务端只做精确匹配（无模糊匹配、无向量兜底），不一致一律 404 `OPEN_API_NOT_FOUND`
- **`--relation` 是落库的文件名去掉 `.md`，不是正文里的 H1 / 文档标题**（中文文件名合法，所以中文 relation 也可能对——判据是「文件名」而不是「中文/英文」）。撞名走了后缀策略时会带后缀 → 以导入结果回显的 `relation` 或 `ki_get_module_info` 的返回为准
- **默认不覆盖**已有文件，确认要覆盖加 `--overwrite`；`--json` 拿机器可读结果
- 单张失败不中断其余，最后统一报告并返回非 0 → **不要因为退出码非 0 就认为全失败，读输出**
- 输出里的 **绝对路径**就是交给读图能力的入参；**sha256** 是「拿到的确实是库里那份」的凭据

`doc get` 的额外口径（**正文与附件是两件事**）：
- **正文先落盘、附件逐个取**：退出码 1 只表示「有附件没取到」，正文通常已经完整保存
- 外链图片（`https://…` 等外部地址，或服务端标记不可取）**必然取不到**，属正常现象，不要据此判定整体失败
- 只要正文用 `--no-assets`（退出码即 0）；脚本判定看 `--json` 的 `markdown.file` 与 `failed`，别拿退出码当整体成败

## 上传：upload / upload-dir

```bash
ki-client upload --scope kb --group wiki/部署 ./a.md ./b.md
ki-client upload-dir --scope kb ./docs --batch-bytes 33554432
```

- **通道自动选**：根目录纯 markdown 走 multipart（最快）；**批次里出现子目录或图片时自动走 tar.gz**——multipart 曾不落附件（服务端已修，现在两通道都收图），保留这条是因为 tar 一次请求带完整层级、往返更少。可用 `--archive` 强制
- **超大目录靠分批不靠压缩**：默认读 `ping` 回的 `limits.maxRequestBody`，你给的 `--batch-bytes` 超了会自动收窄并提示一次
- **增量是文件级**：每个文件传成功后立刻记进 `~/.ki-client/state/<key>.json`（按「源 + 库 + 组 + 目录」派生），重跑同一条命令只补没记过或内容变了的；`--force` 全重传、`--no-state` 不读不写状态
- **失败的批次不写状态**，重跑同一条命令即可补齐
- **图片不限目录**：`.md` + 后缀白名单里的图片（`images/`、`screenshots/`、`assets/` 都行），只要正文引用路径与目录结构对得上；其它后缀跳过并报个数
- **缺图默认算失败**：正文引用了但包里没有的图，服务端不会报错（md 成功、图变死链）→ 客户端逐条列出并按退出码 1 返回；确认不需要这些图时加 `--allow-missing-assets` 降级为警告。看到退出码 1 先看是不是这一类，别当成网络失败
- **同步清理候选（`--prune`）**：传完把「远端库里有、这次目录里已经没有」的文档列出来，**只列不删**——Token 通道没有删除权。删除只能走 Web「同步清理」勾选，或服务端本机 `ki import --source <同一目录> --group <组> --prune --yes`（不带 `--yes` 只预览）。目录里什么都没变（全部文件跳过）时照样会算；服务端太旧报 `CONTRACT_TOO_OLD`（不是 404）。**别自己删 group 重导**——那会全量重算向量，中途失败库是空的

## 上报提交记录：commit add

```bash
ki-client commit add --scope kb --event '#3'
ki-client commit add --scope kb --event '#3' --range main..HEAD
ki-client commit add --scope kb --event '#3' --since '2026-12-15 09:00'
```

- 默认只报当前 `HEAD`；`--range` / `--since` 互斥补报（从旧到新），`--description` 仅单条 HEAD 覆盖
- 自动读取 branch / origin / 完整 hash / 提交时间 / 提交信息；SSH origin 归一为 HTTPS 并剥离 URL 凭证；需要可写 Token
- 同一事件同 hash 重复执行返回「已存在」，不新增；单条说明超过 1000 字会在发送前拦截
- 服务端需支持 `POST /open/v1/events/commit`（`ping` 的提交上报能力）；旧服务端会报 `CONTRACT_TOO_OLD`，可改用 MCP `ki_event_record`
- **Issue 不在 ki-client 通道内**：Issue 的 `issue_add` / `issue_update` / `issue_delete` 仍走 MCP `ki_event_record`

## 图集：upload / status / get

```bash
ki-client atlas upload --remote prod --scope kb --file dist/atlas.zip
ki-client atlas status --remote prod --scope kb
ki-client atlas get --remote prod --scope kb-atlas        # 默认落 <项目根>/.ki-atlas/<库>/
```

`upload` / `status` 口径：

- **重复执行安全**：先比服务端 `packageSha256`，一致就跳过（退出码 0），加 `--force` 才无条件重传
- 一次一整包、不分片；超 `capabilities.atlas.maxPackageSize` 时**本地就报错**
- 装完 Web「知识地图」页立刻可见；回滚 = 重传上一版包（服务端保留一版在 `archive/`）
- 回显里 `sha` 是图集 HTML 指纹，`包指纹` 才是 zip 的 sha256，别搞混

`atlas get` 口径（知识地图 md 本地副本）：

- **落点固定**：`<项目根>/.ki-atlas/<图集库>/`（项目根 = git root，无 git 用 CWD；`--out` 覆盖整个目录）
- **跳过判据是 `mdDigest`**（服务端对「知识地图」目录内容算的指纹），不是 `packageSha256` —— 图集更新 ≠ md 重导，包指纹会给出错误答案
- 一致时打印「已是最新，跳过下载」（退出码 0）；`--force` 强制重下
- 只下 md + 图片，**不含 atlas.html**；目录结构与 `export_markdown.py` 产物同构（`README.md` + `<分类>/<页>.md` + `<分类>/images/*.svg`，KB 的 `assets` 段已去掉，正文图片引用可直接打开）；原子替换（`.tmp` → rename），中断不留半目录
- 目录内 `manifest.json` 是副本账本（`mdDigest / generatedAt / files`），勿删；`.ki-atlas/` 不进 git
- 远端 `capabilities.atlas.download=false` → 报 `CONTRACT_TOO_OLD`（升级服务端或开 `downloadApi`），不是 404

## 常见错误码 → 出路

| code | 出路 |
|---|---|
| `NO_REMOTE_SPECIFIED` | 配了多个源必须 `--remote`（或设 `KI_REMOTE`） |
| `UNKNOWN_REMOTE` | `remote list` 看可用源 |
| `TOKEN_MISSING` | 设 `KI_TOKEN_<源名大写>` 或 `remote add --token-stdin` |
| `REMOTE_UNREACHABLE` | 先 `ping`；跨机查防火墙与端口 |
| `CONTRACT_TOO_OLD` | 服务端缺能力（取件接口 / `downloadApi` 关闭 / 不支持图集 / 不支持提交记录上报）→ 升级服务端或请运维开启 |
| `FILE_EXISTS` | 加 `--overwrite` |
| `GIT_ERROR` | 本地 git 读取失败（非仓库 / detached HEAD / 无 origin / 无提交等）→ 按提示修正仓库状态，或改用 MCP 上报 |
| `OPEN_API_EVENT_RECORD_INVALID` / `OPEN_API_EVENT_COMMIT_*` | 提交记录字段非法 / origin·branch 冲突 / 达到 100 条上限 → 按错误正文修正 |
| `CONFIG_INVALID` | 配置文件形状不对，按提示改；未知配置项不会被静默忽略 |
| `OPEN_API_SCOPE_FORBIDDEN` | Token 未授权该库。**最常见成因是根本没传 `--scope`**（服务端缺省判 `default` 库）→ 显式补 `--scope <已授权库>` 再试。403 响应刻意不回显授权清单（防跨租户枚举库名），要看清单只能靠 ping 成功时的「授权库」行，或去 ki 所在机器跑 `ki mcp token list` |
| `OPEN_API_EVENT_NOT_FOUND` | 事件编号不存在。`events` / `commit add` 会直接打出可挂的未收口清单并返回退出码 1（**不是故障**）→ 改用清单里的编号，或核对 `--scope` |
| `OPEN_API_NOT_FOUND` | 取件：`group` + `relation` 与库内落点不一致（`relation` = 落库文件名去 `.md`，不是标题；撞名可能带后缀）；上传 / 提交上报：路径/端点不对，或接口被关闭 |
| `OPEN_API_TOKEN_READONLY` | 只读 Token 不能上传 / 上报 → 换读写 Token 或 `ki mcp token update <id> --read-write` |
| `OPEN_API_SCOPE_READONLY` | 目标库被设为只读 → `ki scope readonly <库名> --off` |
| `SERVER_ERROR` | 输出里带 `OPEN_API_*` 码与出路，照着走 |

## 禁忌

1. **不要凭 ref 猜 scope / group**：`ref` 是指向 `{group}/assets/` 的相对路径，scope 与 group 必须与读文档时一致（换库/换组就取不到）
2. **不要在有多个源时省略 `--remote`**：配置文件里刻意不设隐式默认源（`KI_REMOTE` 可用但属于显式指定）——最常见的误操作是把测试库的东西传进生产
3. **不要把 token 写进命令行参数**（会进 shell history 与 `ps`）→ 用 `--token-stdin` 或环境变量
4. **不要提交 `~/.ki-client/config.yaml`**：里面有明文 token（目录 `0700` / 文件 `0600`）
5. **不要用 `ki-client` 做单条知识读写**：那是 MCP 工具的活，用 `use_skill("ki-memories")`
6. **不要因为退出码非 0 就整批重传**：先读输出分清「哪些失败、为什么」（`FILE_EXISTS` 与网络错的处理方式完全不同）
7. **不要假设 multipart 带图能成功**：客户端已自动改走 tar.gz，但手工构造 HTTP 上传时必须自己避开

## 相关文档

- 用户向手册（安装三方式 / 逐步操作 / 排障）：`docs/ki-client.md`
- 包说明与开发：`ki-client/README.md`
- 服务端契约（`/open/v1` 取件与上传）：`docs/open-api.md`
