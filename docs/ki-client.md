# ki-client：从远端 ki 取回正文和图片

MCP 只能告诉模型「这篇文档有哪些图、各自的 ref 是什么」，**图片内容本身多数 MCP 客户端显示不了**（会被当成长文本截断）。取字节这件事交给 `ki-client`：它把图片或正文下载到本地，输出绝对路径与 sha256，直接交给编辑器或读图能力。

反过来也能传：把本地 Markdown 目录、或者打包好的知识地图，推到另一台机器上的 ki。

一句话分工：

| 我想… | 用什么 |
|---|---|
| 知道文档里有哪些图、ref 是什么 | MCP 的 `ki_get_module_info`（返回 `images[]`） |
| 把图真正拿到本地 | `ki-client asset get` |
| 把整篇正文连图一起拿走 | `ki-client doc get` |
| 把一组 Markdown 传到远端 | `ki-client upload-dir` |
| 把知识地图装到远端 | `ki-client atlas upload` |
| 把提交记录上报到事件 | `ki-client commit add` |

前提：远端那台机器上的 ki 已开启 HTTP 服务（`ki mcp --http`；要在浏览器里看页面再加 `--web`），并且你有可用的 Token。Token 的签发见 [cli.md 的 `mcp token` 章节](./cli.md#mcp)。

---

## 安装

### 方式一：从 Release 附件装（不需要仓库源码）

```bash
# 最新正式版
npm install -g https://github.com/HACK-WU/kisearch/releases/latest/download/ki-client.tgz

# 指定版本（只有预发布版时 latest 不指向它，把 <主包tag> 换成具体值，例如 v1.3.0-beta）
npm install -g https://github.com/HACK-WU/kisearch/releases/download/<主包tag>/ki-client.tgz
```

### 方式二：源码安装

```bash
git clone git@github.com:HACK-WU/kisearch.git
cd kisearch/ki-client
npm install
npm run build
npm i -g .
```

两点容易踩：

- **必须在 `ki-client` 目录里执行 `npm i -g .`**。在仓库根执行装的是主包 `ki`，不是客户端。
- 装完 `ki-client` 就是一个独立命令，以后升级它不影响 `ki`，反过来也一样。

### 方式三：不安装，直接跑

```bash
node /path/to/kisearch/ki-client/dist/cli.js --help
```

### 装完确认

```bash
ki-client --version    # 输出形如 0.2.0
ki-client --help       # 命令总览
```

需要 **Node ≥ 18**（主包 `ki` 要 ≥ 22.20，两者要求不同）。

---

## 配一个源

源 = 一个远端 ki（地址 + Token），类比 `git remote`。

```bash
# Token 走 stdin：不会进 shell history，也不会出现在 ps 里
echo "$KI_TOKEN" | ki-client remote add prod http://10.0.0.5:7423 --token-stdin

ki-client remote list          # 有哪些源
ki-client remote show prod     # 单个源的详情
ki-client remote remove prod   # 删掉
```

几个行为要知道：

- **配了多个源时，每条命令都必须带 `--remote <名字>`**。这是刻意不设默认源——最常见的误操作是把测试库的东西传到生产。
- 只有一个源时可以省略 `--remote`；也可以用 `KI_REMOTE=prod` 指定默认源。
- 完全没配源时，可以用环境变量做一次性调用：`KI_URL=http://127.0.0.1:7423 KI_TOKEN=ki_xxx ki-client ping`。
- 同名源换地址会**清空旧 Token**，避免把 A 环境的凭据发给 B 环境。换完记得重新配 Token。

---

## 自检：ping

```bash
ki-client ping --remote prod --scope kb
```

它回答四件事：地址通不通、Token 有没有效、服务端是哪一版契约、**取件与上传能力是否开启**（以及单次请求体、单张附件的上限），并列出当前 Token 能访问的库（「授权库」一行）。

- Token **只授权了部分库时必须带 `--scope`**：不带时服务端按 `default` 库判断权限，Token 没授权 `default` 就直接报 403 `OPEN_API_SCOPE_FORBIDDEN` —— 看着像 Token 失效，其实只是没指明库，补 `--scope <你的库>` 即可。
- 想确认自己到底能访问哪些库，就看 ping 成功时的「授权库」一行；ping 本身 403 时响应不含这份清单，只能在 ki 所在机器执行 `ki mcp token list` 查看。

配完源先跑一次；升级服务端或换机器之后也跑一次。报 `CONTRACT_TOO_OLD` 时，原因就在这四项里。

---

## 取图：asset get

```bash
ki-client asset get --remote prod \
  --scope img-demo --group demo \
  --refs shots/composer.png --out ./tmp
```

| 参数 | 说明 |
|---|---|
| `--scope` | 图所在的知识库 |
| `--group` | 图所在文档的 Group（与读文档时一致） |
| `--refs` | 一个或多个 ref，逗号分隔；**一次 1~3 张** |
| `--out` | 落盘目录 |
| `--overwrite` | 允许覆盖已存在的同名文件（默认不覆盖） |
| `--json` | 机器可读输出 |

`ref` 从哪来：`ki_get_module_info` 返回的 `images[].ref`，或 `doc get` 取回的正文里的相对路径。

口径：

- **落盘保留 ref 的相对子路径**：`shots/a.png` → `<out>/shots/a.png`。拍平会让正文里的图片引用全部失效。
- 输出**绝对路径 + sha256**，可直接喂给编辑器或读图工具。
- 单张失败不中断其余，最后统一报告，并以非 0 退出。
- `ref` 如果越出 `--out` 目录（例如被手工写成 `../../etc/passwd`），本地就会拒绝，不会写到别处去。

---

## 取正文：doc get

```bash
ki-client doc get --remote prod \
  --scope wiki --group 部署运维 --relation 灰度发布流程 --out ./docs
```

- 正文还原成 `<out>/<文档名>.md`，文中引用的附件按相对路径一并落盘（目录结构保持原样）。
- **`--relation` 填文档在库里的名字**（导入时的文件名去掉 `.md`），不是正文里的标题；`--group` 也要与库里一致。两者对不上会提示 `OPEN_API_NOT_FOUND`，先用 `ki_get_module_info` 核对再取。同名冲突后来加了后缀的，以导入结果里显示的名字为准。
- **正文与附件分开处理**：正文先保存，附件再逐个取。文中引用的**外链图片取不到属正常现象**（它们不是库内附件），这时退出码会是非 0，但正文已经完整落盘 —— 不要据此判定整体失败。
- `--no-assets` 只取正文、完全不取图（正文里会留下指向缺失图片的引用），此时退出码为 0。
- `--overwrite` 允许覆盖已存在文件。

适合跨机归档、把知识库内容接到别的系统里。

---

## 上传：upload / upload-dir

```bash
ki-client upload --scope kb ./note.md --group wiki --wait     # 单个文件
ki-client upload-dir --scope kb ./docs --group wiki           # 整个目录，保留相对路径
```

只收两类文件：`.md`，以及图片（`.png` / `.jpg` / `.jpeg` / `.gif` / `.svg` / `.webp` / `.ico` / `.bmp` / `.avif`）。**图片放在哪个目录都可以**——`images/`、`screenshots/`、`assets/` 都行，只要正文里的引用路径与它对应得上。其它后缀的文件会被跳过，并告诉你跳过了多少个。

两种上传方式都**保留目录结构**：`upload docs/a.md` 落成 group 下的 `docs/a.md`，`upload-dir ./docs` 同样保留相对层级。这不是装饰——正文里 `./images/x.svg` 这类引用只有在结构完整时才对得上，图片才能跟着落库。

常用参数：

| 参数 | 说明 |
|---|---|
| `--group` | 落点 Group，不存在时自动创建 |
| `--tags` | 逗号分隔的标签 |
| `--lifecycle` / `--ttl-days` | 文档分类与保留期 |
| `--event` | 把上传的文档挂到某个事件上（**先 `ki-client events --event '#N'` 确认能挂**） |
| `--visibility` | 可检索性：`stage`（跟随事件阶段，可单独传）/ `searchable`（可检索，删事件后保留）/ `hidden`（不可检索，删事件时进回收站）。**`searchable` / `hidden` 必须同时带 `--event`**，否则本地直接报错；`stage` 无此限制。不传 = 保留原值（覆盖已有事件文档时旧的指定原样留着） |
| `--wait` | 传完等导入跑完再返回（并据此判断成功与否） |
| `--batch-bytes` | 每批上限，默认 64MB（单批超 32MB 时改用打包通道） |
| `--archive` | 强制走打包通道 |
| `--force` / `--no-state` | 忽略增量状态全传 / 不读不写状态 |
| `--allow-missing-assets` | 正文引用的图片没随包上传时，默认按失败返回；加上它降级为警告 |
| `--prune` | 传完列出「远端库里有、这次目录里已经没有」的文档（只列不删，见下） |

四条机制，不必记，但要知道会怎样：

- **通道自动选择**：根目录的纯 Markdown 走 multipart（最快）；出现子目录或图片、或单批过大时自动改用 tar.gz。历史上 multipart 传图会静默丢附件（服务端已修，现在两条通道都收图片），客户端仍按这个规则选——一次请求带上完整目录层级、少一轮往返。你不用判断。
- **超大批次靠分批**：每批大小受服务端 `mcp.http.uploadMaxBytes` 约束。你给的 `--batch-bytes` 超过服务端上限时，会自动收窄并提示一次。
- **增量是文件级的**：每个文件传成功后立刻记进 `~/.ki-client/state/`，下次只补没记过或内容变了的。**失败的批次不写状态**，重跑同一条命令即可补齐。
- **缺图默认算失败**：正文引用了某张图、但上传的文件里没有它时，服务端不会报错（导入成功、图变死链），所以客户端替你兜住——逐条列出缺失、并按退出码 1 返回。确认这些图本来就不需要，加 `--allow-missing-assets` 即可降级为警告。

### 同步清理：`--prune`

本地删掉的文档，远端库里还留着——`--prune` 在传完之后把这类文档列出来：

```bash
ki-client upload-dir --scope kb ./docs --group wiki --prune
```

- **只列不删**：远端 Token 通道没有删除权限。`--prune` 只打印候选清单和每条的原因，不改动任何文档。
- **什么时候用**：目录长期增量同步（比如知识地图导出后反复推）、库里攒了本地早就不存在的旧文档。
- **目录里什么都没变也能用**：全部文件都没变化时不会重传，但差异照样算一遍。
- **危险情况不会给候选**：一次会删掉库里八成以上的文档、或者你给的路径与库里现有文档重合不到八成时，它只说明原因、不给清单——通常意味着目录选错了一层。
- **怎么删**：到 Web「写入 → 同步清理」勾选确认；或在远端那台机器上执行 `ki import --source <同一目录> --group <组> --prune --yes`（不带 `--yes` 只预览）。
- 服务端太旧（不支持这个查询）会报 `CONTRACT_TOO_OLD`，不会甩一个 404 让你猜。

---

## 事件：events

挂产物到事件（`upload --lifecycle event --event '#N'`）之前，先确认这个事件能不能挂：

```bash
# 查单个：存在 / 是否收口 / 阶段与可见性 / 终态动作（字段保留，不生效）
ki-client events --scope kb --event '#3'

# 还不知道该挂哪个：列出未收口事件（默认 open，可 closed / all）
ki-client events --scope kb --q 登录 --limit 10
```

单个事件回显：

```
事件：    #3 登录页白屏
id：      evt_...
类型：    bug 排查
状态：    未收口（可以挂）
阶段：    已定位（可见性 fts-only：只能全文搜到，语义检索搜不到）
收口动作：keep —— 该类型的历史配置，当前**不再执行**（收口只改档位，不搬文档）
```

三件事必须看：

- **状态**：已关闭的事件不能再挂文档（服务端返回 `OPEN_API_EVENT_CLOSED`）；未收口的事件也不允许删除。查询本身不拒绝已关闭事件——它只是如实回显，否则你分不清「不存在」和「已关闭」。
- **阶段可见性**：`hidden` = 语义与全文都搜不到、`fts-only` = 只能全文搜到、`full` = 都能搜到。挂上去之后这批文档立刻是这个档位，首阶段通常是 `hidden`。
- **收口动作（`terminalAction`）**：字段仍在返回体里，但**已不参与任何行为** —— 收口不再搬文档，文档去留推迟到删除事件时按逐篇可见性判定（可检索保留 / 不可检索进回收站）。历史文档里"`trash` 会进回收站"的说法已作废。

事件不存在时不是报错中断，而是打出可用的未收口清单并返回退出码 1：

```
事件「#99」在 scope=kb 里不存在。
可挂的未收口事件：
  #3  登录页白屏
```

列表参数：`--status`（open / closed / all，默认 open）、`--q`（按标题或 `#编号` 模糊匹配）、`--limit`（1–50，默认 20）。加 `--json` 拿机器可读结果。

> 这条命令**只读**：`--event` 仍要单独传给 `upload`，查询不会把文档挂上去。
> 服务端没这个端点（太旧）时会明确报服务端错误，不会被当成「事件不存在」而给出空清单。

---

## 提交记录：commit add

在开发仓库里把真实提交信息上报到指定事件，不需要手动抄 branch / origin / hash：

```bash
# 默认只报当前 HEAD
ki-client commit add --scope kb --event '#3'

# 需要补报时显式给范围（从旧到新），或按时间
ki-client commit add --scope kb --event '#3' --range main..HEAD
ki-client commit add --scope kb --event '#3' --since '2026-12-15 09:00'

# 单条覆盖提交说明（不能与 --range / --since 同用）
ki-client commit add --scope kb --event '#3' --description 'fix: 支持提交记录自动上报'
```

- 自动读取本地 git 的当前分支、`origin`、完整 hash、提交时间与提交信息；`--repo <目录>` 可指定仓库目录（默认当前目录）。
- `origin` 自动转成可点击地址：SSH 会转成 HTTPS；URL 里的账号 / 口令 / token 会被去掉；与事件已有 `origin` / 分支不一致时会报错，不会覆盖已有值。
- 一个事件固定使用同一个 `origin` 与同一个分支；换仓库或分支会报冲突。
- 同一事件重复上报同一个提交不会新增第二条，只会提示「已存在」；补报范围中途失败会停止并列出成功 / 失败项，重跑同一条命令即可续传。
- 单条提交说明上限 1000 字；超过上限会在发送前拦截并提示缩小范围或用 `--description` 单条覆盖。
- 必须显式传 `--scope` 与 `--event`，并使用可写 Token；需要服务端已开启上传接口并支持提交记录上报。
- 加 `--json` 可拿结构化结果（新建 / 已存在 / 失败项）。

---

## 知识地图：atlas upload / status / get

图集是「单页 HTML 的 zip」（由 `project-atlas` 之类流程打包出来）；`atlas get` 取回的是它的
**md 副本**（md + 图片，不含 html），落到项目工作空间的统一目录。

```bash
ki-client atlas upload --remote prod --scope prod --file dist/atlas.zip
ki-client atlas status --remote prod --scope prod
ki-client atlas get --remote prod --scope prod-atlas     # 落 <项目根>/.ki-atlas/prod-atlas/
```

- **重复执行是安全的**：upload 先比对服务端已装包的指纹，一致就跳过（输出「已是最新」、退出码 0）；`--force` 才无条件重传。这条不依赖本地状态，别人传过一版也不会误跳。
- **一次一整包，不支持分片**。包上限读 `ping` 回显（当前 20MB），超了本地就报错，不会白传一遍。
- **装完页面立刻可见**：Web 的「知识地图」页读的就是这份数据，不用重启。
- **两个指纹别搞混**：`sha` 是图集 HTML 的指纹，`包指纹` 才是你传的那个 zip 的 sha256（可用 `sha256sum dist/atlas.zip` 核对）。
- **回滚**：重新上传上一版包即可，服务端保留一版在 `archive/`。
- 服务端太旧（不支持图集远程部署）会报 `CONTRACT_TOO_OLD` 并提示升级，不会甩一个 404 让你猜。

`atlas get` 的额外口径：

- 落点是 `<项目根>/.ki-atlas/<图集库>/`（项目根 = git root，无 git 用当前目录；`--out` 覆盖整个目录），与 `atlas-deploy` 导出的 md 是同一个目录
- **跳过判据是 `mdDigest`**（服务端「知识地图」目录的内容指纹），不是 `packageSha256`：图集更新不等于 md 重导
- 只下 md + 图片，不含 `atlas.html`；本地多一个 `manifest.json` 账本；`.ki-atlas/` 不进 git
- 远端 `capabilities.atlas.download=false` 时报 `CONTRACT_TOO_OLD`（开 `mcp.http.downloadApi` 或升级服务端）

---

## 启动注入上下文：context

`context` 读取某个物理库在 ki 上配置的「启动注入上下文」，装配口径由服务端唯一入口 `buildContextBundle` 产出，包含「当前知识库」声明 + 五块（共六块；空块不显示标题）：

0. **当前知识库**（恒非空首块）：当前项目对应的 ki 知识库 `<scope>` 及「调用 ki_search、ki_recall、ki_ask 时 scope 传该库名」的提示；空库也注入这一块
1. **规则**（含全局 `__global__` 规则）
2. **关联知识库**
3. **关联资源目录**（只列资源名和「可用 `ki_ask` 查」提示，不塞长摘要）
4. **最近 24 小时更新的事件**（只列 `#号 + 标题 + 当前阶段`，最多 10 条，不含描述）
5. **知识视图**（该库所属视图及成员提示）

```bash
ki-client context --scope kisearch                     # 指定物理库（显式 --scope 优先，不做目录反查）
ki-client context --cwd /root/project                  # 按目录反查库（缺省 cwd = 当前目录）
ki-client context --cwd /root/project --raw            # 只输出纯文本 block（供脚本拼接）
ki-client context --cwd /root/project --set-scope <库> # 把目录写进映射（需可写 Token）
ki-client context --cwd /root/project --create-scope <新库> --set-scope <新库>  # 先建库再写映射
```

约定与边界：

- **输出**：默认输出 JSON（含 `scope`、`source`、`block`、`sections`（六块分块原文，含 `scope` 首块）、`views`），`--raw` 只输出 `block` 文本。
- **目录匹配是精确等值**：服务端把归一化后的 `cwd` 与 `shared.targetDirs.byScope` 里的映射目录做精确比对（`path.resolve` 后等值，不做子目录前缀包含）。在仓库子目录读取时要传仓库根目录（Hook 会自动向上找 `.git` 根目录）。
- **一库一目录、一目录一库**：一个 `scope` 只保存一个主目录，**同一 `scope` 再次 `--set-scope` 会覆盖它原来的目录**（接口返回的 `previous` 字段是旧路径）；同一目录分配给两个不同的库会被 `400` 拒绝。
- **未命中不回落 `default`**：目录未命中时服务端返回 `200 + unmatched: true`，CLI 在 stdout 打印完整 JSON、stderr 打印映射候选提示，**退出码为 1**（脚本里看到退出码 1 先看是不是 `unmatched`，不要当网络故障）。
- **权限**：读取只需**只读 Token**（服务端开启 `downloadApi`）；`--set-scope` / `--create-scope` 写入需要**可写 Token**（`uploadApi`），视图名不支持（必须用物理库名）。

## 会话启动 Hook：hook

`hook` 把 `context` 的启动上下文（当前知识库 + 五块，共六块）通过宿主的 Hook 机制自动送进对话上下文，省去每次开会话手动召回规则。

- **支持的宿主** 包括 CodeBuddy、Codex CLI 和 Desktop、Qoder 及 Qoder CN。选择对应的名称安装即可。
- **本地目录也按 Agent 隔离**：每个 agent 的插件市场包、入口脚本、安装记录、会话状态与日志全部放在 `~/.ki-client/hook/<agent>/` 内（0700 目录、0600 文件），卸载某个 agent 不会碰到其它 agent 的文件。

### 命令一览

```bash
# <agent> 必填：codebuddy | codex | kimi | qoder | qoder-cn；省略或不支持的名字报 USAGE，不写任何文件
ki-client hook install codebuddy --remote local        # 安装（首选：本地插件市场，不改用户 settings.json）
ki-client hook install qoder --remote local            # Qoder 国际版（qodercli → ~/.qoder）
ki-client hook install qoder-cn --remote local         # Qoder CN（qoderclicn → ~/.qoder-cn；缺失时回退 qodercli --config-dir）
ki-client hook doctor codebuddy [--cwd <路径>] [--json] # 自检当前目录会命中哪个库、裁剪后多大、预览注入文本
ki-client hook status codebuddy [--json]                # 查看安装模式、源、预算与最近执行结果

ki-client hook uninstall <agent>                      # 卸载插件并注销自有市场（仅注销来源指向本 agent 目录的），保留凭据与目录映射

# settings 级 Hook（CodeBuddy 的 A1 回退 / Qoder 双入口通道）：
ki-client hook install-settings codebuddy --remote local  # 幂等合并写用户级 settings.json（卸载时精准只删本工具条目）
ki-client hook install-settings qoder --remote local      # 写 ~/.qoder/settings.json（IDE 只读 settings，不保证加载插件目录）
ki-client hook install-settings qoder-cn --remote local   # 写 ~/.qoder-cn/settings.json
```

### 安装机制与 `hooks.json`（以 `codebuddy` 为例）

- **首选本地市场插件**：安装器在 `~/.ki-client/hook/codebuddy/marketplace/` 生成标准本地市场（`.codebuddy-plugin/marketplace.json` 与 `plugins/ki-context/`），调用官方 `codebuddy plugin marketplace add ... -n ki`、`codebuddy plugin marketplace update ki` 和 `codebuddy plugin install ki-context@ki -s user` 安装并 `enable`；若插件已安装则改走 `codebuddy plugin update ki-context@ki` 刷新宿主缓存。市场与插件版本号带模板内容哈希（如 `0.1.0+a1b2c3d4`），入口或配置模板变化时版本随之变化，重跑同一命令即可幂等升级，且不动 `~/.codebuddy/settings.json`。
- **生效时机**：新建对话窗会话生效；已打开的会话可执行 `/reload-plugins`（Qoder 为 `/plugins reload` 或重开会话）。
- **入口执行方式**：`hooks.json` 用 `ELECTRON_RUN_AS_NODE=1 "${CODEBUDDY_NODE_BIN:-node}"` 调用插件内 `hook.mjs`（CodeBuddy 宿主自带 Node，不依赖 GUI 环境 PATH 里的 node），进程内直接调 `runHookForAgent`（不 spawn `ki-client` 子进程，不写 stderr，写完 stdout 立即 `process.exit(0)` 防 HTTP keep-alive 连接池拖住退出）。
- **`SessionStart` 的 `matcher` 固定为 `""`**：因为需要在宿主抛出 `source="compact"` / `"resume"` 时也能进脚本记欠账；写 `"startup"` 会被宿主在进脚本前过滤掉。
- **多源**：配了多个源时必须用 `--remote <源>`（或环境变量 `KI_REMOTE`）在安装时指定一次；源名保存在 `~/.ki-client/hook/<agent>/install.json`（**只存源名，绝不存 Token**，Token 仍从 `~/.ki-client/config.yaml` 读取）。
- **Windows**：不依赖 `${CODEBUDDY_PLUGIN_ROOT}` 在 shell 里的展开，改用绝对正斜杠路径；若安装路径含 `"`、`` ` ``、`$` 或中文双引号会被拒绝并提示换目录。注意命令仍采用 `ELECTRON_RUN_AS_NODE=1 ...` 的 POSIX 环境变量前缀语法（依赖宿主在 Windows 上使用 bash/MSYS 执行 hook），本机仅在 Linux 实机验证过，Windows 实机未验证。

### 宿主对照

| agent | 宿主 CLI | 配置根（环境变量可覆盖） | 默认通道 | 启动事件入参 | 备注 |
|---|---|---|---|---|---|
| `codebuddy` | `codebuddy`（`CODEBUDDY_BIN`） | `~/.codebuddy` | 插件市场 | `source`，无 `cwd` 时用 `CODEBUDDY_PROJECT_DIR` / `process.cwd()` | 首版实现，见上节 |
| `codex` | `codex`（`CODEX_BIN`） | `~/.codex`（`CODEX_HOME`） | 本地插件市场 | 会话工作目录 | CLI 和 Desktop 均需检查 Hook 信任状态 |
| `qoder` | `qodercli`（`QODER_BIN`） | `~/.qoder`（`QODER_CONFIG_DIR`） | 插件市场（CLI 主通道） | `source`（`startup`/`resume`/`clear`/`new`/`compact`）+ `cwd`/`session_id` | 国际版 |
| `qoder-cn` | `qoderclicn`（`QODERCN_BIN`），缺失回退 `qodercli --config-dir` | `~/.qoder-cn`（`QODERCN_CONFIG_DIR`） | IDE：`install-settings`；CLI：插件市场 | CLI 用 `source`；CN IDE 用 `type`（当前传 `startup`）+ `cwd`/`session_id` | 与 `qoder` 共享实现，独立配置根与状态目录 |
| `kimi` | Kimi Code CLI / Desktop（共用配置根） | `~/.kimi-code`（`KIMI_CODE_HOME`） | `config.toml` 托管块 | `source`（`startup`/`resume`）+ 提问文本块 + 结束回答 | 不支持 `install-settings`；CLI / Desktop 不区分 |

```bash
ki-client hook install qoder --remote local          # Qoder 国际版：qodercli 插件市场
ki-client hook install qoder-cn --remote local       # Qoder CN：qoderclicn（或回退 qodercli --config-dir）
ki-client hook install-settings qoder-cn --remote local  # Qoder CN IDE 建议走 settings 级 Hook（与插件通道二选一）
ki-client hook uninstall qoder-cn                    # 卸载插件 + 摘除 settings 条目 + 注销自有市场
ki-client hook status qoder-cn --json                # 安装模式、configRoot、pluginListedInQoderCn
ki-client hook doctor qoder-cn --cwd <项目目录>       # 自检：归一目录、命中库、注入字节
```

### Codex CLI 和 Desktop

在运行 Codex 的环境里安装。需要支持 `codex plugin` 命令的 Codex CLI。CLI 与 Desktop 使用同一个 `CODEX_HOME` 时，只需安装一次。以下示例用 `local` 作为已配置的源名。

```bash
ki-client hook install codex --remote local
ki-client hook doctor codex --cwd /path/to/project
ki-client hook status codex --json
```

1. 在 CLI 输入 `/hooks`，或打开 Desktop 的「设置 → Hooks」。审阅 `ki-context@ki-client` 的 Hook 列表，确认信任后新建会话。更新插件后可能需要重新审阅（新增的工具调用前钩子同样需要信任）。
2. `doctor` 检查当前目录能否取到上下文。未绑定时按提示绑定项目根目录。独立 Git 工作树只使用自己的目录绑定。
3. `status` 显示插件是否已安装、启用和最近执行记录。启用后仍需审阅，看到 `injected` 表示脚本已输出上下文。若没有记录，先确认两端的配置目录、Hook 信任状态以及 Node 和 ki-client 的安装位置。移动安装位置后请重新安装插件。
4. 新建会话时注入一次，压缩或恢复后在下一次提问时补充一次。普通连续提问不会重复取件。目录未绑定或服务离线时对话照常继续。
5. 会话记忆开启「检索 + 场景判断」或「完整」后，后台筛选出的补充记忆会在最早可用的时机送达：工具调用前（只补充参考上下文，不改工具输入与权限）、准备结束时（可能请求一次复核续跑，仅一次）或下一次简短输入/恢复；同一批只投一次。结束续跑会增加少量模型消耗：可在安装记录的 `install.json` 设 `stopContinue: false`，或设环境变量 `KI_HOOK_STOP_CONTINUE=0` 关闭续跑（仍保留回复采集）；工具调用前钩子可在 `/hooks` 中单独停用。

**切换配置时**，Codex Hook 仍使用安装时的配置文件和数据目录。若 `status` 返回 `doctorBlocked`，`doctor` 会停止预览并返回退出码 1。按提示处理后再试。

- 切换了 `KI_CLIENT_CONFIG` 或 `--config` 时，比较 `installedConfig` 和 `currentConfig`。检查原安装请用 `--config` 指向原文件。要使用新配置，请在新配置下重跑安装命令。
- 迁移 `KI_HOOK_HOME` 或 `CODEX_HOME` 时，请先恢复原目录并卸载，再切换目录安装。
- 旧版没有安装路径记录时，确认当前配置后重装插件。若事件与命令不匹配，本次注入会跳过，Hook 日志会记录 `invalid-stage`。

Codex 仅提供插件安装方式，不支持 `install-settings`。卸载使用 `ki-client hook uninstall codex`，保留 KI 凭据、目录绑定和历史日志。

### Qoder / Qoder CN 适配（`qoder` / `qoder-cn`）

- **双构建**：`qoder` → CLI `qodercli`（`QODER_BIN` 可覆盖），配置根 `~/.qoder`（`QODER_CONFIG_DIR` 可覆盖）；`qoder-cn` → CLI `qoderclicn`（`QODERCN_BIN` 可覆盖），配置根 `~/.qoder-cn`（`QODERCN_CONFIG_DIR` 可覆盖）。`qoderclicn` 不在 PATH 时自动回退 `qodercli --config-dir <CN 配置根>`（实测 `qodercli` 不识别 `QODERCN_CONFIG_DIR`，因此所有调用都显式带 `--config-dir`）。
- **插件通道（CLI 主通道）**：在 `~/.ki-client/hook/<agent>/marketplace/` 生成 `.qoder-plugin/marketplace.json`（`name: ki`、`owner`、`plugins[].source: ./plugins/ki-context`）、`plugins/ki-context/.qoder-plugin/plugin.json`、`hooks/hooks.json` 与 `hook.mjs`，然后依次调 `--config-dir <root> plugins marketplace add <dir>`（已存在不阻断）→ `plugins marketplace update ki` → `plugins install ki-context@ki -s user --json`（已装改 `plugins update`）→ `plugins enable ki-context@ki -s user`。`hooks/hooks.json` 保留外层 `hooks` 键，事件为 `SessionStart` / `UserPromptSubmit` / `PreCompact` / `Stop` / `SessionEnd` 五个，命令为 `node "${QODER_PLUGIN_ROOT}/hook.mjs" <event>`（`${QODER_PLUGIN_ROOT}` 由 shell 展开、必须双引号），显式设置秒级超时。从旧版升级后需重跑一次 `hook install`（或 `hook install-settings`）并开启新会话，宿主才会加载新增的 `Stop` / `SessionEnd` 事件。Windows 下 CLI ≥ 1.1.88 用 exec form（`command: node` + `args`），更旧版本走 shell 形式（Windows 实机未验证）。
- **settings 通道（Qoder CN IDE 主路径 / 回退）**：Qoder 官方 IDE 文档（`docs.qoder.cn/user-guide/hooks`）只列 `~/.qoder-cn/settings.json` 与项目 `.qoder/settings*.json` 作为 Hook 配置来源，**未说明 IDE 是否加载 `~/.qoder-cn/plugins` 下的插件 Hook**；两入口共用同一份 `settings.json`、各入口只执行自身支持的事件。`install-settings qoder|qoder-cn` 用绝对路径写入上述五个事件（settings 里没有 `${QODER_PLUGIN_ROOT}`），写前备份，卸载时只摘除 command 指向本 agent `hook.mjs` 的组，保留 `mcpServers` / `enabledPlugins` / 其它 hooks。**插件通道与 settings 通道会重复注入，二选一**（先 `uninstall` 再切）。
- **事件入参差异**：CLI `SessionStart` 用 `source`（`startup`/`resume`/`clear`/`new`/`compact`）；Qoder CN IDE `SessionStart` 用 `type`（当前传 `startup`）。适配器两种字段都读：`compact`/`resume` 只记欠账，其余直注。两入口都必有 `cwd` 与 `session_id`；目录归一链为 `payload.cwd` → `QODER_PROJECT_DIR` → `QODER_CWD` → `process.cwd()`，再向上找 `.git` 根。Qoder 没有 `is_internal_continuation` 字段，`UserPromptSubmit` 按真人提问处理。
- **输出形状**：只用 `hookSpecificOutput: { hookEventName, additionalContext }`（必须带 `hookEventName`），不带顶层 `continue`/`decision`；恒 exit 0（Qoder 对 `UserPromptSubmit` exit 2 会阻断本轮提交）。
- **卸载**：`plugins uninstall ki-context@ki -s user` → 仅当 `plugins marketplace list --json` 中 `ki` 的来源路径精确等于本 agent `marketplaceDir` 时 `plugins marketplace remove ki` → 清理 `<configRoot>/plugins/cache/ki`（宿主只打 `.orphaned_at` 不删，且仅当 `ki` 市场确认是本 agent 自有时才清）与 agentHome 内自有文件；不碰其它市场（如 `qoder-plugins`）和另一 Qoder agent 目录。
- **已实测行为（2026-12-25，本机 `qodercli 1.2.5`，默认根 `~/.qoder` 已登录）**：`hook install qoder` 后 `qodercli -p` 首轮模型能复述绑定库 scope；transcript（`~/.qoder/projects/<cwd-slug>/<session_id>.jsonl`）出现 `attachment` 记录 `hookEventName: SessionStart` 与 `<ki-context scope="…">` 全文；`/compact` 只生成 `<state>/<sid>.json.debt` 不注入，下一次 `-p -c` 提问自动补投并清欠账；`hook status/doctor` 显示 `pluginListedInQoder=true` 与注入字节；`hook uninstall qoder` 后插件、市场、缓存零残留。**注意**：`qodercli -p -c` 每一轮都会被宿主当作 resume 触发一次 prompt 补投（交互式 TUI 下应只在恢复/压缩后触发一次，需以 TUI 实测为准）。Qoder CN 根（`~/.qoder-cn`）已验安装/清单/卸载与 settings 写入，真机会话注入因本机该根未登录未验（`qodercli --config-dir ~/.qoder-cn -p` 返回 `Not logged in`）。

### Kimi Code 适配（`kimi`）

```bash
ki-client hook install kimi --remote local
ki-client hook doctor kimi --cwd /path/to/project
ki-client hook status kimi --json
ki-client hook uninstall kimi
```

- **安装方式**：Kimi 没有非交互的插件安装命令，因此 `hook install kimi` 会在 `KIMI_CODE_HOME/config.toml`（默认 `~/.kimi-code/config.toml`）末尾写入一段带起止注释的托管 Hook 块；段外的其它配置和你自己写的 Hook 一字不动。卸载只删除这段托管块。
- **生效时机**：文件监听开启（默认开启）时保存即对运行中的会话生效；若你设置了 `KIMI_CODE_WATCH=false`，需在 Kimi 里执行 `/reload` 或新建会话。
- **切换配置目录**：`status` 和 `doctor` 会核对当前 `KIMI_CODE_HOME` 是否与安装时一致；不一致时返回 `doctorBlocked` 并退出 1。请先恢复原 `KIMI_CODE_HOME` 卸载，再在新目录下安装。
- **异常保护**：若文件里残留半段 ki-client 标记或标记重复，安装会拒绝写入并提示先修复，不会覆盖原文件。

### 各宿主会话记忆能力对照

会话记忆轮次上报由各端共用一套上报流程，但需要同时满足：远端 ki 为支持多宿主会话记忆的版本、目录已绑定且已开启会话记忆授权。未满足时仅执行基础三阶段注入，不上报对话轮次。各端 `status --json` 的 `capabilities` 字段会列出当前档位与受限原因。

| 宿主 | 基础三阶段注入 | 问答轮次上报 | 工具前尽早投递 / 结束续跑 |
|---|---|---|---|
| `codex` | 支持 | 支持 | 支持（沿用既有设置与开关） |
| `kimi` | 支持 | 支持（提问、回答自动配对；归属不清时不猜配） | 不支持工具前注入（宿主未开放该事件上下文注入）；续跑默认不启用 |
| `qoder` / `qoder-cn` | 支持 | 支持（仅在无歧义时配对） | 暂不启用（需逐端验证后再开放） |
| `codebuddy` | 支持 | **受限**：官方结束事件不提供回答正文，不读取本地完整会话记录补造回答 | 暂不启用 |

服务端按来源宿主隔离会话：同一个会话编号在不同客户端下互不影响，已整理生效的记忆可在授权范围内跨客户端检索召回，原始对话保留在各自的来源会话中。

### 注入行为（三阶段闭环）与预算参数

| 宿主触发 | Hook 行为 | 是否请求服务端 |
|---|---|---|
| 首次启动 `SessionStart`（`source` 非 `compact`/`resume`） | 按目录向上找 `.git` 根查映射 → 注入当前知识库 + 五块内容（共六块；带 2s 去重窗与在途拉取去重，重复触发跳过但保留欠账给后续 prompt 补投） | 发 1 次（约 3s 超时） |
| 合法 JSON 的启动事件但缺有效 `session_id` | 降级为无状态直查注入（不写会话状态文件） | 发 1 次 |
| `PreCompact` 或 `SessionStart(compact/resume)` | **只原子写入本地欠账标记文件**（`<state>/<sid>.json.debt`，并同步展示用 `profileStale`），不注入 | 不发（纯本地毫秒级） |
| 下一次真人提问 `UserPromptSubmit`（有欠账、`is_internal_continuation` 非 true） | 补投一次并清欠账（并发同时触发同一笔欠账时最多一个进程投递）；网络/超时/权限失败保留欠账下次再试 | 有欠账才发 |
| 无欠账的普通提问、`is_internal_continuation: true`、无 `session_id` 的提问、空 stdin 或非 JSON 对象 stdin | 直接放行 `{}` | **不发（零网络）** |

- **欠账不丢、不重复消费、不被旧请求误清**：欠账真源是原子落盘的 `.debt` 标记文件（内含唯一 token）；写欠账时即使 600ms 内没抢到会话锁也会无锁原子写标记兜底。所有 HTTP 请求都在文件锁外执行；锁只用于极短的本地去重占位与结果落盘（锁文件含属主 token，释放时只删自己的锁）。请求完成落盘前在短锁内严格按欠账 token 比对结算：若拉取期间发生了新的压缩欠账（token 变化），**不投递旧结果也不清新欠账**；若该笔欠账已被并发同伴消费清除，**不重复投递，也不因本轮报错重新写欠账**。
- **成功即清欠账**：只要 `/open/v1/context` 正常返回该目录已匹配的结果（哪怕内容块全空，物理库仍含「当前知识库」首块），就清掉欠账，后续提问恢复零请求；`unmatched`（目录确实没绑库）属于确定性结果也清欠账并跳过，避免未绑定项目每次提问都重试。目录未命中**绝不回落 `default`**。
- **默认参数与调整**：默认预算 **9000 UTF-8 字节**（超限时按优先级裁剪并标注完整查询方式：**先保「当前知识库」首块**，再 rules → links → views → resources → events 减条；若 `sections` 全空而原始 `block` 非空超预算则回退截断 `block`；未超预算与 `context` 的 `block` 一致）、单次请求超时 **3000ms**。可在对应 agent 的 `~/.ki-client/hook/<agent>/install.json` 里改 `maxBytes` / `timeoutMs`（改完无需重装，下次触发即生效；`timeoutMs` 有效区间收敛在 50–6000ms；`install` 默认会写回默认值）。旧版 ki-client 不识别 `sections.scope`，超预算裁剪时 scope 声明会丢，升级后恢复。
- **Token 权限**：日常 Hook 注入只调只读接口 `GET /open/v1/context`，**只读 Token 即可**；只有绑定目录映射（`--set-scope`）才需要可写 Token。Hook 永远不会自动执行 `--set-scope` 或 `--create-scope`。

### 安全与排障

- **不读工作区配置**：源、Token、预算只认 `~/.ki-client/` 下的文件与环境变量，绝不读项目目录里的任何配置文件（防止 clone 恶意仓库劫持远端地址）。
- **失败不打扰对话**：目录未绑定、Token 失效、服务超时或任何内部异常，Hook 都返回 `{}` 并以退出码 0 结束，不往 stderr 打堆栈、不在聊天里刷警告。排查用 `ki-client hook status <agent>` 看最近结果摘要，或看 `~/.ki-client/hook/<agent>/logs/hook.log`。
- **怎么确认真的注入了**：新开会话直接问模型「启动上下文里有哪些规则或最近 24h 事件」。在 IDE 5.1.1 中也可以查对应会话 transcript JSONL 里的 `<system-reminder data-role="hook" data-hook-event="...">` 块。Qoder 系可查 `~/.qoder/projects/<cwd-slug>/<session_id>.jsonl`（CN 为 `~/.qoder-cn/projects/...`）里的 `attachment` 记录（`hookEventName` + `additionalContext`），或看 `~/.ki-client/hook/<agent>/logs/hook.log` 的 `outcome=injected` 与 `hook status <agent>` 的 `recentRuns`。
- **Qoder 排障**：`qodercli -p` 返回 `Not logged in` → 先在该配置根登录（`qodercli` 与 `qodercli --config-dir ~/.qoder-cn` 是两个独立登录态）；`qoderclicn` 不在 PATH 时 `qoder-cn` 会自动回退 `qodercli --config-dir <CN 根>`（`qodercli` 不识别 `QODERCN_CONFIG_DIR`，所以命令里都显式带 `--config-dir`）；`install-settings` 与插件通道不要同时启用（会重复注入），切换时先 `hook uninstall <agent>`；`install-settings` 卸载后 `settings.json` 的 `hooks` 下可能留空数组键（不影响执行）。
- **Web 预览与 Hook 的差异**：Web「记忆」页「上下文预览」分段（2026-12-25 自 AI 资源迁入）展示的是完整六块（含「当前知识库」首块）；Hook 在内容超过预算（默认 9000B）时会按优先级裁剪并附裁剪说明（首块「当前知识库」最先保留）。
- **A1 `settings.json` 回退卸载安全性**：`hook install-settings codebuddy` 写入前会备份原 `settings.json` 到 `~/.ki-client/hook/codebuddy/settings.backup-*.json`；`hook uninstall codebuddy` 只移除 command 指向本工具 `hook.mjs` 的条目，保留其他插件/手写 hooks 和所有其它顶层键。注意 CodeBuddy 的 `hooks` 若按事件合并而非覆盖，回退模式下重复安装是幂等的，但建议不要同时启用同名插件与回退配置（先 `uninstall` 清理再切换模式）。
- **headless（`codebuddy -p`）限制**：压缩后的补投靠 `UserPromptSubmit` 触发，官方实测该事件在 CLI `<2.185.0` 的 headless `-p` 模式下不触发；日常 IDE 交互对话窗正常使用不受影响。

---

## 配置文件与凭据

`~/.ki-client/config.yaml`（目录权限 `0700`、文件 `0600`），**里面有明文 Token，不要提交到仓库**：

```yaml
version: 1
remotes:
  prod:
    url: "http://127.0.0.1:7423"
    token: "ki_xxxx"
  test:
    url: "http://10.0.0.7:233"
    token: "ki_yyyy"
```

- 路径优先级：`--config` > `KI_CLIENT_CONFIG` > `~/.ki-client/config.yaml`
- **不读取工作区里的配置文件**——避免 clone 别人的仓库后连到对方的源。
- Token 优先级：`KI_TOKEN_<源名大写>` > 配置文件里的 `token` > （仅单源时）`KI_TOKEN`

---

## 出错了怎么补救

| 提示 | 含义与出路 |
|---|---|
| `NO_REMOTE_SPECIFIED` | 配了多个源但没指定用哪个 → 加 `--remote`，或设 `KI_REMOTE` |
| `UNKNOWN_REMOTE` | 源名不存在 → `ki-client remote list` 看可用源 |
| `TOKEN_MISSING` | 该源没有可用 Token → `echo "$T" \| ki-client remote add ... --token-stdin`，或设 `KI_TOKEN_<源名>` |
| `REMOTE_UNREACHABLE` | 连不上 → 先 `ping`；跨机检查防火墙与端口 |
| `CONTRACT_TOO_OLD` | 服务端缺能力：没开取件接口、没开上传接口、不支持图集远程部署，或不支持提交记录上报 → 升级服务端，或请运维打开对应开关 |
| `FILE_EXISTS` | 目标文件已存在 → 加 `--overwrite` |
| `GIT_ERROR` | 读取本地 git 失败（不是仓库、detached HEAD、没有 origin、没有提交等）→ 按提示修正仓库状态，或改用 MCP 上报 |
| `CONFIG_INVALID` | 配置文件解析或结构不对 → 按提示修正；未知配置项不会被静默忽略 |
| `OPEN_API_SCOPE_FORBIDDEN` | Token 未被授权访问这个库。**最常见的原因是命令里根本没带 `--scope`**（服务端按 `default` 库判断权限）→ 补上 `--scope <你的库>` 重试；403 时的响应不含授权清单，要看清单得在 ki 所在机器执行 `ki mcp token list` |
| `OPEN_API_NOT_FOUND` | 取件时 `--group` / `--relation` 与库里的落点对不上（`--relation` 是文档名，不是正文标题）；上传时路径或接口不对；`events` 时说明服务端没有该端点（太旧），不是事件不存在 |
| `OPEN_API_EVENT_NOT_FOUND` | 事件编号不存在 → 输出里已附可用未收口清单；确认 `--scope` 传对，或改用清单里的编号 |
| `OPEN_API_TOKEN_READONLY` | 用的是只读 Token，不能上传 / 上报 → 换读写 Token，或让管理员执行 `ki mcp token update <id> --read-write` |
| `OPEN_API_SCOPE_READONLY` | 目标库被设成只读 → 让管理员执行 `ki scope readonly <库名> --off` |
| `OPEN_API_EVENT_RECORD_INVALID` / `OPEN_API_EVENT_COMMIT_ORIGIN_MISMATCH` / `OPEN_API_EVENT_COMMIT_BRANCH_MISMATCH` / `OPEN_API_EVENT_COMMIT_LIMIT_EXCEEDED` | 提交记录字段非法、仓库 / 分支与事件已有值冲突、或单事件超过 100 条上限 → 按错误正文修正；冲突时核对事件号与仓库 / 分支 |
| `SERVER_ERROR` | 服务端返回非 2xx → 输出里带具体错误码与出路 |

更细的服务端错误码见 [open-api.md](./open-api.md)。

---

## 限制与前提

- 远端必须开启 HTTP 服务；取件与上传是**两个独立开关**（`mcp.http.downloadApi` / `mcp.http.uploadApi`，默认都开）。运维可能只关其中一侧：例如只关上传（防止外部写入污染库），取件仍然可用。
- 关闭时对应端点直接 404，`ki-client` 会报 `CONTRACT_TOO_OLD` 而不是让你以为是路径写错。
- 一次取图最多 3 张；图集包最大 20MB；单次上传批次受服务端请求体上限约束。
- 客户端不设默认源，也不猜测你想连哪台机器。

---

## 相关文档

- [open-api.md](./open-api.md) —— 底层 HTTP 契约（`/open/v1/*`），不想装客户端时用 `curl` 也能做完同样的事
- [mcp-tools.md](./mcp-tools.md) —— `ki_get_module_info` 如何返回 `images[]` 与 `ref`
- [cli.md](./cli.md#mcp) —— 签发 Token、查看 MCP 服务状态
- [ki-client/README.md](../ki-client/README.md) —— 子包自述（开发向：构建、测试、实现取舍）
