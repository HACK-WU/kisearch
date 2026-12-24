# MCP HTTP 共享单例模式

## 解决的问题

嵌入式向量库的 Collection 同一时刻只能由一个写入 owner 打开。当前 `ki mcp --http --daemon` 会成为指定 `vectorDir` 的**唯一 zvec owner**，CLI、stdio MCP 和 HTTP MCP 请求统一通过本机 daemon 调度，不再由各入口直接抢锁。

stdio 模式会自动桥接到本机 daemon；CLI 在 daemon 不存在时也会按当前配置自动拉起。不同 scope 使用独立 Collection 和队列，最多 `min(4, CPU 数量)` 并行；同一 scope 仍按序执行。因此“并发提交”不等于“同一 Collection 并行写入”，但用户不再需要手动停止 MCP 或反复重试锁错误。

HTTP lock 按 `vectorDir + dataDir` 身份指纹派生，多份配置可并存且不会让 stdio bridge 误连另一实例。

## 长任务 API

restore 与 rebuild-vector 通过统一 job 机制提供进度和取消：

```text
POST /api/restore/run
GET  /api/restore/status?jobId=<id>
POST /api/restore/cancel   {"jobId":"<id>"}
```

`/api/restore/run` 必须包含 `scope`；还原使用 `rebuildVector: true` 可在还原完成后继续重建向量，独立重建使用 `rebuildOnly: true`。阶段为 `restore` / `rebuild`，取消沿用批次边界语义：不会强行中断当前 tar、embedding 或 zvec 批次；当前批次完成后停止后续写入。取消响应为 `202` 的 `cancelling`，需继续轮询 status 确认最终状态。

`GET /healthz` 额外返回 `vectorResources`，包含当前/峰值打开句柄数、打开/释放次数及耗时累计，可用于性能基线。

## 快速开始

在服务器上手动启动一次（幂等，重复运行安全）：

```bash
# 仅本机访问（默认即回环绑定 127.0.0.1，本机免登录，开箱即用）
ki mcp --http

# 远程跨机访问（非回环绑定，需 Token 或 Web 账号；MCP 客户端仍需 Token）：生成授权 Token 后直接启动
ki mcp token generate --scope team-a   # 输出短 ID + Token 明文，持久化到 ~/.ki/mcp-tokens.json（0600）
ki mcp --http --host 0.0.0.0 --port 7423   # 鉴权基于多 Token 存储，无需 export
```

各 IDE 在 `mcp.json` 中用 URL 型条目接入：

```json
{
  "mcpServers": {
    "ki": {
      "url": "http://<host>:7423/mcp",
      "headers": { "Authorization": "Bearer your-strong-secret" }
    }
  }
}
```

> 回环绑定（仅本机）本机免登录时，可省略 `headers`；可用 `--no-local-admin` 关闭本机免登录。
>
> ⚠️ HTTP 客户端仍应使用一致的 `host`/`port`，以便连接同一服务；本机 IDE 也可以继续使用 stdio `command: ki mcp`，它会桥接到该 daemon，不会另开 zvec owner。可用 `ki mcp status` 和 `/healthz` 查看 owner、布局版本及队列状态。

## 命令行参数

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `--http` | — | 启用 Streamable HTTP 传输（不传则走 stdio，启动时同样经过启动守卫，见下文「HTTP 启动守卫」与「stdio 启动守卫」） |
| `--host <h>` | `127.0.0.1` | 监听/对外地址。三义见下：`127.0.0.1`/`具体 IP` 既绑定也当对外地址；**域名**（`www.example.com`）会绑定 `0.0.0.0` 并把域名当作唯一对外身份（Host 校验 + 文档链接都用它）；`0.0.0.0`/`localhost`/`::` 只监听，不声明对外身份（不生成文档链接）。默认回环下本机免登录；非回环（含域名）启动时需已有 Token 或至少一个启用账号 |
| `--port <n>` | `7423` | 监听端口（1-65535） |
| `--token <t>` | — | 全权临时 Token（进程级，优先级高于多 Token 存储，也可用环境变量 `KI_MCP_TOKEN`）。非回环绑定时 Token 与 Web 账号至少存在一个；MCP 远程客户端仍需 Token |
| `--allowed-hosts <a,b>` | — | 开启 DNS rebinding 保护并限定允许的 Host 头（逗号分隔） |
| `--no-local-admin` | — | 关闭本机回环免登录（本机访问也需登录）；等价于配置 `mcp.http.localAdmin: false` |
| `--web` | — | HTTP 模式下同时提供前端静态页面（默认 `web/dist`，浏览器访问 `http://<host>:<port>/`）；未找到构建产物时提示但不阻塞 MCP 启动 |
| `--no-web` | — | 显式关闭前端页面（`--web` 的反义）。主要用于 `restart` 时覆盖上次 `--web` 的自动延续；与 `--web` 同时出现时 `--no-web` 优先 |
| `--no-upload-api` | — | 关闭第三方程序上传接口（`/open/v1/import/*` 返回 404）。Web 页面、`/mcp` 工具、`/healthz` 全部不受影响 |
| `--upload-api` | — | 显式开启上传接口（`--no-upload-api` 的反义）。主要用于 `restart` 时覆盖上次的关闭状态；与 `--no-upload-api` 同时出现时后者优先 |
| `--daemon` / `-d` | — | **仅 HTTP 模式**：后台常驻运行，脱离终端/父进程组，SSH 断开后服务仍存活（`--web` 组合同样生效）；不带 `--http` 时报错 |

### 对外身份与 Host 校验

`--host` 同时决定三件事，值相同但用途必须分开看：

| 用途 | 取值 | 说明 |
|------|------|------|
| 绑定地址 | 域名 → `0.0.0.0`，其余照原值 | 域名不是本机地址，不能直接绑；解析交给 DNS / 反向代理 |
| 对外身份 | 域名 / 具体 IP / `127.0.0.1` | Host 白名单与文档链接的 host；`localhost`、`0.0.0.0`、`::` 没有唯一身份 |
| 本机自连 | 域名 / 通配 / `localhost` → `127.0.0.1` | 探活、`ki mcp status/stop/restart`、stdio 桥接全走它，不看 DNS |

**Host 校验只在 `--host` 是域名时开启**，且覆盖全部入口面（`/mcp`、`/api/*`、`/open/v1/*`、`/healthz`、前端页面）：

- `Host: www.example.com` 或 `www.example.com:<port>` → 放行（大小写、尾部点不敏感，端口可省略）；
- 其他 Host（含用 IP 直连）→ **403 + `{"ok":false,"error":"Forbidden"}`**（`/mcp` 为通用 JSON-RPC 错误 `-32003 Forbidden`）。**响应体不回显正确域名、别名配置或处置办法** —— 那等于把答案告诉扫描者（Host 校验只防误用与 rebinding，不是认证）；
- **本机回环来源始终放行**：`ki mcp status`、探活、本机排障不受影响。注意这也是**同机反向代理**的来源（`remoteAddress` 都是 `127.0.0.1`，服务端分辨不出两者）——所以同机反代不保留 Host 时，域名校验会被透明放行；真正的边界仍是鉴权。
- 域名之外还要接受别名（如裸域、`www2`）时，用 `--allowed-hosts` 追加（与域名取并集，按 hostname 比较、忽略端口）。

拒绝形态由 `mcp.http.hostReject` 决定（缺省 `forbid`）：

| 取值 | 对外表现 | 适用 |
|------|----------|------|
| `forbid`（默认） | 403 + 通用 `Forbidden` | 一般部署；正常用户打错地址至少知道「被拒」 |
| `drop` | 直接断连，客户端看到连接被重置 | 连「这里有服务」都不想暴露的部署；MCP 客户端会表现为传输错误 |

**真实原因只写本机 stderr**（限流 5s 一行，含来源 IP、实际 Host、期望身份），排障看日志，不靠响应体：

```text
[kisearch] Host 拒绝（第 3 次）：对外身份=www.example.com；当前 Host 为 21.6.116.133；原始 Host 头=21.6.116.133:7423；来源=21.6.116.133
```

`--host 0.0.0.0` / `localhost` / 具体 IP **不启用** Host 校验（通配没有唯一身份；具体 IP 的现有用户可能用 `http://ki.lan:7433` 这类别名访问，一拦就全断）。启动日志会一次打全「对外身份 / 绑定地址 / 本机自连」，排障先看这三行。

> **反向代理的两种情形要分开看**：
> - **同机代理**（nginx 与 daemon 同机，来源回环）：请求走回环白名单，**不会被 Host 校验拦**；此时链接地址请配 `mcp.http.publicUrl`（否则按启动 host 生成）。建议仍然保留原始 Host（nginx: `proxy_set_header Host $host`；Apache: `ProxyPreserveHost On`），以便日志与后续策略能看清真实入口。
> - **远端代理**（来源不是回环）：必须保留原始 Host，否则会被判为不匹配 → 403 / 断连；若代理有独立域名，用 `--allowed-hosts` 追加。

子命令 `ki mcp stop`：一键关闭本机所有 ki mcp 实例（stdio + HTTP）并清理残留 lock，见下文「一键关闭」。

子命令 `ki mcp restart`：仅 HTTP 模式，一键重启 HTTP 单例（先关闭现有实例，再以守护进程方式后台常驻重启），见下文「后台常驻与重启」。

子命令 `ki mcp status`：只读诊断（可带 `--host` / `--port` 覆盖探测目标）。读取 HTTP lock + stdio 多实例 lock + 探活，输出实例全貌（JSON，含 `stdioInstances` 存活 stdio 列表与 `managedTokens.count`），不启动服务、跳过预检。读取时**顺带清理已死进程的陈旧 stdio lock**（非纯只读，但为有益副作用），见下文「状态自查」。

> `--host` 在 `status` / `stop` 里是**探测目标**，不是对外身份。域名实例请**不要**带 `--host`：不带时读 lock 里记录的绑定地址并用 `127.0.0.1` 探测，这是可靠的；显式 `--host www.example.com` 会按该域名走 DNS，域名在你当前机器解析不到时会误报「没在运行」。

> 旧写法 `ki mcp --status` 仍可用，但会提示改用 `ki mcp status`（子命令形式）。

多 Token 子命令（scope 授权 + 访问模式）：

| 命令 | 说明 |
|------|------|
| `ki mcp token generate --scope <scope> [--read-only]` | 生成强随机 Token（32 字节熵）+ 短 ID，落盘到 `~/.ki/mcp-tokens.json`（0600）。**必须显式指定 `--scope`**（单个 / 逗号分隔多个 / `all` 表示全部），缺省报错（`MCP_TOKEN_SCOPE_REQUIRED`）。`--read-only` 生成只读 Token（见下文「只读 Token」） |
| `ki mcp token list` | 列出所有 Token（含短 ID、明文、授权 scope、访问模式 `readOnly`/`accessMode`、创建时间） |
| `ki mcp token update <id> [--scope <scope>] [--read-only\|--read-write]` | 按短 ID 改授权 scope / 切换访问模式，**两项至少给一个**（都不给报 `MCP_TOKEN_UPDATE_NOTHING_TO_DO`）。可只改其中一项，不必复述 scope；`--read-only` 与 `--read-write` 同传报 `MCP_TOKEN_FLAGS_CONFLICT`；id 不存在报 `TOKEN_NOT_FOUND` |
| `ki mcp token delete <id>` | 按短 ID 删除 Token，立即失效；id 不存在报错（`TOKEN_NOT_FOUND`） |

> 未知参数会 fail-loud 报 `MCP_TOKEN_UNKNOWN_OPTION`（如把 `--read-only` 写成 `--readonly`），不会静默忽略。

### 只读 Token（动作维度）

`scopes` 管「能碰哪些 scope」（数据维度），`readOnly` 管「能对数据做什么」（动作维度），两者正交：只读 Token 同样必须指定 `--scope`。

- **工具可见性**：只读会话只暴露 6 个读工具（`ki_search` / `ki_get_module_info` / `ki_group_list` / `ki_scope_list` / `ki_view_list` / `ki_tag_list`），8 个写工具（`ki_store` / `ki_bulk_store` / `ki_sync_relation` / `ki_bulk_sync_relation` / `ki_edit_relation` / `ki_group_create` / `ki_group_delete_empty` / `ki_delete_relation`）**不出现在 `tools/list`**。另有 1 个**模型消耗型**工具 `ki_ask`（让 ki 用它自己的模型 + 指定知识库回答一个问题；可选 `background` 传每次提问的简短前提，≤2000 字符、只对本轮生效、不落盘）同样不暴露——它不改数据，但会消耗上游模型额度并把知识库片段外发。
- **越权兜底**：即使客户端缓存了建连时的旧工具列表、或直接构造 JSON-RPC 调用写工具，同样会被拒绝（`403` + `TOKEN_READONLY`），写不进去；调 `ki_ask` 这类模型消耗型工具返回 `403` + `TOKEN_MODEL_FORBIDDEN`（文案会明确"它不是写入工具、原因也不是权限不足"）。
- **AI 可感知**：只读会话建连时即告知 AI「当前为只读」，无需靠工具缺失反推，也不必反复重试。
- **生效时机**：`update` 后**下一个请求即生效**；但 `tools/list` 是**建连时的快照**，改权限后已连接的客户端需重连（或重启 IDE）才能刷新工具列表（只读→读写后写工具才会重新出现）。
- **不影响的范围**：`--token` / `KI_MCP_TOKEN` 进程级临时 Token 始终全权（不参与降权）；stdio 与本机回环访问本就免登录，不受只读约束。
- **安全边界**：只读同时约束 **`/mcp`、`/api/*` 写接口与 `/open/v1` 写接口**——`/api` 写接口返回 `403 TOKEN_READONLY`，chat 对话里的写工具也不再对只读 Token 可见。**读取、检索、查看历史追问记录与停止追问不受影响**；但**发起 AI 追问**会被拒绝（`403 TOKEN_MODEL_FORBIDDEN`）——它与 `/mcp` 的 `ki_ask` 同属「会调上游模型并把库内片段外发」，只读 Token 一律不触发。仍请只把只读 Token 发给不需要写权限的客户端。
- **与「只读库」的区别**：`ki scope readonly <scope> --on` 是**整个 scope 对所有身份禁写**（错误码 `SCOPE_READONLY`，出路是 `--off`）；Token 只读只约束**这一个 Token**（错误码 `TOKEN_READONLY`，出路是改用读写 Token 或 `ki mcp token update <id> --read-write`）。两者可叠加，写操作需同时通过两道门禁。

> ⚠️ Windows / WSL 挂载盘（如 NTFS 路径）上 POSIX 0600 权限语义可能不严格生效，托管文件的保护强度依赖文件系统；此类环境建议确保用户主目录位于 Linux 原生文件系统（如 ext4）。

CLI 参数优先于配置文件默认值。

## 前端页面服务（`--web`）与 `/api/*` 扩展路由

`ki mcp --http --web` 在提供 MCP 协议的同时，一并提供**可视化前端静态页面**（浏览器访问 `http://127.0.0.1:7423/`）和**`/api/*` 扩展接口**（补齐 MCP 协议之外的能力，如导入与文档列表）。

```bash
# 启动（需先构建前端产物）
cd web && npm install && npm run build
ki mcp --http --web

# 浏览器打开 http://127.0.0.1:7423/ → 前端页面（总览/浏览/搜索/知识写入/数据源/后台任务…）
```

### 静态页面

- 页面由 `web/dist` 提供，经 Vite 构建产物（React SPA）。
- **SPA fallback**：非 `/api`、`/mcp` 的 GET 请求若文件不存在，回退返回 `index.html`，由前端路由接管（深链可直达）。
- 有**路径穿越防护**：解析后的路径必须落在 `webDir` 内，否则 403。
- `--web` 已指定但未找到 `index.html` 时打印警告，MCP 服务仍正常启动。
- 前端经 MCP SDK（`StreamableHTTPClientTransport`）同源调用 `/mcp` 工具，`/api/*` 走同源 fetch，无需 CORS。

### 写文档的工具会返回「打开这篇文档」的链接

开了前端页面之后，MCP 的写文档工具（`ki_sync_relation`、`ki_bulk_sync_relation`、`ki_edit_relation`）在**成功**返回里会多一个 `url`，指向这篇文档在页面里的位置：

```json
{
  "ok": true,
  "scope": "monitor-memory",
  "group": "项目踩坑点",
  "relation": "APIResource把ReadTimeout转成BKAPIError导致超时判定失效",
  "url": "http://127.0.0.1:7423/browse?scope=monitor-memory&group=%E9%A1%B9%E7%9B%AE%E8%B8%A9%E5%9D%91%E7%82%B9&relation=APIResource%E6%8A%8AReadTimeout%E8%BD%AC%E6%88%90BKAPIError%E5%AF%BC%E8%87%B4%E8%B6%85%E6%97%B6%E5%88%A4%E5%AE%9A%E5%A4%B1%E6%95%88"
}
```

- 批量写入时**每条成功结果各带一个** `url`；被跳过或失败的条目没有。
- 链接打开的是网页，**需要登录**；账号没有该知识库的权限时，页面会提示无权访问。
- 没开前端页面（没加 `--web`，或前端产物没构建出来）时，这个字段**整条不出现**（不是空字符串），工具照常写入。
- 删除类工具（`ki_delete_relation`）**不会**返回链接 —— 文档已经不存在，给了也打不开。它的响应里另有 `assetsOrphan`（删完后没人引用的图片，只报告不删除），口径见下方 `/api/doc/delete`。
- 地址用**启动时声明的对外身份**，不是请求里的主机名：`--host www.example.com` 起服务时，无论客户端从哪个地址连进来，链接都是 `http://www.example.com:<port>/browse?...`。**也不再采信 `X-Forwarded-Host` / `X-Forwarded-Prefix` / `X-Forwarded-Proto`** —— 同机反向代理同样要配 `mcp.http.publicUrl` 才能得到正确地址（含 HTTPS 与子路径），见[配置项说明](./configuration.md)。
- `--host localhost` / `0.0.0.0` / `::` 定不出「用户点得开的唯一地址」，此时**不返回链接**（避免给出一条必然打不开的地址）。这类部署要给链接就配 `mcp.http.publicUrl`。
- 链接里的端口就是 `--port`。若对外其实是 `https://域名`（443，不带端口）或 80，请配 `mcp.http.publicUrl` —— `--host` 不接受协议与端口，写不进去。- `publicUrl` 里的路径前缀必须与实际部署一致：页面由反向代理挂在 `/ki` 下就写 `/ki`。**前缀配错不会报错**，只会落到「页面不存在」页 —— 它会把你实际访问的地址原样打出来（例如 `/ki/browse`），看到这个页面先核对前缀，再怀疑地址拼写。
- 文档改名、移动或删除后旧链接会失效：页面会显示「加载失败」并说明该文档不在这个分组里，旁边有「重试」按钮，左侧目录仍可正常浏览。重新写入一次即可拿到新地址。

### `/api/*` 扩展路由

| 路由 | 方法 | 说明 |
|------|------|------|
| `/api/health` | GET | 健康报告（复用 `runHealthCheck` doctor 逻辑，含 zvec 探活）。embedding 探测按 4s 单次预算收紧、网络类失败记 warn，整体 deadline 由探测预算派生 |
| `/api/search-config` | GET | 语义检索默认 `timeout`（秒），仅返回非敏感配置 |
| `/api/doc/list` | GET | Group 路径 + 文档列表（支持 `q` **名称 / 路径**模糊搜索：`group` 与导入源 `sourcePath` 按最长重叠段合并为「逻辑路径」，无 `sourcePath` 时退回 `group/name`；检索词与候选都做归一 —— 反斜杠与全角 `／` 统一为 `/`、去分隔符两侧空白、折叠重复 `/`、去 `./` 与前导/尾随 `/`、大小写不敏感，**纯分隔符/空白视为无检索词**（按不过滤返回）；带 `q` 时每条命中文档附 `matchedBy`（`name` / `path`）与 `logicalPath`。默认分页上限 500，带缓存。**冷热**：每条文档附 `heat`（`emerging`/`hot`/`warm`/`cold`/`unused`，文档自身 relation 冷热），每个 `groups[]` 附组级 `heat`（组内均分 + 近期活跃占比，同 `ki_group_list` 口径）；支持 `heat=emerging\|hot\|warm\|cold\|unused` 过滤（`hot` 同时匹配 `hot` 与 `emerging`；非法值 400 `INVALID_HEAT`），列表与过滤基于当前 `now` 现算，不缓存档位） |
| `/api/asset` | GET | 读取 group 级附件（`?scope&group&path`，导入时复制的本地图片）；纯文件读取免重启生效；`group`/`path` 双锚点防穿越，非图片后缀与缺失均 404 JSON（不走 SPA fallback）。可选 `trash=<回收站条目目录名>`：改从回收站条目里的附件副本读（回收站阅读器用；该参数按单段目录名校验，非法值 400） |
| `/api/import/upload` | POST | 上传文件落盘受控目录（`~/.ki/import-uploads/<uploadId>/`）；分批上传可传 `batchIndex`/`batchCount`，最后一批传 `finalize` 后由后端启动导入并返回 `jobId`；同内容重试幂等 |
| `/api/import/upload-status` | GET | 按 `scope`、`uploadId` 查询上传会话状态与 `jobId`，用于标签页重开后找回已启动的导入任务 |
| `/api/import/run` | POST | 兼容原有两步调用：显式触发导入（异步 job，返回 `jobId`）；同一 `uploadId` 且参数一致时返回已有任务，不重复启动。可选 body：`skipDuplicates?: boolean`（缺省 `false`，跳过「内容与库中一致但 `sourcePath` 不同」的疑似重复文档，判定由服务端按预检同一判据重算）、`pickMode?: 'dir'\|'files'\|'mixed'`（本次选择方式，**只有 `'dir'` 才会计算清理候选**）、`pruneStale?: boolean`（是否计算清理候选，缺省关）、`preserveRels?: string[]`（上传失败文件，视为「本次有」，当前无生产调用方）。参数不一致时：job **运行中** → `409 { code: 'IMPORT_JOB_PARAMS_MISMATCH' }`；job **已终态** → 允许新建 job。剔除后为空 → job `failed` + `errorCode: 'ALL_FILES_DUPLICATES'`（`/api/import/status` 会回传 `errorCode`）。切分参数越界（段长 100–4000、重叠 0–500、重叠须小于段长）→ `400 INVALID_CHUNK`，校验在建 job 之前 |
| `/api/import/preflight` | POST | **重复导入预检（只读，无任何写入）**：body `{ scope, uploadId, onlyRelPaths? }`；返回本次文件与库中已有文档「原文一致但 `sourcePath` 不同」的清单 `{ files:{scanned,matched}, duplicates:[{rel,existingGroup,existingRelation,existingSourcePath}], truncated }`，供前端确认后再调 `/api/import/run` |
| `/api/import/prune` | POST | **同步清理（破坏性，不可恢复）**：删除「库中存在、本次目录已没有」的文档。body `{ scope, group?, uploadId?, scannedRels?, preserveRels?, token?, selected, dryRun? }`。服务端**重算**候选并校验 `token`（候选集指纹），对不上 → `409 PRUNE_TOKEN_STALE`；`selected` 必填（缺失 → `400`，不允许「缺省 = 全删」）；`dryRun:true` 只重算并返回 `{ plan }`（含新 token），不删除。候选为空 → `200 { allDone: true }`；候选 > 500 → `400 PRUNE_OVER_LIMIT`；闸门（坐标重合率 <80% / 删除占比 >80%）不通过 → `400 PRUNE_CHECK_DISABLED`。删除复用 `executeBatchDelete`（scope 写锁 + 草稿卫兵 + 物理删除，**无回收站**） |
| `/api/datasource/list` | GET | **数据源列表（只读，跨 scope）**：`?scope=` 可选；省略时**必须按 token 授权范围过滤** `sources/missing/corrupt`（只读白名单只约束「以 default 身份能否调用」，不限制返回范围）。返回 `{ total, sources[], missing[], corrupt[] }`；`sources[].type` 为 `directory\|git`，`sources[].git` 为 `{repoRoot,relativeRoot,branch,managed,shortCommit,commitTime,untrackedMarkdown}`（非 git 为 `null`），`sources[].mappings` 为「子目录 → 落点 Group」数组 `[{subdir, group}]`（旧 daemon 不返回；此时 `group` / `git.relativeRoot` 就是唯一落点），`sources[].syncAvailability` 为 `{allowed,nextAvailableAt,retryAfterSec,reason}`（`active` / `cooldown` / `null`；旧 daemon 不返回）。`sources[].activeState` 取自任务台账 `operation='datasource-sync'`（`'queued' \| 'running' \| null`，同 scope 运行优先于排队），`sources[].activeStartedAt` 为本次开始时间（排队中为 `null`），`sources[].running = activeState !== null`（派生值），`stale` = 超过 24h 未同步（从未同步也为 true）。另有 `sources[].schedule`（定时计划 + 服务端算出的 `nextRunAt`；旧 daemon 不返回 → 页面显示「当前 daemon 不支持定时同步」）与顶层 `schedulerDisabled`（`KI_DISABLE_DATASOURCE_SCHEDULER=1` 的只读回显）；顶层 `capabilities` 为 `{ datasourceUpdate, scopeReadonly }`（旧 daemon 不返回 → 页面隐藏「编辑」按钮与只读开关，不做假成功） |
| `/api/datasource/detail` | GET | **数据源详情（只读，单 scope）**：`?scope=` 必填；返回完整 `datasource.json`（含 `lastSync.result` / `lastSync.git` / `lastSync.warnings` 与 `pendingDelete`）+ `running` / `activeState` / `activeStartedAt` / `syncAvailability`（口径同 list）。`lastSync.result.files` 含 `fullScanned` / `changed`；`lastSync.result.created[]{group,relation}` + `createdTotal` + `createdTruncated` 是上次同步**新建**的文档（`create`/`suffix` 计入、`overwrite` 不计；旧快照不返回这三个字段）；`pendingDelete.candidateSourcePaths` 与 `seenRels` 是服务端内部基线，**不下发**；`schedule` 与 `schedulerDisabled` 口径同 list；`source.revision` 为配置修订号（仅在登记 / 编辑同步参数时 +1，用于编辑弹窗乐观锁；旧记录缺省 0） |
| `/api/datasource/sync` | POST | **页面触发同步**：body `{ scope, full? }`。同 scope 已有 `datasource-sync` 的 queued/running → `409 SYNC_ALREADY_RUNNING`（带 `taskId`）；普通目录 `lastSync.state='ok'` 且不足 30 分钟 → `429 SYNC_RATE_LIMITED`（带 `nextAvailableAt` / `retryAfterSec`）；源目录不可达 → `409 SOURCE_UNREACHABLE`；任务台账不可读 → `503 TASK_REGISTRY_UNAVAILABLE`。成功 `200 { ok:true, scope, taskId, mode:'incremental'\|'full', state:'queued' }`；返回后任务异步执行，进度/终态见 `/api/tasks` 与 `datasource.json.lastSync`（`partial` 不启动冷却） |
| `/api/datasource/add-remote` | POST | **页面添加 Git 数据源**：body `{ scope, url, branch?, subdir?, group?, vector?, conflictMode?, conflictSuffix?, readonly? }`。登记数据源的 scope **自动派生只读**（存在 `datasource.json` 即只读，无需写入 `config.scopeReadonly`）；`readonly` 字段保留入参兼容但不再处理。同步前置校验：`INVALID_SCOPE` / `INVALID_GIT_URL` / `GIT_URL_CREDENTIALS` / `GIT_SCHEME_UNSUPPORTED` / `INVALID_SUBDIR` / `INVALID_BRANCH` / `INVALID_GROUP` → 400；`DATASOURCE_EXISTS` / `SYNC_ALREADY_RUNNING` → 409；台账不可读 → 503；无权限 → 403。成功 `200 { ok:true, scope, taskId, state:'queued' }`：scope 不存在时由登记流程自动初始化（页面支持新建 Scope，名称校验同 CLI）；同一 `remote + 分支` 已有托管 clone 时复用该副本（不重复 clone），**复用前先 `fetch` + `reset --hard origin/<branch>` 把副本对齐远端**再校验子目录（不存在 → `400 INVALID_SUBDIR`，错误含仓库顶层目录；fetch 失败降级为按现有工作树校验，并在错误里注明「目录列表可能滞后」）；任务 `datasource-add-remote` 在服务端 clone/复用 + 登记（持 scope 与 remote/clone 锁），完成后自动入队 `datasource-sync`（`full`），其任务 id 见 add 任务详情的 `result.syncTaskId`（null = 入队失败）。clone 失败以任务 `errorCode` 回报（`GIT_AUTH_FAILED` / `GIT_REPO_NOT_FOUND` / `GIT_NETWORK_FAILED` / `GIT_BRANCH_NOT_FOUND` / `GIT_CLONE_TIMEOUT` / `SOURCE_EMPTY` / `CLONE_FAILED`）；`file://` 默认拒绝，仅 `KI_DATASOURCE_ALLOW_FILE_URL=1` 的隔离测试环境放行。**多映射（REQ-20261104-002）**：body 新增 `mappings: [{subdir, group}]`（1..N，传了就以它为准；`subdir` 留空 = 仓库根，`group:null` = 按该子目录顶层目录自动命名），校验失败 → `400` + `MAPPING_EMPTY` / `MAPPING_LIMIT`（上限 20，超出请拆多个 scope）/ `INVALID_SUBDIR` / `INVALID_GROUP` / `MAPPING_DUPLICATE` / `MAPPING_OVERLAP`，并回 `mappingIndex` / `conflictIndex` 供页面定位到行；任一子目录不存在 → **整源失败**（错误文案带「第 N 条映射」）。记录格式升到 `version: 3`：`mappings` 是真相，`dir` / `group` / `git.relativeRoot` 只是**首条映射**的兼容位 |
| `/api/datasource/update` | POST | **编辑同步参数（唯一写入口，不触发同步任务）**：body `{ scope, baseRevision?, patch:{ conflictMode?, conflictSuffix?, vector?, chunkSize?, chunkOverlap? } }`。只覆盖传入字段；身份字段（scope / 源目录 / Git URL / 分支 / 子目录 / 落点 Group）不可改（换源需移除后重加）。`chunkSize` 留空 = 默认 1000、`chunkOverlap` 留空 = 默认 150，重叠必须小于段长；`chunkSize` 取值 100–4000、`chunkOverlap` 取值 0–500，越界 → `400 INVALID_CHUNK`（只校验本次传入的字段，库里存的旧超界值不会阻塞改其它字段）。**不触碰 `lastSync` / `schedule`**：新参数自下次同步起生效，历史文档不回填（页面另提供「保存后立即全量同步」走 `/api/datasource/sync`）。`baseRevision` 与 `source.revision` 不一致 → `409 DATASOURCE_STALE`（多标签页乐观锁）；同 scope 有 `datasource-sync` 排队/运行 → `409 SYNC_IN_PROGRESS`（scope 写锁也会以 `SCOPE_OPERATION_BUSY` 兜底）；未登记 → 404；校验失败 → 400（`INVALID_CONFLICT` / `INVALID_CHUNK` / `INVALID_VECTOR`）。成功 `200 { ok:true, scope, record, changed[] }`（`changed` 为空表示无实际变更，不 bump revision） |
| `/api/datasource/prune` | POST | **数据源待删候选的唯一删除接口**（同步触发的写入口是 `/api/datasource/sync`）：body `{ scope, token, selected:[{group,relation}], dryRun? }`。服务端按当前源目录重算候选（扩展名/group/基线均与同步同源）并校验 token（失配 `409`）；`selected` 必填且 ≤500（超出 → `400 PRUNE_SELECTION_TOO_LARGE`），只删「所选 ∩ 可见候选」；**强制 `wikiDelete:false`** —— 只删知识库记录，不动源目录文件。成功回执带剩余 `pendingDelete`（新 token），支持分批删除 |
| `/api/datasource/schedule` | POST | **定时同步配置的唯一写入口**：body `{ scope, schedule: { enabled, mode:'interval'\|'at', intervalValue?, intervalUnit?:'minute'\|'hour'\|'day', at?, repeat?:'once'\|'daily', baseRevision? } }`。写 `datasource.json` 的 `schedule` 字段（scope 写锁 + 原子写），保存后立即重算调度器。校验失败 `400`：`SCHEDULE_INVALID` / `SCHEDULE_INVALID_MODE` / `SCHEDULE_INVALID_INTERVAL` / `SCHEDULE_INTERVAL_TOO_SMALL`（< 1 分钟）/ `SCHEDULE_INTERVAL_TOO_LARGE`（> 365 天）/ `SCHEDULE_AT_INVALID`（含夏令时跳变时刻）/ `SCHEDULE_INVALID_REPEAT`；`baseRevision` 与当前 `revision` 不一致 → `409 SCHEDULE_STALE`（多标签页乐观锁，带当前值）。成功 `200 { ok:true, scope, schedule, nextRunAt, schedulerDisabled }`；`schedulerDisabled` 为 `KI_DISABLE_DATASOURCE_SCHEDULER=1` 的只读回显（保存成功但不会自动执行）。运行态字段（`enabledAt` / `consecutiveFailures` / `lastAutoAt` / `lastAutoFor` / `lastAutoState` / `lastSkipReason` / `lastSkipAt`）只由服务端写，不接受客户端提交。其中 `enabledAt` 是**启用锚点**：「关闭 → 开启」时写入、关闭时清空、改间隔不重置；周期模式的 `nextRunAt` 依次以 `lastSync.at` → `lastAutoAt` → `enabledAt` 为基准（从未同步过的源靠锚点才不会让下次时间随每次读取向后滑）。三者都缺失（旧版本写入 / 从旧快照恢复）时按**已到期**返回（`nextRunAt = now`、`due`），调度器会补跑一次再回到正常节奏 |
| `/api/import/status` | GET | 轮询导入进度/结果（按 `jobId`） |
| `/api/import/cancel` | POST | 请求在当前 embedding/zvec 批次完成后取消导入（body: `{ "jobId": "..." }`） |

**其余路由**（鉴权与入队规则同上）：

| 路由 | 方法 | 说明 |
|------|------|------|
| `/api/tags` | GET | scope 下 tag 及文档数；会打开 Collection，走 write 通道 |
| `/api/doc/get` | GET | 读取单篇文档原文；只读 `read` 通道，导入期间不被排队 |
| `/api/doc/edit` | GET / POST | 读取 / 保存文档编辑。`scope` 必须是**文档所在的知识库**：传知识视图（聚合）会返回 `400 VIEW_NOT_WRITABLE` 并列出成员库 —— 不会再误报「文档不存在」 |
| `/api/doc/delete` | POST | 删除文档（`dryRun: true` 只做预检）。`scope` 同上必须是文档所在库；传视图名返回 `400 VIEW_NOT_WRITABLE`，不会给出 `exists: false` 的错误预检结论。响应带 `trash`（回收站条目回执）与 **`assetsOrphan`**：`{count, bytes, sample[]}` 是「删完之后本组再没有任何文档引用的图片」，**只报告不删除**（清理用 `ki assets gc`，默认 dry-run）；同组别处还在引用的共享图不计入。图片按组共享存放、没有回收站，所以不能在删文档时顺手删 —— 误删即破图且不可逆 |
| `/api/import/config` | GET | 当前 scope 的导入配置（扩展名 / 大小上限）+ 向量维度快照 |
| `/api/import/incomplete` | GET | 未完成重试清单；只读 `read` 通道 |
| `/api/import/retry-incomplete` | POST | 按清单重试未完成文件 |
| `/api/restore/status` | GET | restore / rebuild 任务进度与结果 |
| `/api/vector/status` | GET | 向量维度快照（读取，不排队） |
| `/api/vector/status/refresh` | POST | 主动刷新维度快照；引擎 5s 未响应时降级返回上次快照 |
| `/api/vector/optimize` | POST | 触发索引整理（同 `ki index-optimize`） |
| `/api/tasks` | GET | 任务列表（只含计数，明细走单条）。`?limit=` 1–500（默认 100）**只约束返回条数**；`total` 是**授权过滤后、分页前**的真实条数（上限为台账读取上限 2000），故 `total > tasks.length` 即表示被截断；`retainedForMs` 是台账保留期（当前 7 天），前端「最近任务保留 X」文案据此渲染 |
| `/api/tasks/:id` | GET | 任务详情 |
| `/api/tasks/:id/log` | GET | **任务运行日志**：`?tail=N`（0–1000，默认 100）。与台账解耦——两者保留期同为 7 天但清理机制不同（日志另有 50MB 总量上限、可能先被挤掉），故台账已清理时仍可能 `200` 并带 `expired:true` + 从日志头行恢复的 `head`。响应 `{ ok, taskId, expired, logFile, head, lines, totalLines, rotated, bytes }`；`logFile` **只返回文件名**（不暴露绝对路径）。`400 TASK_ID_INVALID` / `403 TASK_LOG_SCOPE_UNKNOWN`（日志在但头行损坏，无法校验 scope——不判 404，否则等于把已有日志判没）/ `403` scope 越权 / `404 TASK_LOG_NOT_FOUND`（台账与日志都没有） |

`/api/search-config` 返回 `{ "ok": true, "timeout": 3 }` 形式的秒级默认值；只读接口沿用 `/api/*` 的鉴权规则，配置读取异常按现有 API 错误契约返回 JSON 错误，不暴露 embedding API 密钥或端点。

`/api/import/status` 的 `job` 会返回 `state`（`running`/`done`/`failed`/`cancelled`）、`phase`（`scan`/`vectorize`/`persist`）、`progress` 和 `cancelRequested`。服务重启后内存中的 job 状态不保留，需要重新提交或查看 daemon 日志。

导入完成结果中的 `stats.conflicts` 和 `conflicts[]` 会报告同名文件的原 relation、最终 relation 及动作；向量更新只清理受影响文档，无关 Scope 文档不会被全量清空。

Web 导入页在第一批上传前生成 UUID `uploadId` 并存入浏览器，每批发送 `{scope, uploadId, batchIndex, batchCount, files}`——**不再在最后一批带 `finalize`**：全部批次上传完成后，前端先调 `/api/import/preflight` 做重复导入预检，`files.matched === 0` 直接调 `/api/import/run`（body 带 `group?/chunkSize?/chunkOverlap?/vector?/tags?/conflictMode?/conflictSuffix?`）启动导入，`matched > 0` 则展示清单等用户确认：可选「跳过重复文档」（`run` 带 `skipDuplicates: true`，服务端重算并剔除重复项后导入其余）、「仍然导入（会新建副本）」或「取消」（**取消则不导入任何内容**）。`skipDuplicates` 只在 Web 提供（CLI 无对应参数）。全部文件均为疑似重复时按钮禁用；服务端兜底 `ALL_FILES_DUPLICATES`，前端按 `errorCode` 渲染为可纠正提示（不落红色失败态）并恢复面板供改选。`/api/import/run` 对同一 `uploadId` 幂等——已有 job 时返回它，不重复启动。标签页重开时，前端先用 `/api/import/upload-status` 查询 `uploadId`：已生成 `jobId` 则继续查询导入结果，尚未传完则清除本地任务记录，由用户重新选择文件。旧客户端仍可先调用 `/api/import/upload`，再调用 `/api/import/run`。

**同步清理（`POST /api/import/prune`）**：导入页可选「同步清理」，`run` 带 `pruneStale:true` + `pickMode:'dir'` 时，导入结果会多一个 `prune` 块（`{ total, items:[{group,relation,sourcePath,untouched}], token, skipReason?, … }`），**只提示不自动删**。用户勾选后再调 `/api/import/prune`。三条不可破的同源约束：① `scannedRels` 必须与 run 用**同一扩展名白名单**重扫暂存目录（`scopes.<scope>.import.extensions`）；② `group` 取 run 时写入的 `uploadId` 会话快照，不用前端表单实时值；③ `preserveRels` 两侧一致。任一不同源 → 候选集漂移 → `token` 恒失配（`409`）。删除成功后候选集已变，前端会用 `dryRun:true` 重算换新 token（否则「失败项可重试」无法成立）。双闸门：本次路径与库中 `sourcePath` 重合率 <80%（多半是选错目录层级）或候选占比 >80% 时整体关闭，不产候选。

上传中站内切页不会取消任务；关闭或刷新标签页后，未传完的文件需要重新选择并上传。尚未启动导入的暂存目录在空闲满 24 小时后，于**下一次新上传**时惰性清理，不做定时扫描。已启动导入的上传目录会登记为源目录，后续编辑/同步可能使用，因此不参与这项清理。`/api/import/status` 的 job 仍是进程内状态，服务重启后可能无法查询，客户端应显示“状态待确认”。

- `/api/*` 与 MCP 会话隔离；非回环绑定时 Web 页面使用账号登录，MCP 客户端使用 Bearer Token。
- 前端**不启动/不关闭任何服务**，仅检测 MCP HTTP 状态并给出手动指引；向量可视化 zvec-studio 作为独立工具由用户手动启动，前端不集成跳转入口。

### `/api/chat/*`（侧边栏 AI 对话）

需在配置文件的 `llm` 段填写 `baseURL` / `model` / `apiKey`（见 [`docs/configuration.md`](./configuration.md#llm)），或在「AI 设置 → AI 资源 → 模型配置」界面填写（界面值单独保存、不写 config.yaml）。**未配置时接口仍可访问**：`GET /api/chat/config` 返回 `200 + enabled:false`，生成类接口返回 `503 CHAT_DISABLED`。会话文件落在 `{chatDir}/{scope}/`，与 `kb/` **完全分离**。

| 路由 | 方法 | 说明 |
|------|------|------|
| `/api/chat/config` | GET | 对话可用性：`enabled` / `model` / `baseURLHost` / `requestTimeoutMs` / `supportsTools` / `retrievalEnabled` / `ackRequired` / `maxToolRounds`。**不含 `apiKey` 与完整 URL 路径**；未就绪时仍 200 |
| `/api/chat/config/ack` | POST | 隐私确认（`{"ack":true}`，幂等）→ 原子写落盘 `llm.kbDisclosureAck: true` 并即时生效。**不支持取消确认**（撤销入口在配置文件） |
| `/api/chat/conversations` | GET | 会话列表（`?scope=&archived=0\|1&limit=&cursor=`），按 `(updatedAt, id)` 倒序；损坏文件该条标 `corrupted:true`、其余正常返回 |
| `/api/chat/conversations` | POST | 新建会话（`{scope, title?, systemPrompt?}`；title ≤48 字、systemPrompt ≤4000 字） |
| `/api/chat/conversations` | DELETE | 清空该 scope 全部会话（`?scope=`，幂等；**绝不触碰 `kb/`**） |
| `/api/chat/conversations/:id` | GET | 会话详情（含消息） |
| `/api/chat/conversations/:id` | PATCH | 改 `title` / `systemPrompt`；无任何可改字段 → 400 |
| `/api/chat/conversations/:id` | DELETE | 物理删除（级联删该会话的本地图片；**绝不动 `kb/`**） |
| `/api/chat/conversations/:id/archive` | POST | 归档 / 恢复（`{archived:boolean}`，幂等） |
| `/api/chat/conversations/:id/messages` | POST | 发消息（**SSE**） |
| `/api/chat/conversations/:id/regenerate` | POST | 重新生成（**SSE**；不新增 user 消息、`messageCount` 不变） |
| `/api/chat/conversations/:id/messages/:msgId` | PATCH | 编辑并重发（**SSE**；服务端在同一把会话锁内原子截断其后全部消息；只能编辑 user 消息） |

**SSE 事件序**（前端按 `data.type` 分派，**不使用** SSE `event:` 字段）：

```text
meta → [tool_start → tool_end]* → reasoning* → content* → sources? → usage? → done
```

- `done.warning`：`tool-rounds-exhausted`（已达检索轮次上限）/ `conversation-too-long`（建议新建会话）。
- `degraded.reason`：`tools-unsupported`（上游不支持工具调用）/ `retrieval-unavailable`（检索不可用）/ `semantic-degraded`（语义检索降级为全文）。**至多一条**，且必须向用户可见，不允许静默降级。
- 中止：客户端 abort → 服务端落盘已生成部分并回 `aborted`；`content` 为空则不落盘（不产生空气泡）。
- 错误分层：流建立**前**失败 → HTTP 状态码（`403 DISCLOSURE_REQUIRED` / `503 CHAT_DISABLED` / `409 CONVERSATION_GENERATING` / `404 CONVERSATION_NOT_FOUND`）；流建立**后**失败 → `error` 事件（不抛）。
- 鉴权与其他 `/api/*` 一致；**访问他 scope 的会话返回 403 而非 404**（防状态码探测枚举）。
- 同一会话**同时只允许一次生成**，并发请求返回 `409 CONVERSATION_GENERATING`。

## 第三方程序上传接口（`/open/v1`）

给**不在 ki 所在机器上的程序**（典型是 AI Agent）用的上传通道：对方只需要 `curl` / `tar`，不需要安装 ki。

它与 `/mcp`、`/api/*` 完全隔离，区别只在鉴权：

| 前缀 | 谁在用 | 鉴权方式 | 默认 |
|------|--------|----------|------|
| `/mcp` | IDE 里的 MCP 客户端 | Bearer Token（本机回环可免） | 永远开 |
| `/api/*` | 浏览器页面 | 页面登录 / 本机免登录 | 永远开 |
| `/open/v1/*` | 第三方程序 | **只认 Bearer Token**（本机也要带） | 默认开，`--no-upload-api` 可关 |

完整用法（curl / tar 示例、参数表、上限与调大方法、错误码、关闭方式）见 **[open-api.md](./open-api.md)**。

## 状态自查（`ki mcp status`）

用于确认「当前是否只有一个持锁进程」以及各 IDE 是否连到同一实例：

```bash
ki mcp status --host 127.0.0.1 --port 7423
```

输出为 JSON 契约：

```json
{
  "ok": true,
  "running": true,
  "target": { "host": "127.0.0.1", "port": 7423 },
  "healthz": { "ok": true, "name": "kisearch", "pid": 12345, "version": "...", "host": "0.0.0.0", "port": 7423 },
  "lock": { "pid": 12345, "host": "0.0.0.0", "port": 7423, "startedAt": "..." },
  "pidVisibility": "local",
  "managedTokens": { "count": 2 },
  "hint": "..."
}
```

- `managedTokens.count`：多 Token 存储（`~/.ki/mcp-tokens.json`）中的 Token 数量，仅报告数量、不回显明文。
- `pidVisibility`：健康实例的 pid 是否落在**当前进程的 PID 命名空间**内。`local` = 本机可见，能用 `kill` / `ki mcp stop` 停止；`remote` = 实例健康但属于另一个 PID 命名空间（容器 / 沙箱 / 远端主机接入同一 daemon 的正常现象），本地信号对它无效（`kill` 返回 `ESRCH`），需到启动它的宿主侧停止；`unknown` = 未探测到运行实例。

- `running=false` 且 `lock` 非空：可能是残留 lock（进程已退出）——直接重启即可，启动时会真实探活覆盖。
- `healthz.host/port` 即该实例对外声明的绑定地址，可据此核对所有 IDE 的 URL 是否一致。

## 条件鉴权

是否启用 Bearer Token 鉴权**由绑定地址决定**：

- **回环地址**（`127.0.0.1` / `localhost` / `::1`）：本机来源 + Host 回环 + 无 `X-Forwarded-For`/`X-Real-IP` 时，自动以管理员身份进入（免登录）；可用 `--no-local-admin` 或配置 `mcp.http.localAdmin: false` 关闭，关闭后本机也需登录。
  > ⚠️ **反向代理 / SSH 隧道**：本机管理员判定现在同时校验 TCP 源地址与 Host 头。nginx 保留外部 Host 时不会被误判为本机；SSH 端口转发通常源地址与 Host 都是本机，仍会免登录——对外暴露时请使用 `--no-local-admin`，并在代理层自行鉴权。
  > ⚠️ **升级提示**：`mcp.http.localAdmin` 此前只写进配置却不生效（等于永远按 `true` 运行）。该问题已修复，配置从此真正生效——如果配置文件里写着 `false` 而本机一直在免登录使用，升级并重启后会开始要求登录，请先确认本机有可用账号或 Token。
- **非回环地址**（`0.0.0.0` / 外网 IP，即远程跨机）：启动时必须有 **Bearer Token 或至少一个启用的 Web 账号**，否则拒绝启动（fail-loud）。Web 用户经 `/login` 登录；MCP 客户端仍使用 Bearer Token。

Token 来源优先级：`--token`/环境变量 `KI_MCP_TOKEN`（全权临时 Token）> 多 Token 存储 `~/.ki/mcp-tokens.json`（`ki mcp token generate --scope <...>` 创建），**绝不写入配置文件明文**；非回环启动时会在 stderr 明示本次生效的 Token 来源。鉴权中间件对 `/mcp` 所有方法校验 `Authorization: Bearer <token>`，按明文在存储中匹配（常量时间比较）得到授权 scope 集合，失败返回 401。

**Web 账号与 MCP Token 相互独立**：账号只用于登录页面（`ki user create` 管理），Token 只用于 MCP 客户端；Web 登录不会让 MCP 客户端获得访问权，反之亦然。管理员、读写账号、只读账号的权限边界见 [CLI · user](./cli.md#user)。

**scope 越权校验（RBAC）**：鉴权通过后，中间件会拦截 MCP `tools/call` 请求，提取其 `arguments.scope`（缺省 `default`；完全省略 `arguments` 字段时按缺省 `default` 参与校验），校验是否在该 Token 的授权 scope 集合内（`all` 通配全部）；越权返回 `403`。**例外**：无 scope 参数的枚举工具（`ki_scope_list`、`ki_view_list`）不做此单点校验，直接放行给工具层按授权集合过滤输出。`/api/*` 接口同样按其 scope 参数（query 或 body）做越权校验。

**只读校验（动作维度）**：同一鉴权链还会解析该 Token 的 `readOnly`。只读 Token 的会话只注册读工具（`tools/list` 不含写工具），且 `tools/call` 中对任何不在读工具白名单内的调用（含 batch 逐项）返回 `403 { code: 'TOKEN_READONLY' }`；详见上文「只读 Token」。

**枚举工具按授权过滤**：无 scope 参数的枚举工具（`ki_scope_list`、`ki_view_list`）会在**工具层按授权 scope 集合过滤返回结果**——持有限定 scope Token 的客户端只能看到自己被授权的 scope，无法通过枚举泄露其他 scope 的存在与结构（多租户下 scope 名往往即项目/客户代号）。本机免登录（回环）或 `all` 权限时不过滤。

> ⚠️ **回环绑定时提供 Bearer Token 会被忽略**：回环地址的 Bearer 鉴权已禁用，若此时仍传 `--token` 或设了 `KI_MCP_TOKEN`，启动会打印提示告知 Token 不生效。Web 页面仍可登录（`--no-local-admin` 时本机也需登录）；如需 Bearer 鉴权请绑定非回环地址。

## 浏览器写请求安全基线

对 `POST/PUT/PATCH/DELETE`（`/api/*` 与 `/mcp`）：

- **Origin**：必须与请求 Host 的 host + port 一致；scheme 允许 http/https（TLS 常由代理终止）。跨站 Origin、`Origin: null` 一律 403 `CSRF_ORIGIN_REJECTED`。
- **无 Origin**：若带 `Sec-Fetch-Site: cross-site`，同样 403；非浏览器客户端（Bearer / 本机脚本）通常无 Origin，不受影响。
- **Content-Type**：有请求体时必须为 `application/json` 或 `application/*+json`，否则 415 `UNSUPPORTED_CONTENT_TYPE`；无 body 的 POST（如登出）跳过。
- 反向代理必须保留外部 Host（或使用 `--no-local-admin` 并自行鉴权），否则同源请求可能被判跨站。
- 开发模式（Vite `:5173` / preview `:4173`）的 proxy 已保持浏览器 Host，不再改写为 daemon 地址，避免 Origin 与 Host 不一致。

## 启动守卫

非回环绑定启动时按凭据状态分支：

| 状态 | 行为 |
|---|---|
| `users.json` 损坏 | 拒绝启动 `USER_STORE_CORRUPT`，提示 `ki user list` |
| 无 Token + 无账号 | 拒绝启动 `MCP_HTTP_TOKEN_REQUIRED`，给出 `ki mcp token generate` / `ki user create` 两条出路 |
| 无 Token + 账号全部禁用 | 拒绝启动 `MCP_HTTP_ALL_ACCOUNTS_DISABLED`，提示 `ki user enable` / `ki user create` |
| 仅 Token | 允许启动；stderr 警告无可用 Web 账号，Web 登录不可用 |
| 仅启用账号 | 允许启动；stderr 警告 MCP 远程客户端仍需 Token |
| Token + 启用账号 | 正常启动 |

## 幂等单例守护

`ki mcp --http` 启动流程（探活与冲突检测均在启动预检之前执行）：

1. 向 `host:port/healthz` 发探活（免鉴权，短超时）。若命中健康的 kisearch 实例 → 打印“已有健康实例（含 pid），复用，退出”并 `exit(0)`，**全程不执行启动预检**——即使在缺 embedding API Key 等环境不完整的 shell 里重复执行也能正常复用。探活地址会将 `0.0.0.0` / `::` / `localhost` 归一到 `127.0.0.1`，确保同机不同写法命中同一实例。
2. 检查升级前遗留的 stdio 实例 lock（`~/.ki/mcp-stdio-<pid>.lock`，每实例一个，pid 存活校验）。若存在存活的旧版直连 stdio 实例 → 拒绝启动（`exit 1`）并指明冲突来源 pid；新版本 stdio 是 daemon 桥，不会产生这类 zvec owner 冲突。
3. 通过守卫后执行启动预检，再 `listen`。**embedding 侧的任何失败都只记录为 ⚠️ 警告并继续启动 —— 没有例外**：网络/超时/5xx/429、未配置 `embedding.apiKey`、密钥无效（401/403）、402 账户欠费、模型不存在等其它 4xx、实测维度与 `embedding.dimension` 不符，以及 `apiKey`/`baseURL` 在构造期就校验失败（请求根本发不出去）。理由：这些失败只有一个共同含义 —— **向量能力不可用**，而进程本身完全能服务：全文检索（FTS）、浏览、FTS-only 导入，以及前端三页面（导入/写入/检索）的动作层降级都不依赖 embedding；用拒绝启动来"提醒配置错了"，会把「向量暂缺」放大成整个产品不可用（含所有依赖 daemon 的 CLI 与 MCP 检索工具）。真正拒绝启动的只有**本地硬失败**：配置文件语法/字段校验失败（加载阶段即报错）、目录不存在/不可写、flock 冲突等。`ki doctor` 保持严格语义（上述 embedding 项仍报 ❌ 并以退出码 1 结束），`/api/health` 与启动预检同口径（降级为 warn）。降级期间页面对应提示：顶栏徽标「向量不可用」、导入/写入页禁用向量化并说明本次只写全文索引、检索页强制全文；CLI/MCP 检索自动降级为全文并返回 `degraded:true`。监听失败按错误码给出可诊断提示：`EADDRINUSE`（端口被占用且探活未命中健康实例，提示排查/换端口）、`EACCES`（<1024 端口需提权，建议换高位端口）、`EADDRNOTAVAIL`（本机无该地址）、`ENOTFOUND`（host 无法解析）——均 fail-loud，不自动 kill。
4. 成功监听后写按身份派生的 `~/.ki/mcp-http-<fingerprint>.lock`（记录 `pid` / `host` / `port` / `startedAt`），退出时清理。

因此在多台 IDE 的启动脚本里重复执行 `ki mcp --http` 是安全的：第一台真正拉起服务，其余探活命中后直接退出、复用同一持锁进程——且不要求这些环境都能通过预检。

## stdio 启动与 daemon 桥接

stdio 模式（默认 `ki mcp`）不直接打开 zvec，也不再与 HTTP 单例抢锁：

1. 客户端先按当前配置连接对应 Unix Socket daemon；daemon 不存在时自动拉起 `ki mcp --http --daemon` 并等待健康握手。
2. stdio 的 MCP 消息通过 Streamable HTTP 桥接到 daemon，工具执行和 scope 队列与 CLI/HTTP 请求共用。
3. daemon 配置指纹、协议版本或存活检查失败时，stdio 以明确错误退出；不会静默切换到 direct zvec 路径。

> 多个 stdio 客户端可以同时启动，它们共享同一个 daemon owner；`~/.ki/mcp-stdio-<pid>.lock` 仅用于 `stop`/`status` 进程管理，不代表 zvec 持锁者。HTTP daemon 退出后，stdio 客户端需要重新连接或由 IDE 重启。

## 一键关闭（`ki mcp stop`）

关闭本机所有 ki mcp 实例并清理 lock，适用于「迁移到 HTTP 单例前清场」或「手动排障后恢复干净状态」：

```bash
ki mcp stop
```

工作方式：

1. **定位**：遍历 `~/.ki/mcp-stdio-<pid>.lock`（每实例一个）与 `~/.ki/mcp-http-<fingerprint>.lock` 取服务进程 pid，并探活 `/healthz` 兜底（lock 被手动删过但服务仍在跑的场景）；
2. **身份校验**：发信号前读 `/proc/<pid>/cmdline` 确认目标确为 ki mcp 进程，pid 已被无关进程复用时跳过不杀（仅清陈旧 lock）；
3. **关闭**：SIGTERM 优雅退出（走退出钩子自动释放 lock 与向量库锁），超时 SIGKILL 兜底；
4. **清理**：移除残留/陈旧/损坏的 lock 文件，输出 JSON 报告（每个目标的处置结果 + 被清理的 lock 列表）。

输出契约：

```json
{
  "ok": false,
  "stopped": [
    { "pid": 4247, "kind": "http", "result": "unreachable", "reason": "..." }
  ],
  "cleanedLocks": ["/root/.ki/mcp-http-<其他身份>.lock"],
  "preservedLocks": ["/root/.ki/mcp-http-<当前身份>.lock"],
  "hint": "..."
}
```

- `stopped[].result` 四值：`terminated`（SIGTERM 优雅退出）、`killed`（SIGKILL 兜底）、`skipped`（pid 疑似被复用，未发信号）、`unreachable`（实例健康但不在当前 PID 命名空间内，本地信号无法送达）。
- `preservedLocks`：因**仍是健康实例**而刻意保留的 lock。跨 PID 命名空间时本机 `pidAlive` 为 false，旧实现会把它当陈旧锁删掉，导致 `status` 失去 `host`/`port` 回退依据；现在保留。
- **`ok` 与退出码同义**：只要存在未能真正停止的目标（`unreachable` / `skipped` / 停完旧 pid 仍在），`ok=false` 且退出码为 1。因此 `ki mcp stop && ki mcp --http --daemon` 这类命令链**不会**在停止失败时继续启动第二个 daemon。纯清理陈旧锁、无实例可停时仍为成功（`ok=true`，退出码 0）。
- 若停完之后端口上的 pid 变成了**新的** pid，视为旧实例已停止、是 IDE（command 型接入）重新拉起的，不计为本次失败。

相比手动 `kill <pid>`，它直接对真正的服务进程（即持锁者本体）发信号——`ki mcp` 实际是多层进程链（ki 壳 → npm exec → sh → node mcp-server），手动 kill 顶层壳会留下持锁的孤儿进程，造成「关了还提示冲突、lock 不释放」的假象。

> **跨 PID 命名空间（容器 / 沙箱 / 远端主机）**：`healthz` 走网络、拿得到对方自报的 pid，但本地 `kill` 对该 pid 返回 `ESRCH`。此时 `stop` 会报 `unreachable` 并以非零退出码失败，**不会**假装成功。真正的停止动作需在启动该实例的宿主侧执行。`ki mcp status` 的 `pidVisibility` 字段可提前确认这一点。

> 若被关闭的 stdio 实例由 IDE 以 command 型配置拉起，IDE 可能自动重启它；迁移 HTTP 单例的正确顺序是：先改 IDE 配置为 URL 型 → `ki mcp stop` → `ki mcp --http`。

> **已知局限**：升级前启动的旧 stdio 进程不写 lock、也无 HTTP 端口，三个定位来源均无法发现它（与启动守卫的「存量进程盲区」同源）；如怀疑仍有此类残留，用 `ps -ef | grep mcp-server` 人工确认后 kill，属一次性迁移成本。

## 后台常驻与重启（`--daemon` / `ki mcp restart`）

### 后台常驻（`--daemon` / `-d`）

`ki mcp --http` 默认**前台运行**（阻塞终端）。如需在服务器上长期部署、断开 SSH 后服务仍存活，加 `--daemon`（或 `-d`）：

```bash
ki mcp --http --daemon          # 后台常驻，终端立即返回
ki mcp --http -d                # 短别名，等价
ki mcp --http --web --daemon    # 含前端页面，同样后台常驻
```

- 守护进程脱离终端与父进程组，`ki` 壳退出后服务继续运行，`SSH` 断开不受影响。
- 启动后终端立即返回，可用 `ki mcp status` 确认是否就绪（启动含预检，需数秒）。
- **不带 `--http` 时 `--daemon`/`-d` 报错**（`MCP_DAEMON_REQUIRES_HTTP`）：stdio 模式依赖 stdin/stdout 通信，后台运行会丢失传输通道。
- 后台直接启动的进程 stdout/stderr 不落盘（丢弃），排障依赖 `ki mcp status` 与 `curl http://<host>:<port>/healthz`；`ki mcp restart` 会在停止旧实例前由父进程执行并输出启动预检报告，便于看到 embedding 警告。

### 一键重启（`ki mcp restart`）

```bash
ki mcp restart                  # 沿用上次运行的 host/port，后台常驻重启
ki mcp restart --host 0.0.0.0 --port 7423   # 显式覆盖 host/port 后重启
ki mcp restart --no-web         # 重启但关闭前端页面（覆盖上次 --web 的自动延续）
```

- **仅 HTTP 模式**；语义 = 关闭现有实例 + 以守护进程方式后台重启（重启后默认后台常驻）。
- **参数**：`ki mcp restart -h` 查看完整清单（该子命令有独立帮助，`status` / `stop` / `token` 同理）。
- **非法参数先拦后动**：`restart` 在**停止旧实例之前**校验未知参数，拼错时返回 `UNKNOWN_OPTION`（附「您是否想输入 --web？」式建议）且旧实例继续运行——不会出现「服务被停掉、新实例又起不来」。
- **幂等**：无运行实例时 `restart` 等价于直接启动（`ok:true` 且提示「已直接后台启动」）。
- **配置保留**：`host`/`port` 解析优先级为 CLI 参数 > lock 文件（上次运行值）> 配置文件 > 默认值；`--token`/`--allowed-hosts` 等其余参数透传给重启后的进程（Token 走既有三级优先级）。
- **`--web` 自动延续**：上次以 `--web` 启动（lock 记录 `web:true`）且本次未显式指定时，重启自动补回 `--web`；用 `--no-web` 可显式关闭，用 `--web` 可显式开启（`--no-web` 优先级高于 `--web`）。
- 输出 JSON 报告：`target`（重启后的 host/port）、`stopped`（被关闭的旧实例）、`cleanedLocks`（清理的 lock）、`preservedLocks`（因仍是健康实例而保留的 lock，同 `stop`）。

**停不掉时 fail-loud（`MCP_RESTART_STOP_FAILED` / `MCP_RESTART_TARGET_UNREACHABLE`）**：新进程起来后会在启动守卫里探活命中旧实例而「复用退出」，若不拦截，`restart` 会先打印 `restarted:true` 造成「重启成功但什么都没换」的假象。因此：

- **停之前**：若该端口上的健康实例不在当前 PID 命名空间内（容器 / 沙箱 / 远端主机接入同一 daemon），直接失败，**不停任何实例、也不启动新实例**——避免「本地服务被杀了、远端那个还在跑」。
- **停之后**：若停之前那个 pid 仍能被 `/healthz` 探到（pid 复用导致未发信号、SIGKILL 后 1s 未退出等），同样失败并报 `MCP_RESTART_STOP_FAILED`。
- 若端口上的 pid 换了新的，视为旧实例已停止、是 IDE 重新拉起的，不算失败。

> ⚠️ 重启后服务仍需数秒完成预检，`restart` 返回的 `ok:true` 表示已发起后台启动；请用 `ki mcp status` 确认就绪后再让 IDE 接入。

### 排查

- 查看当前持锁守护进程：`ls ~/.ki/mcp-http-*.lock` 后读取对应文件；stdio 实例：`ls ~/.ki/mcp-stdio-*.lock`（每实例一个，文件名即 pid）
- 旧版单文件残留：`~/.ki/mcp-stdio.lock`（无 pid 后缀）为历史遗留格式，新版已不读它；若确认无旧版进程在跑，可手动 `rm ~/.ki/mcp-stdio.lock` 清理
- 关闭全部实例并清理 lock：`ki mcp stop`
- 探活：`curl http://<host>:7423/healthz` → `{"ok":true,"name":"kisearch","pid":...,"version":"..."}`
- 若端口被占用且探活失败：确认是否为非 ki 进程占用，或换用 `--port` 另起端口。
- **鉴权失败（401）**：Token 无效或缺失。核对客户端 `Authorization: Bearer` 与 `ki mcp token list` 输出的明文完全一致（整段复制勿手抄）；若用全权临时 Token，确认 `--token`/`KI_MCP_TOKEN` 仍在生效。服务端 stderr 有失败原因日志。
- **越权拒绝（403）**：Token 有效但请求的 scope 不在授权内。多 scope（逗号分隔）调用逐段校验，任一段越权即整体拒绝。用 `ki mcp token update <id> --scope <scope>` 扩大该 Token 的授权（或确认客户端请求的 scope 正确）；服务端 stderr 日志含被拒的具体 scope 与授权范围。注意：无 scope 参数的枚举工具（`ki_scope_list` / `ki_view_list`）无参调用不受此校验限制，出现 403 说明请求的是带 scope 参数的工具或 /api 接口。

## 会话模型

- 每个客户端的 `initialize` 会新建一个 `StreamableHTTPServerTransport` + 一个 McpServer 实例，`mcp-session-id` 标识会话。
- 所有会话的 McpServer 共享 `vector-client` 的模块级单例 engine → 单进程单锁，并发请求由 worker 串行化。
- `POST /mcp`：带命中的 `mcp-session-id` 则复用；无 session 且为 `initialize` 则新建会话；否则 400。
- `GET /mcp`（SSE 下行）、`DELETE /mcp`（关闭会话）按 session id 查表转发。
- **会话上限**：默认最多 256 个并发会话，超出后新的 `initialize` 返回 `503`，防止会话无界增长耗尽内存。
- **空闲回收**：默认 30 分钟无活动的会话会被后台定时清扫关闭（应对客户端异常断开却未发 `DELETE` 的残留会话）；被回收的客户端下次请求需重新 `initialize`。

## 远程安全建议

- 生产远程暴露建议前置 **TLS 反向代理**（如 Nginx/Caddy），HTTP 服务本身只处理明文，TLS 由反代终结。
- 配合防火墙 / 安全组收敛来源 IP；跨机 IDE 来源不定时，可用 `--allowed-hosts` 限定 Host 头以缓解 DNS rebinding。
- Token 推荐用 `ki mcp token generate --scope <...>` 托管（强随机、不进 shell 历史与配置文件，且按 scope 最小授权）；怀疑泄露时 `ki mcp token delete <id>` 立即吊销（或 `ki mcp token update <id> --scope <...>` 收敛权限）。

## 配置文件默认值

可在 `~/.ki/config.yaml` 预置 HTTP 默认监听参数（**不含 token**），CLI 参数优先：

```yaml
mcp:
  http:
    host: 0.0.0.0
    port: 7423
    allowedHosts:
      - ide.example.com
    localAdmin: true        # false = 本机访问也需登录
    uploadApi: true         # false = 关闭 /open/v1/import/*
    uploadMaxBytes: 536870912   # 第三方上传单次请求体上限（默认 512MB）
```

## 优雅退出

收到 `SIGINT` / `SIGTERM` 时：关闭所有会话 transport（含空闲清扫定时器）→ 强制断开残留的 keep-alive / SSE 长连接 → 释放向量库锁 → 关闭 http server → 删除 lock 文件。整个流程有 5 秒兜底超时，超时则强制 `exit`，杜绝残留进程仍持锁。

> 注意：`kill -9`（SIGKILL）/ 断电不会触发优雅退出，lock 文件会残留但无害（下次启动真实探活后覆盖）；正常停机请用 `SIGTERM` / `SIGINT`（`Ctrl-C`）。

## 相关文档

- [给外部程序的上传接口（`/open/v1`）](./open-api.md) — `curl` / `tar` 推送文档、进度查询、开关
- [CLI 参考 · `mcp` 命令](./cli.md) — 完整命令与工具清单
- [架构与协作关系](./architecture.md) — 分层关系、向量层与标签
