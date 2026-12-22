---
name: atlas-deploy
description: 把 project-atlas 生成的图集包部署进 kisearch：校验压缩包形状、用 ki atlas upload 装机、把图集导出成 Markdown 同步给 AI 检索、验完再收工。触发："部署图集"、"上传知识地图"、"把图集装进 kisearch"、"图集同步给 AI"、"atlas deploy"、"ki atlas upload"。
---

# 图集部署（atlas-deploy）

> **一句话**：`project-atlas` 负责「画什么、怎么讲」，本 skill 负责「装进哪个库、怎么验、为什么装不上」。

## 概述（AI 说明层）

- **目的**：补上「图集画完了怎么装进 kisearch」这一步，避免 agent 自己拼命令、漏校验、装完不验。
- **功能**：包形状校验（唯一 html / baked / 无外链 / 体积）→ 本地副本落 `<项目根>/.ki-atlas/<图集库>/`（导出或 `ki-client atlas get`）→ `ki atlas upload` 装机到**图集库** → 把本地 md 导入图集库的「知识地图」group → `ki atlas link` 把图集库加入主库所在视图并补授权 → 写主库永久规则（`permanent: true`）+ 刷 AGENTS.md 大纲 → 四步验证 → 按错误码排障 → 红线清单。
- **使用场景**：本地或远端 agent 拿到 `project-atlas` 产物后要上架；**要让 AI 也能检索图集内容**；图集装不上要定位；回滚上一版。
- **不适用**：普通文档上传（用 `ki-client` 的 `upload` / `upload-dir`）、图集怎么画（用 `project-atlas`）。

## 核心约定：主库 ↔ 图集库（2026-11-27）

一个主库对应一个图集库，**图集包与 md 副本都只落图集库**：

| 主库（`--scope`） | 图集库（实际落点） |
|---|---|
| `kisearch` | `kisearch-atlas` |
| `monitor` | `monitor-atlas` |

- 默认按 `<主库>-atlas` 推导；`config.yaml` 的 `atlas.mappings` 可显式覆盖（`ki_scope_list` 会返回 `atlas` 字段）
- `--atlas-scope <库>` 跳过推导，直接指定落点
- 过渡期 `--legacy-scope` 保留旧语义（`--scope` 即落点库），下一大版本移除
- 主库页 `/atlas` 自动回落到图集库；图集库加入主库视图后 AI 才能检索到

## 0. 速览

```
本地副本在 <项目根>/.ki-atlas/<图集库>/
├─ 已有且 mdDigest 与远端一致 → 直接复用（不重复导出、不重复下载）
├─ 没有或版本旧
│  ├─ 生成侧有图集目录 → export_markdown.py 导出到该目录（§2.3）
│  └─ 部署机只有 atlas.zip → ki-client atlas get 从远端取回（§3.0）
└─ 然后
   ├─ ① 校验包形状（§2.2：根目录唯一 html、baked、无外链、体积）
   ├─ ② 定主库（--scope kisearch），图集库自动推导为 kisearch-atlas
   ├─ ③ ki atlas upload --scope <主库> --file dist/atlas.zip   （§3.1）
   ├─ ④ ki import --scope <图集库> --source <项目根>/.ki-atlas/<图集库> --group 知识地图 --prune（§3.2）
   ├─ ⑤ ki atlas link --scope <主库>（自动发现视图 + 补授权）（§3.3）
   ├─ ⑥ 写主库永久规则（`permanent: true`）+ 刷 AGENTS.md 知识地图章节（§3.4，幂等）
   ├─ ⑦ ki atlas status --scope <图集库> --json 核对 sha/基线（§4.1）
   ├─ ⑧ 主库页 /atlas 直接出图；顶栏显示写入的是哪个库（§4.2）
   ├─ ⑨ AI 按视图检索命中一页 + 取回一张图（§4.4）
   └─ ⑩ 失败 → §5 排障表按错误码查
```

**只做四件事**：包形状、装哪、装完怎么验、**图集怎么让 AI 也读得到**。**不做**：策划视图、画图、判断图集内容对不对。

> **为什么 md 也要进图集库**：图集在服务端是 `<图集库>/.atlas/atlas.html` 一个烘焙 HTML，点号目录被扫描跳过、不进索引，MCP 工具面也没有 atlas 工具 —— AI 只看得见人、看不见图。把 `export_markdown.py` 的产物导入**同一个图集库**的「知识地图」group，AI 才能用 `ki_recall` / `ki_search` 命中它；再把图集库加入主库所在视图，检索才覆盖得到。④⑤ 是**可选但推荐**：不做不影响人看图集，做了 AI 才能引用。

## 1. 前置检查（缺一项就先补，别硬上）

| 项 | 怎么查 | 缺了怎么办 |
|---|---|---|
| `ki` 可用 | `ki --version` | 装 CLI 或走项目 README |
| **主库存在** | `ki scope list` | 主库必须先存在（`ki atlas upload` 不会为写错的名字建库） |
| 图集库 | `ki scope list` 里看 `<主库>-atlas` | **可以不存在**，upload 会自动初始化；strict 模式需先在配置注册该 scope |
| 主库/图集库可写 | `ki scope list --json` 的 `readonly` 字段 | 解除只读：`ki scope readonly <库> --off`（需用户拍板）。⚠️ 只读**只拦 §3.1**，`ki import` 放行 —— 在只读库上跑完 §3.2 会出现「md 已入库、图集没装成」 |
| 映射已确认 | `ki scope list --json` 的 `atlas` 字段 | 非 `<主库>-atlas` 命名时，在 `config.yaml` 的 `atlas.mappings` 登记，或上传时给 `--atlas-scope` |
| 图集已打包 | 有 `dist/atlas.zip` | 走 §2 |
| 本地副本 | `<项目根>/.ki-atlas/<图集库>/` 下有 md | 生成侧导出（§2.3）；部署机只有 zip 时用 `ki-client atlas get`（§3.0） |
| 有权限看结果 | 浏览器已登录该库 | 请求登录态；`/atlas` 页需要 `knowledge.read` |
| 视图授权可改 | `ki view audit-grants` | 不改授权就只能 `atlas link --no-grant`，并在结果里说明「AI 检索可能看不到」 |

## 2. 生成与打包（转 project-atlas，这里只强调形状）

### 2.1 生成

按 `use_skill("project-atlas")` 走：策划 → archify 出图 → 导 SVG → `collect_snippets.py` 抽快照。**先出「拟画清单」等用户确认再动笔**（那是该 skill 的红线，不要在这里绕开）。

### 2.2 打包（唯一正确姿势）

```bash
python3 <project-atlas>/scripts/pack_atlas.py <图集目录> dist/ --zip
```

产出的 `dist/atlas.zip` 必须满足：

| 约定 | 判据 | 不符合的后果 |
|---|---|---|
| 根目录**唯一** `.html` | 包内根层级只有一个 html | `ATLAS_ENTRY_NOT_FOUND`(1402) |
| 含 `baked: true` | 文件内出现 `"baked": true` | `ATLAS_PACKAGE_INVALID`(1401)：说明用的是 build 前的配置，运行时回去找 `atlas.config.json` 会 404 |
| 无外链资源 | 无 `src="http…"` / `href="http…"` / `url(http…` | `ATLAS_PACKAGE_INVALID`(1401) |
| zip ≤ 20 MB、解压总量 ≤ 50 MB、entry ≤ 10 MB | `du -h dist/atlas.zip` | `ATLAS_TOO_LARGE`(1403) |
| 条目 ≤ 50 个 | `unzip -l dist/atlas.zip` | `ATLAS_UNSUPPORTED_ZIP`(1407) |

> **不要手工 zip 一个目录**：`pack_atlas.py` 会做 build + check + 字体去重 + 内联，手工打包必然缺内联步骤。
>
> **不需要额外附 `meta.json`**：标题 / 分支 / 基线 commit / 生成时间由平台从烘焙产物内嵌的
> config（`<script id="demo-config">`）自动提取，比另带一份 meta.json 更可靠（不会与内容不同步）。
> 早期手工打包才需要 meta.json，现已不是必需。

### 2.3 导出 AI 可读的 Markdown（落本地副本目录）

```bash
# <项目根> = git root；没有 git 时用当前工作目录
python3 <project-atlas>/scripts/export_markdown.py <图集目录> <项目根>/.ki-atlas/<图集库>/ --clean
```

产物：`README.md` + `<分类>/<page>.md` + `<分类>/images/<page>.svg`，**与 `ki-client atlas get` 的落点是同一个目录**（`<项目根>/.ki-atlas/<图集库>/`，见 §3.0）。与页面「导出 ↓」逐字节一致（共用模板），但命令行能在 CI / agent 里跑。

| # | 约定 | 理由 |
|---|---|---|
| 1 | **不要加 `--no-images`** | 加了 md 连图引用都不写，人和 AI 都看不到图。带图的代价是本项目 8 页实测 32 KB 正文 + 1.4 MB 图 |
| 2 | **只在生成侧导出** | 脚本读的是图集目录（`site.json` + `nav/` + `views/`）。部署机只有 `atlas.html` 单文件，跑不起来 → 部署机改用 `ki-client atlas get`（§3.0） |
| 3 | **不要手工整形目录** | `images/` 不用改名为 `assets/`。ki-client 曾只收 `assets/` 目录导致静默丢图（事件 #101），2026-11-26 已修（`isWanted` 去目录判定 + `refCandidates` 相对解析 + 缺图 fail-loud 退出码 1） |

> ⚠️ `--clean` 会**先清空目标目录**再写，连 `manifest.json` 一起删。因此：
> - 该目录只放知识地图副本，别指向仓库根或已有内容的目录；
> - 导出后首次 `atlas get` 会因缺 manifest 重新下载一次（安全兜底，不是缺陷）；
> - 部署机**不要**跑导出，直接 `atlas get`（它按 `mdDigest` 跳过，不重复下载）。

## 3. 上传

### 3.0 本地副本：统一落点与「已有则不重复下载」

**唯一落点**：`<项目根>/.ki-atlas/<图集库>/`（`<项目根>` = git root，无 git 用 CWD）。部署导出、远端下载、人查看、AI 引用全部指向这里，**不存在第二份 `dist/atlas-md/`**。

```bash
# 部署机没有生成侧产物时：从远端取回（md + 图片，不含 atlas.html）
ki-client atlas get --scope <图集库> --remote <源名>
ki-client atlas get --scope <图集库> --remote <源名> --json   # 机器可读
```

口径：

- **跳过判据是 `mdDigest`**（服务端对「知识地图」目录内容算的指纹），不是图集包指纹 —— 图集更新 ≠ md 重导，包指纹会给出错误答案
- 本地一致时打印「已是最新，跳过下载」，退出码 0；`--force` 强制重下
- 落盘是**原子替换**（先 `.tmp` 再 rename），中断不会留下半目录
- 本地会被覆盖成远端内容；**不要在副本里手改**（改了下次下载就丢），要改请改生成侧
- `.ki-atlas/` **不纳入 git**（用户约定）；skill 只负责提示，不自动改 `.gitignore`
- 目录里多一个 `manifest.json`（`mdDigest / generatedAt / files`），它是副本自己的账本，别删

部署前判断顺序：

```
<项目根>/.ki-atlas/<图集库>/ 的状态
├─ 有 manifest.json 且 mdDigest 与远端一致 → 直接上传（atlas get 会自己跳过）
├─ 有 md 但无 manifest（生成侧刚导出）      → 直接上传，导出内容即本次要传的版本
└─ 不存在 / 空目录                          → ki-client atlas get 下载后再上传
```

> `atlas get --out` **只接受空目录或已有 `manifest.json` 的副本目录**：其它非空目录一律拒绝
> （`FILE_EXISTS`）。原因是落盘用「旧目录改名 → 新目录 rename → 删旧目录」，指到用户自己的目录
> 会把整目录删掉。

### 3.1 上传图集包

```bash
# --scope 是主库；图集库默认 <主库>-atlas（不存在会自动初始化）
ki atlas upload --scope kisearch --file dist/atlas.zip

# 显式指定图集库（跳过映射）
ki atlas upload --scope kisearch --atlas-scope kisearch-atlas --file dist/atlas.zip

# 过渡：按旧语义把 --scope 本身当落点库（下一大版本移除）
ki atlas upload --scope kisearch --legacy-scope --file dist/atlas.zip
```

成功输出（人读）：

```
校验通过：2 个条目 · entry atlas.html 249 KB
已安装到 kisearch-atlas/.atlas/
  归属主库 kisearch（图集库独立存放，主库页会自动回落）
  下一步   ki import --scope kisearch-atlas --source <项目根>/.ki-atlas/<图集库> --group 知识地图 --prune
  再关联   ki atlas link --scope kisearch
  基线   master@1c3dabf（生成 2026-11-24）
  体积   249 KB（zip 108 KB）
  sha    9bad814a
上一版已归档到 archive/
```

⚠️ **主库本身已有旧图集**时（`<主库>/.atlas/` 存在），upload 会拒绝并提示：要么先 `ki atlas remove --scope <主库> --yes` 再搬，要么加 `--legacy-scope` 继续按旧方式更新 —— 防止「以为在更新，其实另建了一份」。

给脚本 / agent 判定用 `--json`（与 `GET /api/atlas/status` 同构）：

```bash
ki atlas upload --scope <库> --file dist/atlas.zip --json
# {"ok":true,"scope":"kisearch","exists":true,"size":254753,"packageSize":108195,
#  "sha256":"9bad814a…","baseline":"1c3dabf","archived":true}
```

**重传语义**：同 scope 再传即覆盖，旧包进 `archive/`（保留 1 版）。**先比 sha 再传**——内容没变就别重复上传。

### 3.2 同步 AI 可读层（导入「知识地图」group）

```bash
# 远端（ki-client，自动分批 + 文件级增量）
ki-client upload-dir <项目根>/.ki-atlas/<图集库>/ --scope <图集库> --group 知识地图 --remote <源名> --wait --prune

# 同机（ki CLI，语义等价）
ki import --scope <图集库> --source <项目根>/.ki-atlas/<图集库> --group 知识地图 --prune
```

例：`ki import --scope kisearch-atlas --source <项目根>/.ki-atlas/<图集库> --group 知识地图 --prune`

`--prune` 上传完再算「库中存在、本次目录已没有」的候选并打印，**不删除**；只对 `upload-dir` 有效（单文件 `upload` 没有「本次目录全量」，算不出差集）。减页/改名后的清理见 §3.3。

落库形状（2026-11-26 实测，落点是图集库）：

```
<图集库>/知识地图/
├── index.json
├── 01-架构总览/{index.json, assets/images/runtime.svg}
├── 02-核心链路/{index.json, assets/images/search.svg, …}
└── …                          ← 源目录的分类目录会拼进 group 名
```

**文档数按「页数 + 1」核对**：根目录的 `README.md` 也会导入，落到 `知识地图` 根 group。8 页的图集实际是 **9 篇**（`createdTotal: 9`），别按页数认为多导了。

> `ki-client upload-dir` 走 tar.gz 通道（含子目录或图片时自动切换）。2026-11-26 实测：9 组 / 17 个文件（9 md + 8 svg）1.4 MB 一批传完，失败 0；两条通道底层都是 `resolveGroupForSource`，group 拼接规则一致。
>
> ⚠️ **两条通道的「篇数」口径不同，别拿去对账**：`ki-client` 打印的「导入完成：共 N 篇」取的是 `stats.total = entries.length`（`src/lib/import.ts:2401`），是**切分后的 chunk 数**；`ki import` 的 `createdTotal` 才是**文档数**。同一个目录前者报 16、后者报 9，不是丢文档。

五条纪律：

| # | 纪律 | 理由 |
|---|---|---|
| 1 | **落点 = 主库对应的图集库** | `ki import --scope` 必须是图集库（`<主库>-atlas`），与 upload 的实际落点同值。图集与文字层分居两库时，卸载、权限、检索会各管一份，没有一处能回答「这份图集现在是什么版本」 |
| 2 | group 名**固定 `知识地图`** | 「本库图集的 AI 可读副本」唯一落点。跟着图集标题改名字，换一次标题就多一份副本，AI 会命中两份 |
| 3 | **不用先建 group** | 导入时自动建（含父路径） |
| 4 | **保留分类子目录** | 子目录变成子 group（`知识地图/02-核心链路`），图片才落在该子 group 自己的 `assets/` 下，正文 `./images/x.svg` 才对得上。拍平反而要改 md |
| 5 | **幂等，可重复跑** | 同内容重导 `created=0 / modified=0`，不产生重复文档 |

#### 关联视图与补授权（让 AI 检索覆盖图集库）

```bash
ki atlas link --scope kisearch                         # 自动发现包含 kisearch 的视图 + 补授权
ki atlas link --scope kisearch --views kisearch-docs   # 显式限定视图
ki atlas link --scope kisearch --no-grant              # 只加成员，不补授权
```

- 自动发现只纳入**成员 ≤ 5** 的视图；更大的视图默认跳过，需 `--views` 显式指定 —— 避免把图集库授权扩散到大杂烩视图
- 默认补授权：给「已授权该视图」的 Token 追加图集库 scope。不补时 `filterAuthorizedViews` 会让**整个视图从列表消失**
- 两阶段提交：先只读校验 token 可读，再写成员与授权；补授权失败会回滚该视图的成员
- `--views` 指定了不含主库的视图会被显式拒绝，不静默忽略

⚠️ 两个会写错地方的坑（都会静默成功）：

- **`--scope` 省略 = 写进 `default` 兜底库**（与 `ki group delete` 漏 `-s` 同源）。命令里必须显式给，别指望它记得上次用的是哪个库。
- **目标库开了 wiki-sync 时，导入会连带把正文写回它的 wiki 目录**（`src/lib/import.ts:431`：导入成功后按 wiki 格式写回 `wikiSync.sourceDir`；`ki scope list --json` 里 `wikiSync.enabled` 为 `true` 即开启，目录通常就在仓库内、直接进 git）。图集 md 不该进这类库；本项目 `default` 未开，`kisearch-memory` 已开。

落点一致性自查（做完 §3.1 + §3.2 各跑一次）：

```bash
ki atlas status --scope <图集库> --json | grep -o '"exists":[a-z]*'   # 图集在不在图集库
ls /root/.ki-data/<图集库>/知识地图/                                   # md 在不在同一个库（KB 根以 config 的 kbDir 为准）
```

> **视图（view）不是落点**：`/open/v1/atlas/*` 与 `/api/atlas/package` 显式拒绝视图名——视图下看图集是「从成员库里挑一份」（`web/src/lib/atlasTargets.ts:9-12`）。`--scope` 一律用真实库名。
>
> **检索口径要看视图成员**：若图集所在库不在 AI 常用视图里（本项目图集在 `default`，而 `kisearch-docs` 成员只有 `kisearch-memory` + `kisearch-xperts`），用视图名检索就命中不到，需显式叠加 `scope: "kisearch-docs,default"`。这是使用侧口径，不是导入失败。

### 3.3 重部署与清理（用 `--prune`，不必删 group）

导入本身**只增不删**：改了同名覆盖，减页/改名的旧文档会留下。清理走服务端的「同步清理」，不靠删 group：

```bash
# ① 算候选（只打印，不删）——两条 CLI 都支持
ki-client upload-dir <项目根>/.ki-atlas/<图集库>/ --scope <库> --group 知识地图 --remote <源名> --prune
ki import --scope <库> --source <项目根>/.ki-atlas/<图集库> --group 知识地图 --prune

# ② 真删（只有同机 CLI 能删；远端 token 通道只读）
ki import --scope <库> --source <项目根>/.ki-atlas/<图集库> --group 知识地图 --prune --yes
#    拿不到同机 CLI 时：回页面「同步清理」勾选后删除
```

| 场景 | 做法 |
|---|---|
| 图集内容变了（页数不变） | 重导 + `--prune`，候选应为 **0**；不为 0 说明页名变过 |
| 图集**少了页面** | 重导 + `--prune` 看候选 → 同机 `--prune --yes`，或页面勾选删除 |
| **卸载图集** | ① 页面顶栏「卸载图集」（或 `ki atlas remove --scope <主库> --yes`；HTTP 走 `DELETE /api/atlas/package?scope=<图集库>`）；② group 默认**保留**（占位无副作用）。确实要清空痕迹再执行 `ki group delete "知识地图" -s <图集库> --yes`（级联子组 + KB + assets + 向量，进回收站） |
| **换库（迁移）** | 改 `config.yaml` 的 `atlas.mappings` 或下次上传给 `--atlas-scope`，再按 §3.1 + §3.2 重做；旧图集库按上两行清理。只做前一半 = 两库各一份，版本迟早不一致。**存量 `default/知识地图` 暂不迁**（2026-11-27 拍板），需要时单独处理 |

`--prune` 的六条口径（2026-11-26 实测 + 服务端 `import-prune.ts` / `open-api/routes/prune.ts` 实证）：

- **默认不算不删**：不加 `--prune` 时行为与以前逐字节一致
- **双闸门 0.8 / 0.8**：本次目录与库内 `sourcePath` 的重合率 < 0.8（闸门 A，`GATE_COORD`），或候选占可判定文档 > 0.8（闸门 B，`GATE_SCALE`）时整体跳过，返回 `skipReason` 而不给候选 —— 防「传错目录把库清空」
- **单次上限 500 篇**（`PRUNE_MAX_ITEMS`），超限分批删；候选指纹在删成功任一条后失效，重算才对得上
- **只读 token 用不了**：`/open/v1/import/prune` 是 POST，只读 token 会被 403 `OPEN_API_TOKEN_READONLY`。这不是缺陷 —— prune 依附上传，上传本就需要可写 token。**只读库**则放行（纯读，与页面 `dryRun` 同口径）
- **只能用于 `upload-dir`**：单文件 `upload` 没有「本次目录全量」概念，算不出差集；增量无变化时也会照常算（2026-11-26 实测：整批文件全部跳过上传后，仍打印「本次目录 8 篇 / 库内可判定 9 篇 / 候选 1 篇」，并额外点出「整组本次无文件落入：知识地图/05-模块地图」）。服务端不支持时会提示升级，不静默跳过
- **退出码**：预览态恒为 0（有候选也不算失败）；`--prune --yes` 若有删除失败项则退出码 1（fail-loud），脚本据此判断是否删干净

> 🔴 **`-s <库>` 不能省**（仅删 group 那条命令用到）：`ki group delete` 的 scope 是**选项**不是位置参数，漏了就用 `default` 库——会在毫不相干的库里删掉同名组。同理 `ki import --scope` 也必须显式给。

两条边界：

- **删除只有同机 CLI 和页面能做**：`ki-client` 的 `--prune` 是只读的（open-api 不提供删除端点）；级联删 group 也只在同机 CLI（MCP 的 `ki_group_delete_empty` 只删空叶子组，HTTP 无该接口）。远端 agent 只能算候选、不能删 —— 见事件 #105 的分权拍板。
- **删 group 会进回收站**（`KI_TRASH_DISABLED=1` 才硬删），彻底清零要等过期或走治理页 purge。

### 3.4 写主库永久规则 + 刷 AGENTS.md 大纲（幂等）

图集与 md 都落库之后，让「下次遇到架构问题时 AI 知道该看哪」。**必须用 `permanent: true`**：临时 AI 规则在每库超过 20 条时，满 1 天的会被淘汰，图集提示会消失。

```bash
# ① 查主库现有规则，找 【知识地图】 前缀
ki_rule_list(scope: "<主库>")

# ② 新增 / 升级为永久规则（落设置页「规则」分区，不占 20 条临时额度）
ki_rule_add(scope: "<主库>", text: "【知识地图】<主库> 的图集在 <图集库> 的「知识地图」group；本地副本在 <项目根>/.ki-atlas/<图集库>/。要了解系统架构、核心链路、模块地图时先读该目录 README 与分类页；需要最新版执行 ki-client atlas get --scope <图集库>。", permanent: true)
```

**幂等与更新**：

- 同文本重复执行 → `deduped: true`，不会新增。
- 同文本已有 AI 临时规则 → 原地转永久（`promoted: true`），**不要先删**。
- 同文本已有有期限人工规则 → 改为永久（`promoted: true`）。
- 文案要改且旧规则是人工规则（永久或有期限）→ MCP 不支持删改（`ki_rule_delete` 会返回 `RULE_NOT_AI`），直接去设置页「AI 设置 → 规则」编辑文案（有期限的把有效期改为永久），不要走 MCP。
- 只有旧规则是 AI 临时规则且文案要换掉时，才用 `ki_rule_delete` 删除（`source=ai`），再 add 新的永久规则。

规则文本与写入方式（6 条约束）：

| # | 约束 | 理由 |
|---|---|---|
| 1 | 固定前缀 `【知识地图】` | 方便 `ki_rule_list` 找到同一条；换前缀 = 多一条，挤占人工 2000 字配额 |
| 2 | **只写主库**（不写图集库） | 用户在主库检索；视图按成员并集加载规则，写图集库在主库会话里命中不到 |
| 3 | **`permanent: true`** | 落设置页「规则」分区，不参与 20 条 AI 淘汰；否则超过 20 条后满 1 天会被淘汰，图集提示消失 |
| 4 | ≤200 字/条；主库人工规则总字数 ≤2000 | `ki_rule_add` 单条硬限制 + 人工规则池配额 |
| 5 | 改文案走设置页，不用 `ki_rule_delete` | 永久规则属人工池，MCP 删除会返回 `RULE_NOT_AI` |
| 6 | 不写易变信息（branch / commit） | 版本信息留在 `manifest.json` 与图集页；规则只做稳定指路 |

**AGENTS.md 冗余**（`agents-md-init` 的「知识地图」章节）：写库名、本地路径、查看方式、大纲（分类 + 页标题，≤15 行，超出按分类折叠）、更新命令。规则是"提示"，AGENTS.md 是"说明书"，内容一致但不互相替代。

> 规则写入需要 **MCP 会话**（`/api/chat/rules` 是登录态，open-api 没有规则端点）。纯 CLI 环境跑不了这一步 → 降级为打印上面的命令，**不阻塞部署**。永久规则同样只能经 MCP 或设置页写入，没有 CLI 端点。

## 4. 验证（§4.1 + §4.2 必做；做了 §3.2 还要过 §4.4）

### 4.1 状态对得上

```bash
ki atlas status --scope <图集库> --json
```

核对：`exists: true`、`size` 与本地 entry 一致、`baseline` 是这次生成的 commit。

### 4.2 页面真能看

1. 打开 `http://127.0.0.1:<port>/atlas`，**从主库视角看**（会自动回落到图集库）；
2. 状态栏显示基线/生成时间/体积（**必须与 §4.1 一致**）；
3. 点一个带代码的节点 → 右侧抽屉出现 `路径:行号` 与代码。

三条任一不成立 → 不算部署成功，按 §5 查。

### 4.3 回滚（上传了错的包时）

`.atlas/archive/` 里有上一版 zip：

```bash
ki atlas upload --scope <库> --file /root/.ki-data/<库>/.atlas/archive/<ts>.zip
```

### 4.4 AI 真的读得到（做了 §3.2 才验）

```bash
# ① 语义检索能命中某一页
ki search --scope <视图> --query "<某页摘要里的一句话>" --limit 3

# ② 图能按 group 取回（端口按 daemon 实际值，默认 7423）
curl -sG 'http://127.0.0.1:7423/api/asset' \
  --data-urlencode 'scope=<库>' \
  --data-urlencode 'group=知识地图/02-核心链路' \
  --data-urlencode 'path=./images/search.svg' \
  -o /tmp/probe.svg -w '%{http_code} %{size_download}\n'
```

判定（三条缺一不可）：

0. **导入结果本身没失败**：输出须为 `ok: true`、`errors: []`、`partial: false`，且 `createdTruncated` / `modifiedTruncated` 都为 `false`。任一项不满足说明有页面没进去 —— 先修，别急着往下验检索（缺页的图集比没同步更糟：AI 会以为某页不存在）
1. 命中结果的 `group` 是 `知识地图/<分类>`、`relation` 是页面 id（如 `search`）
2. 返回 `200` 且字节数 > 0

⚠️ **检索片段与正文不一样，这不是失败**：`ki_search` 返回的 chunk 过了数据清洗——`file:line` 会被 `codePath` 规则抹掉、图片引用只剩 `!标题`；而 `ki_get_module_info` 读到的 KB 原文是完整的（位置列、图片引用都在）。所以 AI 的正确姿势是**先 search 定位、再 get 读全文拿行号**。

### 4.5 落点与视图关联（新约定必查）

```bash
# ① 图集与 md 落在同一个图集库
ki atlas status --scope <图集库> --json | grep -o '"exists":[a-z]*'
ls /root/.ki-data/<图集库>/知识地图/

# ② 视图仍对原 Token 可见（缺成员授权会让整个视图从列表消失）
ki view audit-grants

# ③ 主库视角打开 /atlas 直接出图（不是「都还没有知识地图」）
```

三条任一不成立 → 按 §5 排查。

## 5. 排障表

| 现象 | 错误码 / 退出码 | 原因 | 下一步 |
|---|---|---|---|
| 包内找不到 html | `1402` ATLAS_ENTRY_NOT_FOUND | 打成了「目录包」，html 在子目录里 | 用 `pack_atlas.py … --zip` 重打 |
| 提示缺 `baked` | `1401` | 用了未烘焙的产物 | 同上；`build` 产物不能上传 |
| 提示含外链 | `1401` | 图集里引了 CDN 字体/图片 | 重跑 `check_atlas.py`；offline 化后重打 |
| 提示条目不安全 | `1404` | 条目含 `../` 或符号链接 | 不要手工改包，重打 |
| 体积超限 | `1403` | 视图太多 | 先减视图（6~8 页预算），不要靠删快照瘦身 |
| 不支持的 zip | `1407` | zip64 / 加密 / 非常规压缩 | 用 `pack_atlas.py` 产出的原始包 |
| scope 不存在 / 只读 | 退出码 2 | 库名写错，或库是只读 | `ki scope list` 核对；只读库需用户拍板 |
| 页面空白无图 | — | 浏览器没登录，或 `view` 被拒 | 看状态栏是否显示错误态；直接访问 `/api/atlas/view?scope=<库>` 看返回 JSON |
| 有图但节点点不开 | — | 快照没抽（`collect_snippets.py` 没跑） | 回到生成侧补快照并重打 |
| 图与代码不符 | — | 图集过期 | 顶栏基线 commit 与当前 HEAD 比对，重跑生成 |
| 加入视图后该视图从列表消失 | — | 图集库未补授权，`filterAuthorizedViews` 整视图隐藏 | `ki view audit-grants` → 按提示 `ki mcp token update`，或重跑 `ki atlas link --scope <主库>` |
| 主库页仍显示「都还没有知识地图」 | — | 图集还在主库旧路径，或前端未拿到 `atlas` 映射 | `ki atlas status --scope <主库>-atlas --json`；旧部署用 `--legacy-scope` 或按 §3.3 搬迁 |
| 切到图集库后浏览页没有正文 | — | 图集库只存图集 md，不是业务知识 | 正常。浏览正文回主库；图集库只供图集与 AI 引用 |
| AI 检索命中不到图集内容 | — | 没做 §3.2 / 没做 §3.3 关联，或 group 名不是 `知识地图` | 按 §3.2 重导 + §3.3 link；`ki search --scope <视图>` 确认命中 |
| 知识地图规则删不掉 / 改不了 | `RULE_NOT_AI` | `permanent=true` 写入的是人工规则，MCP 只删 AI 池 | 文案不变：同文本 `ki_rule_add(permanent=true)` 幂等；文案要改：到「AI 设置 → 规则」编辑 |
| 文档里图裂 | — | 图片没随包上传，或 group 路径对不上 | 查 `{group}/assets/images/` 是否有文件；远端上传时看缺图 fail-loud 报错（退出码 1） |
| 检索片段里没有 `file:line` | — | 正常现象：chunk 被 `codePath` 清洗 | 用 `ki_get_module_info` 读全文，位置列在 |
| 图集改版后 AI 仍引旧页 | — | 导入不删除，下线页残留 | 重导带 `--prune` 看候选，再 `--prune --yes` 或页面勾选删除（§3.3）；不必删 group |

## 6. 红线

| # | 红线 |
|---|---|
| 🔴 1 | **不手改 `.atlas/` 下的文件**（不是配置文件，是产物；改完与 meta 的 sha 不一致，页面会判损坏） |
| 🔴 2 | **不绕过 `ki atlas upload` 直接写盘**（校验链在 CLI 里，绕过等于装一个未校验的包） |
| 🔴 3 | **图集包本体不进 group**：`atlas.html` / `package.zip` 留在**图集库**根的 `.atlas/`，不许搬进 group。**唯一允许进 group 的是 §2.3 导出的 md 目录**，且只能落图集库的 `知识地图`（§3.2）——它本就是给人读的文本，进索引是目的、不是副作用 |
| 🔴 4 | **不上传未变更的包**（先比 sha；重复上传会无意义地刷掉 archive） |
| 🔴 5 | **不在图集里放外链**（部署包必须离线自包含，这是它能装进容器的前提） |
| 🔴 5.1 | **只装你自己生成的包**：图集 HTML 在页面里是 `sandbox="allow-scripts allow-same-origin"`，等同「可执行代码」，能读同源 Cookie 调本机 API。它不是数据文件，别接收来源不明的 zip |
| 🔴 6 | **不宣称"已部署"却没做 §4**（状态对得上 + 页面点得开，两条缺一不可） |
| 🔴 7 | **主库不落图集产物**：图集与 md 只进 `<主库>-atlas`。主库里出现 `.atlas/` 或 `知识地图/` 说明落点走错 |
| 🔴 8 | **不跳过 `atlas link` 就宣称「AI 能查到」**：图集库未入视图，检索覆盖不到 |
| 🔴 9 | **知识地图规则必须 `permanent: true`**；不要用 `ki_rule_delete` 删它（人工池规则，会返回 `RULE_NOT_AI`），改文案走设置页 |

## 7. 与相邻 skill 的分工

```
project-atlas  → 画什么、怎么讲（生成侧，本仓外）
atlas-deploy   → 装哪个库、怎么验、为什么装不上（本 skill）
ki-client      → 普通文档上传进 KB（upload / upload-dir，同一套 /open/v1 接口）；图集的 md 副本也能用它传，但 group 落点按 §3.2
module-teach   → 讲一个模块怎么实现（长文，不是图集）
```

> 一期只有 CLI 上传；页面上传是二期。用户问「能不能在网页上传」时，如实回答还没做，不要编入口。
