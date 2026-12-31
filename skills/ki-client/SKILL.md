---
name: ki-client
description: 用 ki-client 完成远端 ki 的取件、上传、图集部署、提交上报与启动注入 Hook 安装。触发："把图取下来"、"传到远端 ki"、"装启动 Hook"、"绑定目录到库"、"ki-client"。
---

# ki-client：跨机取件、上传与启动注入

## 概述

- **目的**：远端 ki 的命令行通道封装——MCP 只给图片清单与正文指针，**字节要靠 HTTP 取**；本地文件上传、会话启动 Hook 安装、提交记录上报同走此通道。多源管理类比 git remote，凭据集中在 `~/.ki-client/config.yaml`。
- **功能**：`remote`（多源）、`ping`（连通/鉴权/能力）、`asset get` / `doc get`（取件）、`upload` / `upload-dir`（上传）、`events`（挂事件预检）、`commit add`（提交上报）、`atlas upload|status|get`（图集）、`context`（读启动注入上下文 + 目录↔库映射）、`hook`（宿主会话启动 Hook 安装/卸载/自检，支持 codebuddy / codex / kimi / qoder / qoder-cn）。
- **使用场景**：看图的像素内容；跨机取回正文+附件；把本地文档/目录传到远端 ki；图集装机核对基线；提交上报到事件；**让 CodeBuddy 对话窗打开就自动带上项目上下文**（"装启动 Hook"、"把 /path/to/repo 绑到某库"、"这个目录会注入什么上下文"、"hook doctor"、"ki hook"）。
- **不适用**：单条知识读写 → `use_skill("ki-memories")` 的 MCP 工具；文件与 ki 同机 → `ki import --source`；只是提问 → `ki_ask`；事件/可见性判据 → `use_skill("event-report")`。

**与产品内置 AI 对话的关系**：对话里的 `ki_get_image` 仍存在且返回真图片——那是服务端进程内直调，与「客户端命令行取件」是两条独立通道，不要混谈。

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
| 某目录当前会注入什么 / 反查映射 | `ki-client context --cwd <目录>` |
| 把目录绑到库（cwd↔scope 映射） | `ki-client context --cwd <目录> --set-scope <库>` |
| 对话窗启动自动注入 | `ki-client hook install codebuddy`（Codex CLI 和 Desktop：`hook install codex`；Qoder：`hook install qoder` / `hook install qoder-cn`） |

## 上传通道选择（本机文件 → 远端 ki）

**本仓只有这一条上传 skill 通道**（2026-12-04 删除了 `ki-upload`，能力已由 `upload` / `upload-dir` 承接）：

| 情形 | 通道 | 说明 |
|---|---|---|
| 本机文档 / 目录 → 远端 ki（**默认**） | `ki-client upload` / `upload-dir` | 跨机可用；文件级增量、自动分批、保留目录结构、收图 |
| 正文已在上下文里且很短（一段结论） | MCP `ki_sync_relation` | 逐条写；**不做 chunk 切分，长文档别用**（>4000 字符会告警） |
| 文件与 ki 同机 | `ki import --source <dir>` | 最快，但要求同一台机器 |
| 人在浏览器前 | Web 导入页 | 需要人工操作，不可自动化 |

> 判定口诀：**文件在不在你手上、ki 在不在同一台机器**。文件在远端机器上而你在本机 → 只能走 `ki-client` 的上传接口。

**分类与事件**：`upload` / `upload-dir` 都支持 `--lifecycle`——不传 = 长期保留；`--lifecycle temp --ttl-days <n>` 到期进回收站；`--lifecycle event --event '#N'` 上传即挂成该事件的 `docs`。可用 `--visibility stage|searchable|hidden`：`stage` = 跟随阶段（可单独传）；`searchable` = 可检索、删事件后保留；`hidden` = 不可检索、删事件时普通文档进回收站（后成为 `isImported` 等受限文档则转 `blockedAt` 屏蔽，REQ-20261223-001）（**searchable / hidden 必须同时带 `--event`**，否则本地即拒）。默认显式给 `--visibility`（过程/证据 → `hidden`、结论/复盘 → `searchable`）；需要随阶段演进时**显式传 `stage`，不要用「不传」代替**——不传 = 保留原值（覆盖已有事件文档时旧的指定会原样留着）。口径见 `use_skill("event-report")` §1.1。

> **挂事件前先 `events --event '#N'` 预检**：确认存在、未收口、当前阶段与可见性。`upload` 自己**不查**事件状态，填错或已收口只会等整包传完被拒。判据见 `use_skill("event-report")` §5。

## 前置自检（三步，别跳）

1. **装了吗**：`ki-client --version`；没有则进 `ki-client/` 执行 `npm install && npm run build && npm i -g .`（或仓内临时跑 `node ki-client/dist/cli.js`）
2. **配源了吗**：`ki-client remote list`；没有则 `echo "$KI_TOKEN" | ki-client remote add <名> <地址> --token-stdin`（token 走 stdin，不进 shell history）
3. **通吗、远端开没开**：`ki-client ping --remote <名> --scope <目标库>`——回「授权库」清单、`capabilities` 与 `limits`。**`--scope` 别省**：不传按 `default` 库判权，Token 没授权 default 就 403 `OPEN_API_SCOPE_FORBIDDEN`，看着像 token 坏了实际只是没指明库。库名未知先 `ki mcp token list` 看授权范围。

> 没有任何配置源时可用环境变量一次性调用：`KI_URL=... KI_TOKEN=... ki-client ping`。

## 取件：asset get / doc get

```bash
ki-client asset get --remote prod --scope kb --group wiki/部署 --refs shots/a.png --out ./tmp   # 1~3 张逗号分隔
ki-client doc get --remote prod --scope kb --group wiki/部署 --relation 上线手册 --out ./tmp
```

- `ref` 用 `ki_get_module_info` 返回的 `images[].ref` **原样传**，不要自己拼路径；落盘保留 ref 相对子路径（拍平会让正文引用全断）
- **`--scope` / `--group`（`doc get` 还有 `--relation`）与库内落点精确一致**，服务端无模糊匹配/向量兜底，不一致一律 404 `OPEN_API_NOT_FOUND`
- **`--relation` = 落库文件名去 `.md`，不是正文 H1/标题**；撞名带后缀时以导入回显或 `ki_get_module_info` 为准
- 默认不覆盖已有文件（`--overwrite` 覆盖）；单张失败不中断其余，**退出码非 0 先读输出**，别当整体失败
- `doc get`：正文先落盘、附件逐个取——退出码 1 只表示有附件没取到（外链图必取不到，属正常）；只要正文加 `--no-assets`（退出码 0）；脚本判定看 `--json` 的 `markdown.file` 与 `failed`
- 输出的**绝对路径**交给读图能力；**sha256** 是「拿到的确实是库里那份」的凭据

## 上传：upload / upload-dir

```bash
ki-client upload --scope kb --group wiki/部署 ./a.md ./b.md
ki-client upload-dir --scope kb ./docs --batch-bytes 33554432
```

- **通道自动选**：根目录纯 markdown 走 multipart；批次含子目录或图片时自动 tar.gz（保留因：一次请求带完整层级、往返更少）；`--archive` 强制
- **增量是文件级**：成功即记 `~/.ki-client/state/<key>.json`（源+库+组+目录派生），重跑只补未记/变更的；`--force` 全重传、`--no-state` 不读写；失败批次不写状态，重跑即补齐
- **超大目录靠分批**：默认读 `ping` 的 `limits.maxRequestBody`，`--batch-bytes` 超了自动收窄并提示一次
- **图片不限目录**（`images/`、`screenshots/`、`assets/` 皆可），正文引用路径要与目录结构对得上；其它后缀跳过并报个数
- **缺图默认算失败**（服务端不报错，md 成功图变死链）→ 客户端逐条列出并退出码 1；确认不需要加 `--allow-missing-assets` 降级为警告
- **`--prune` 只列不删**（Token 通道没有删除权）：删除走 Web「同步清理」或服务端本机 `ki import --source <同一目录> --group <组> --prune --yes`；**别自己删 group 重导**——全量重算向量，中途失败库是空的；旧服务端报 `CONTRACT_TOO_OLD`（不是 404）

## 目录 ↔ 库映射与启动注入读取：context

启动注入（`context` 手动读、`hook` 自动注入）都靠「按目录反查库」解析到 scope：

```bash
ki-client context --scope kisearch                        # 显式指定库（优先，不做反查）
ki-client context --cwd /root/project                     # 按目录反查（输出 JSON：scope/source/block/sections/views）
ki-client context --cwd /root/project --raw               # 只要纯文本 block
ki-client context --cwd /root/project --set-scope <库>    # 绑定映射（需可写 Token）
ki-client context --cwd /path --create-scope <新库> --set-scope <新库>   # 先建库再绑定
```

- **映射存储**：服务端 `shared.targetDirs.byScope`，**一个 scope 只有一个主目录**；匹配是 `path.resolve` 后的**精确等值**——无子目录前缀包含，在仓库子目录手动读要传仓库根（Hook 侧会自动向上找 `.git` 根归一）
- **重绑会覆盖**：同 scope 再 `--set-scope` 换目录（返回体 `previous` 是旧路径）；同目录绑两个库被 400 拒
- **未绑定目录**：200 + `unmatched: true`，**绝不回落 `default`**；CLI 退出码 1——是「没绑」不是网络故障
- 读取只需**只读 Token**；`--set-scope` / `--create-scope` 需可写 Token；视图名不能当 scope（必须物理库名）

## 会话启动 Hook：hook

`hook` 把 `context` 的启动上下文（当前知识库声明 + 五块）经宿主 Hook 机制在会话打开时自动注入，压缩/恢复后靠本地「欠账」在下一次真人提问补投。支持 `codebuddy` / `codex` / `kimi` / `qoder` / `qoder-cn`（`kimi` 走 `KIMI_CODE_HOME/config.toml` 托管块，不支持 `install-settings`）；**`<agent>` 必填位置参数**。Qoder 两构建：`qoder` = `qodercli` + `~/.qoder`，`qoder-cn` = `qoderclicn`（缺失回退 `qodercli --config-dir`）+ `~/.qoder-cn`；Qoder CN IDE 只保证读 settings.json，IDE 用 `install-settings qoder-cn`（与插件通道二选一）。

```bash
# 前提：目标目录已 --set-scope 绑定（见上节），否则 Hook 静默跳过
ki-client hook install codebuddy --remote <源>       # 首选：本地插件市场 + 官方 codebuddy plugin CLI 安装，不动 ~/.codebuddy/settings.json
ki-client hook doctor codebuddy [--cwd <路径>] [--json]  # 自检：归一目录/命中库/裁剪前后字节/注入预览
ki-client hook status codebuddy [--json]             # 安装模式/源/预算/最近执行记录
ki-client hook uninstall codebuddy                   # 卸载插件 + 注销自有 ki 市场（仅来源精确指向本 agent 目录）+ 摘净 settings 条目
ki-client hook install-settings codebuddy            # A1 回退：仅实测插件 Hook 不触发时用，幂等合并写 settings.json（自动备份，卸载精准摘除）
ki-client hook install codex --remote <源>          # Codex CLI 和 Desktop 共用插件，需要支持 codex plugin 的 CLI
ki-client hook status codex --json                   # 检查安装、启用、路径和最近执行记录
ki-client hook doctor codex --cwd <项目目录> --json  # 核对安装路径后预览
ki-client hook uninstall codex                       # 用安装时的 CODEX_HOME 与 KI_HOOK_HOME
ki-client hook install qoder-cn --remote <源>        # Qoder CN：本地插件市场 + qoderclicn/qodercli --config-dir 安装
ki-client hook install-settings qoder-cn --remote <源>  # Qoder CN IDE 通道：写 ~/.qoder-cn/settings.json（与插件二选一）
```

- **Codex**：`CODEX_BIN` 指定 CLI，CLI 与 Desktop 需共用 `CODEX_HOME`。不支持 `install-settings`。首次安装或更新后，在 CLI 的 `/hooks` 或 Desktop 设置 → Hooks 审阅，再新建会话。已启用不代表已信任。
- **Codex 配置**：脚本固定安装时的配置文件和 Hook 数据目录。若 `status` 显示 `doctorBlocked`，`doctor` 会退出 1 并停止取件。配置文件切换后用 `--config` 指回原文件，或在新配置下重跑安装。迁移 `KI_HOOK_HOME` 前先从原目录卸载。旧安装缺少路径记录时重新安装。
- **生效时机**：新建会话生效；已开会话 CodeBuddy 用 `/reload-plugins`，Qoder 用 `/plugins reload` 或重开会话。重跑 `install` 幂等升级（CodeBuddy 和 Qoder 的版本号带模板内容哈希）
- **注入行为**：首次 `SessionStart(startup)` 直注 → `PreCompact` 与 `SessionStart(compact|resume)` 只写欠账标记（`~/.ki-client/hook/<agent>/state/<sid>.json.debt`）→ 下一次非内部续写的 `UserPromptSubmit` 补投一次并清账；正常多轮零网络不重复注入；`unmatched` 与瞬时失败的处理见用户手册
- **容错**：目录未绑定、Token 失效、服务超时、任何内部异常都 fail-open（输出 `{}`、exit 0、零 stderr），不阻塞对话、不刷屏
- **预算与超时**：默认 9000 UTF-8 字节（超限按优先级裁剪并附完整查询提示，先保当前知识库声明）、单次请求 3000ms；改 `~/.ki-client/hook/<agent>/install.json` 的 `maxBytes` / `timeoutMs`（50–6000ms）即生效，无需重装
- **凭据**：日常注入只调只读 `GET /open/v1/context`，只读 Token 即可；Hook 永不自动 `--set-scope`/`--create-scope`；源与 Token 只认 `~/.ki-client/` 与环境变量，不读工作区配置
- **已知边界**：Windows 未实机验证（命令为 POSIX 前缀语法）；`/compact` 是客户端本地按钮，无法跨会话文字触发；CLI `<2.185.0` 的 headless `-p` 不触发 `UserPromptSubmit`（补投失效，IDE 对话不受影响）
- **会话记忆轮次上报**：Codex / Kimi / Qoder（及 Qoder CN）在服务端声明支持该宿主时共用一套轮次上报流程（无原生提问轮次号的宿主按唯一无歧义候选配对，歧义不猜配）；CodeBuddy 官方 Stop 不带回答正文，维持基础注入并标受限（`status` 的 `capabilities` 字段列明原因）。非 Codex 宿主的工具前投递与结束续跑暂不开放
- **排障**：`hook status` 看最近结果与 `capabilities`；明细在 `~/.ki-client/hook/<agent>/logs/hook.log`（不记 token）。三阶段状态机、A1 回退细节、注入验证方法：`docs/ki-client.md`「会话启动 Hook：hook」节（实现级细节见其文内指引）

## 上报提交记录：commit add

```bash
ki-client commit add --scope kb --event '#3'
ki-client commit add --scope kb --event '#3' --range main..HEAD    # 或 --since '2026-12-15 09:00'（互斥，从旧到新）
```

- 默认只报 `HEAD`；`--description` 仅单条 HEAD 覆盖；自动读 branch / origin / hash / 时间 / 信息，SSH origin 归一 HTTPS 并剥凭证；需可写 Token
- 同事件同 hash 幂等；单条说明超 1000 字发送前拦截；旧服务端 `CONTRACT_TOO_OLD` → 改用 MCP `ki_event_record`
- **Issue 不走本通道**：`issue_add/update/delete` 仍走 MCP `ki_event_record`

## 图集：upload / status / get

```bash
ki-client atlas upload --remote prod --scope kb --file dist/atlas.zip
ki-client atlas status --remote prod --scope kb
ki-client atlas get --remote prod --scope kb-atlas        # 默认落 <项目根>/.ki-atlas/<库>/
```

- `upload`/`status`：**先比服务端 `packageSha256` 一致即跳过**（`--force` 无条件重传）；一次一整包不分片，超 `capabilities.atlas.maxPackageSize` 本地报错；回滚 = 重传上一版（`archive/` 保留一版）；回显 `sha` 是图集 HTML 指纹、`包指纹` 才是 zip sha256
- `atlas get`：落点固定 `<项目根>/.ki-atlas/<图集库>/`（`--out` 覆盖）；**跳过判据是 `mdDigest`** 不是 `packageSha256`（图集更新 ≠ md 重导）；只下 md+图片不含 `atlas.html`；`manifest.json` 是副本账本勿删；`.ki-atlas/` 不进 git；`capabilities.atlas.download=false` → `CONTRACT_TOO_OLD`

## 常见错误码 → 出路

| code | 出路 |
|---|---|
| `NO_REMOTE_SPECIFIED` | 配了多个源必须 `--remote`（或设 `KI_REMOTE`） |
| `UNKNOWN_REMOTE` | `remote list` 看可用源 |
| `TOKEN_MISSING` | 设 `KI_TOKEN_<源名大写>` 或 `remote add --token-stdin` |
| `REMOTE_UNREACHABLE` | 先 `ping`；跨机查防火墙与端口 |
| `CONTRACT_TOO_OLD` | 服务端缺能力（取件 / `downloadApi` 关闭 / 图集 / 提交上报）→ 升级服务端或请运维开启 |
| `FILE_EXISTS` | 加 `--overwrite` |
| `GIT_ERROR` | 本地 git 读取失败（非仓库 / detached / 无 origin 等）→ 按提示修正或改用 MCP 上报 |
| `OPEN_API_EVENT_RECORD_INVALID` / `OPEN_API_EVENT_COMMIT_*` | 提交记录字段非法 / origin·branch 冲突 / 达 100 条上限 → 按错误正文修正 |
| `CONFIG_INVALID` | 配置文件形状不对按提示改（`hook install-settings` 遇非标准 `settings.json` hooks 结构也用它拒写，不静默清空） |
| `OPEN_API_SCOPE_FORBIDDEN` | Token 未授权该库。**最常见是没传 `--scope`**（缺省判 default）→ 显式补已授权库再试；403 刻意不回显清单（防枚举），看清单靠 ping 或 `ki mcp token list` |
| `OPEN_API_EVENT_NOT_FOUND` | 事件编号不存在，`events`/`commit add` 会打可挂清单并退出码 1（**不是故障**）→ 按清单改编号或核对 `--scope` |
| `OPEN_API_NOT_FOUND` | 取件：`group`+`relation` 与落点不一致；上传/上报：路径/端点不对或接口被关闭 |
| `OPEN_API_TOKEN_READONLY` | 只读 Token → 换读写或 `ki mcp token update <id> --read-write` |
| `OPEN_API_SCOPE_READONLY` | 目标库只读 → `ki scope readonly <库名> --off` |
| `SERVER_ERROR` | 输出带 `OPEN_API_*` 码与出路，照着走 |

## 禁忌

1. **不要凭 ref 猜 scope / group**：`ref` 是 `{group}/assets/` 的相对路径，scope 与 group 必须与读文档时一致
2. **不要在有多个源时省略 `--remote`**：刻意不设隐式默认源——最常见误操作是把测试库的东西传进生产（`hook install` 同理，装错源等于给对话注入错库上下文）
3. **不要把 token 写进命令行参数**（进 shell history 与 `ps`）→ `--token-stdin` 或环境变量
4. **不要提交 `~/.ki-client/config.yaml`**：明文 token（目录 `0700` / 文件 `0600`）；`hook` 的 `install.json` 只存源名不存 token，也别把整个 `~/.ki-client/` 入库
5. **不要用 `ki-client` 做单条知识读写**：那是 MCP 工具的活，用 `use_skill("ki-memories")`
6. **不要因为退出码非 0 就整批重传**：先读输出分清「哪些失败、为什么」（`FILE_EXISTS` 与网络错处理完全不同）
7. **不要假设 multipart 带图能成功**：客户端已自动改走 tar.gz，手工构造 HTTP 上传必须自己避开
8. **不要默认走 `install-settings` 改用户 `settings.json`**：主路径是本地插件市场；A1 回退仅当实测证明插件 Hook 在目标环境不触发时才用（先 `uninstall` 清理再切换模式，避免同名插件与回退配置并存）

## 相关文档

- 用户向手册（安装 / 逐步操作 / Hook 三阶段细节与排障）：`docs/ki-client.md`
- 包说明与开发：`ki-client/README.md`
- 服务端契约（`/open/v1` 取件、上传、context、事件）：`docs/open-api.md`
