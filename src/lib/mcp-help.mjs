/**
 * mcp-help.mjs —— `ki mcp` 全部帮助文本的**唯一真源**。
 *
 * 为什么是 .mjs 而不是 .ts：
 *   `bin/ki.mjs` 是纯 Node ESM（不走 jiti），它要能在**不加载任何 TS 模块**的前提下直接
 *   打印帮助——这是 `ki mcp -h` 从 3.4s 降到 ~0.05s 的唯一办法。若帮助文本留在
 *   `src/mcp-server.ts`（.ts），bin 就必须 spawn jiti 才能读到它，优化即失效。
 *   放在 .mjs 后：bin `import` 它 ≈0ms，src 侧 jiti 也能直接 import（.mjs 无需转译）。
 *
 * 谁在用：
 *   - `bin/ki.mjs`：命中 `ki mcp ... -h` 时直接打印，**不 spawn jiti**
 *   - `src/mcp-server.ts`：正常路径的帮助输出，从本文件 import
 *
 * ⚠️ 两份实现各自调用同一常量，因此不存在「文本漂移」风险（这正是 #17 的教训：
 *    当时 token 帮助走特例分支、restart/status/stop 被父级吃掉，根因是"两处各写一份"）。
 *    守卫测试 `test/cli-help.test.ts` 会断言 bin 短路输出与本文件逐字一致。
 */

/** 父级帮助：`ki mcp -h` / `ki mcp --help` */
export const MCP_HELP = `ki mcp - 启动 kisearch MCP Server

用法：
  ki mcp                        stdio 模式（默认，桥接本机 daemon）
  ki mcp --http                 HTTP 共享单例/唯一 zvec owner（默认回环 127.0.0.1:7423，本机免鉴权）
  ki mcp --http --daemon        HTTP 模式后台常驻运行（-d 同义，脱离终端）
  ki mcp restart                重启 HTTP 单例（仅 HTTP 模式，后台常驻；参数见 ki mcp restart -h）
  ki mcp status                 查看 HTTP 单例运行状态（只读，不启动服务；参数见 ki mcp status -h）
  ki mcp stop                   关闭本机所有 ki mcp 实例并清理 lock（参数见 ki mcp stop -h）
  ki mcp token generate --scope <scope> [--label <name>] [--read-only]  生成授权 Token（scope 必填：单个/逗号分隔多个/all）
  ki mcp token list             列出所有 Token（含明文、授权 scope、访问模式）
  ki mcp token update <id> [--scope <scope>] [--read-only|--read-write]
                                改授权 scope / 切换只读（两项至少给一个）
  ki mcp token delete <id>      删除指定 Token（立即失效）
  ki mcp token adopt [--owner <admin>] [--id <tokenId>]
                                把旧 ownerless Token 显式迁移给管理员
  ki mcp token -h               查看 token 子命令与参数说明

只读 Token：远程 MCP 客户端连上后看不到写工具（new/update/delete 均不可用），
  且即使构造 tools/call 也会被拒绝。适用于只应检索、不应改库的 AI 客户端。

HTTP 模式参数：
  以下参数对 ki mcp --http 与 ki mcp restart 均有效（restart 的完整清单见 ki mcp restart -h）：
  --host <addr>                 绑定/对外地址（默认 127.0.0.1；写域名则绑 0.0.0.0 且只接受该域名的 Host；非回环需鉴权 Token）
  --port <port>                 端口（默认 7423）
  --token <value>               全权临时 Token（进程级，优先级高于多 Token 存储；也可用环境变量 KI_MCP_TOKEN）
  --allowed-hosts <a,b>         允许的 Host 头白名单（逗号分隔）
  --no-local-admin              关闭本机回环免登录（本机访问也需登录；配置 mcp.http.localAdmin=false 同义）
  --no-upload-api               关闭第三方上传 API（/open/v1/import/* 返回 404；Web 与 MCP 不受影响）
  --upload-api                  显式开启第三方上传 API（restart 时用于覆盖上次的 --no-upload-api）
  --web                         HTTP 模式下同时提供前端静态页面（web/dist，浏览器访问 http://<host>:<port>/）
  --no-web                      显式关闭前端页面（restart 时用于覆盖上次的 --web 延续）
  --daemon, -d                  后台常驻运行（仅 HTTP 模式，含 --web；脱离终端）

提示：CLI、stdio MCP、HTTP MCP 共用同一 daemon；daemon 不可用时客户端会自动拉起，失败将明确报错。`;

/** `ki mcp token -h` 专用 */
export const TOKEN_HELP = `ki mcp token - 管理 MCP 授权 Token

用法：
  ki mcp token list
  ki mcp token generate --scope <scope> [--label <name>] [--read-only]
  ki mcp token update <id> [--scope <scope>] [--read-only|--read-write]
  ki mcp token delete <id>
  ki mcp token adopt [--owner <admin>] [--id <tokenId>]

子命令：
  list                   列出所有 Token（含短 ID、明文、授权 scope、访问模式、创建时间）
  generate               生成授权 Token（scope 必填：单个 / 逗号分隔多个 / all 表示全部）
  update                 改授权 scope / 切换访问模式（两项至少给一个，可只改其中一项）
  delete                 删除指定 Token（立即失效）
  adopt                  把旧版本无归属 Token 显式迁移给管理员；不改 owner 的其他记录

参数：
  --scope <scope>        授权范围：单个 scope / 逗号分隔多个 / all（表示全部）
  --label <name>         展示名称（generate 用；缺省按日期生成）；CLI 创建的 Token 默认归属管理员
  --owner <admin>        adopt 目标管理员（用户名或 id；缺省唯一启用管理员 / local-admin）
  --id <tokenId>         adopt 只迁移指定 Token（缺省全部 ownerless Token）
  --read-only            只读模式：远程客户端看不到写工具，构造 tools/call 也会被拒绝
  --read-write           读写模式（update 用于切回读写；与 --read-only 互斥）

说明：
  - Token 明文落盘在 ~/.ki/mcp-tokens.json（0600），请勿粘贴到公开渠道
  - <id> 为 8 位短 ID，用 ki mcp token list 查看
  - 只读仅对非回环来源生效：本机 127.0.0.1 直连免鉴权，不受该限制
  - 已连接的 MCP 客户端需重连才能刷新工具列表（新请求立即按新权限校验）`;

/** `ki mcp restart -h` 专用 */
export const RESTART_HELP = `ki mcp restart - 重启 HTTP 单例（仅 HTTP 模式，后台常驻）

用法：
  ki mcp restart [--host <addr>] [--port <port>] [选项]

语义：
  关闭现有 HTTP 实例 → 以守护进程方式后台重新拉起 → 等 healthz 就绪后输出 JSON 报告。
  无运行实例时等价于直接启动（幂等）。

参数：
  --host <addr>          绑定/对外地址（命令行 > lock 记录值 > 配置 > 默认；域名会记进 lock 供下次沿用）
  --port <port>          端口（同上解析顺序）
  --token <value>        全权临时 Token（进程级，优先级高于多 Token 存储；也可用环境变量 KI_MCP_TOKEN）
  --allowed-hosts <a,b>  允许的 Host 头白名单（逗号分隔）
  --no-local-admin       关闭本机回环免登录
  --web                  同时提供前端静态页面（web/dist）
  --no-web               显式关闭前端页面（覆盖上次 --web 的自动延续）
  --upload-api           显式开启第三方上传 API
  --no-upload-api        显式关闭第三方上传 API
  -h, --help             查看本帮助

开关的延续规则（未显式指定时）：
  --web / --no-web           沿用上次运行值（lock）；--no-web 优先于 --web
  --upload-api / --no-upload-api
                             按 命令行 > 配置文件 > lock > 默认(true) 取值
  --host / --port            沿用上次运行值（lock）

错误码：
  UNKNOWN_OPTION                 未知参数（附拼写建议）；校验发生在停止旧实例之前，旧实例不受影响
  MCP_RESTART_PREFLIGHT_FAILED   重启预检失败（配置/目录硬错误），旧实例未停止
  MCP_RESTART_STOP_FAILED        旧实例停不下来，未启动新实例
  MCP_RESTART_TARGET_UNREACHABLE 目标在其它 PID 命名空间（容器/沙箱/远端），需在宿主侧执行
  MCP_RESTART_FAILED             新实例启动阶段退出（旧实例已停止）

示例：
  ki mcp restart                       沿用上次 host/port/web 状态重启
  ki mcp restart --web                 显式开启前端页面
  ki mcp restart --no-web --port 7424  换端口并关闭前端页面`;

/** `ki mcp status -h` 专用 */
export const STATUS_HELP = `ki mcp status - 查看 HTTP 单例运行状态（只读，不启动服务）

用法：
  ki mcp status [--host <addr>] [--port <port>]

参数：
  --host <addr>  探测目标地址（解析顺序：命令行 > lock 运行值 > 配置文件 > 默认）
  --port <port>  探测目标端口（同上解析顺序）
  -h, --help     查看本帮助

输出要点：
  running        本机是否探测到健康实例
  target         实际探测的 host:port
  pidVisibility  local（本机可停）/ remote（跨 PID 命名空间）/ unknown
  lock           上次运行的启动参数快照（含 web / uploadApi，restart 据此延续）
  stdioInstances 升级前遗留的直连 stdio 实例（restart 会拒绝静默关闭）`;

/** `ki mcp stop -h` 专用 */
export const STOP_HELP = `ki mcp stop - 关闭本机所有 ki mcp 实例并清理 lock

用法：
  ki mcp stop [--host <addr>] [--port <port>]

参数：
  --host <addr>  目标地址（解析顺序：命令行 > 配置文件 > 默认）
  --port <port>  目标端口（同上解析顺序）
  -h, --help     查看本帮助

行为：
  - 按 lock / healthz 定位真正的服务进程再发信号，规避「杀顶层壳留下持锁孤儿」
  - 存在未能停止的目标时 ok:false 且退出码 1（fail-loud，不谎报已关闭）
  - 跨 PID 命名空间（容器/沙箱/远端）的目标报 unreachable，需在启动它的宿主侧执行
  - 升级前启动的旧 stdio 进程不写 lock，本命令无法定位，需 ps 人工确认`;
