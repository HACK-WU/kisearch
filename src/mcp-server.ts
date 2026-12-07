import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { buildKiMcpServer } from './lib/mcp-server-factory.js';
import { enableIdleClose } from './lib/vector-client.js';

// MCP Server 装配已抽到 lib/mcp-server-factory.ts —— 本文件末尾有 startMcpServer() 入口副作用，
// 任何单测 import 它都会真的把服务跑起来。这里 re-export 保持既有契约（stdio 与 HTTP 共用同一工厂）。
export { buildKiMcpServer };
import { loadConfig, invalidateConfigFreshness, getConfigLoadIssue } from './lib/config.js';
import { getViewId, listViewNames, readViews, viewNameCharsetError } from './lib/scope-view.js';
import { captureDaemonIdentity, isDaemonIdentityDrifted } from './lib/scope-collection.js';
import { getSharedOperationCoordinator } from './lib/operation-coordinator.js';
import { runHealthCheck, renderHealthReport } from './lib/health-check.js';
import { readKiVersion, startVersionGuard } from './lib/version-guard.js';
import { SERVICE_NAME } from './lib/constants.js';
import { jitiCliPath } from './lib/jiti-cli.mjs';
import { detectUnknownFlags, parseIntArg, failJson } from './lib/cli-args.js';
import {
  startHttpMcpServer,
  printHttpStatus,
  isLoopbackHost,
  fetchHealthz,
  probeHost,
  getHttpLockPath,
  DEFAULT_MCP_HTTP_PORT,
  DEFAULT_MCP_HTTP_HOST,
} from './lib/mcp-http.js';
import { listLiveStdioLocks } from './lib/mcp-stdio-lock.js';
import { startDaemonRpcServer } from './lib/daemon-rpc.js';
import { initScopeUsage } from './lib/scope-usage.js';
import { startStdioDaemonBridge } from './lib/daemon-bridge.js';
import { startDataSourceScheduler, stopDataSourceScheduler } from './lib/datasource-scheduler.js';
import { DEFAULT_UPLOAD_MAX_BYTES } from './lib/open-api/constants.js';
import { describeUploadApiReuseMismatch, resolveUploadApi } from './lib/upload-api-flag.js';
import { getUserStoreStatus, isUserActive, listUsers } from './lib/user-store.js';

/**
 * 向量库空闲释放锁超时（ms）：daemon 空闲后释放已打开的 Collection。
 *
 * 2026-09-14 并发查询实测：3s 过于激进——空闲后首个查询需重付 open（实测 355–418ms，
 * 占冷查总延迟 20–40%），且频繁 close/open 放大与在途请求的竞态窗口。
 * daemon 是向量库的唯一 owner，持锁本身不影响其他使用者，故放宽到 30s。
 */
const VECTOR_IDLE_CLOSE_MS = 30_000;
import { stopMcpInstances } from './lib/mcp-stop.js';
import {
  createToken,
  updateToken,
  deleteToken,
  listTokensStrict,
  resolveScopesArg,
  tokenCount,
  isReadOnlyFieldInvalid,
  tokenLabel,
  tokenCreator,
  resolveDefaultCliTokenOwner,
  adoptOwnerlessTokens,
  LOCAL_ADMIN_OWNER_ID,
  ALL_SCOPES,
} from './lib/mcp-token.js';

interface McpCliOptions {
  http: boolean;
  host: string;
  port: number;
  token?: string;
  allowedHosts?: string[];
  /** 本机回环免登录自动管理员（默认 true；--no-local-admin 或配置 false 关闭） */
  localAdmin: boolean;
  /** --web：HTTP 模式下同时提供前端静态页面（web/dist） */
  web: boolean;
  /** 第三方上传 API 开关（CLI > 配置 > 默认 true） */
  uploadApi: boolean;
  /** 只读取件开关（配置 mcp.http.downloadApi，缺省 true；REQ-20261124-002） */
  downloadApi: boolean;
  /** 第三方上传单次请求体上限（字节，配置 mcp.http.uploadMaxBytes 或内置默认） */
  uploadMaxBytes: number;
}

/** 帮助文本：-h/--help 与未知参数时共用 */
const MCP_HELP = `ki mcp - 启动 kisearch MCP Server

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
  --host <addr>                 绑定地址（默认 127.0.0.1；非回环绑定需鉴权 Token）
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

/** 帮助文本：`ki mcp token -h/--help` 专用（含四个子命令各自的参数） */
const TOKEN_HELP = `ki mcp token - 管理 MCP 授权 Token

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

/** 帮助文本：`ki mcp restart -h/--help` 专用 */
const RESTART_HELP = `ki mcp restart - 重启 HTTP 单例（仅 HTTP 模式，后台常驻）

用法：
  ki mcp restart [--host <addr>] [--port <port>] [选项]

语义：
  关闭现有 HTTP 实例 → 以守护进程方式后台重新拉起 → 等 healthz 就绪后输出 JSON 报告。
  无运行实例时等价于直接启动（幂等）。

参数：
  --host <addr>          绑定地址（解析顺序：命令行 > lock 上次运行值 > 配置文件 > 默认）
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

/** 帮助文本：`ki mcp status -h/--help` 专用 */
const STATUS_HELP = `ki mcp status - 查看 HTTP 单例运行状态（只读，不启动服务）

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

/** 帮助文本：`ki mcp stop -h/--help` 专用 */
const STOP_HELP = `ki mcp stop - 关闭本机所有 ki mcp 实例并清理 lock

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

/**
 * 子命令 → 专属帮助文本。
 *
 * 为什么需要这张表：`-h` 门禁排在子命令分发之前且只判 `argv.includes('-h')`，
 * 不区分位置——没有这张表时 `ki mcp restart -h` 会打印父级帮助，子命令可用参数
 * 永远看不到。token 曾踩过同一个坑（2026-11-04 只修了 token 一个），
 * restart / status / stop 是同一族副本。
 */
const SUBCOMMAND_HELP: Record<string, string> = {
  token: TOKEN_HELP,
  restart: RESTART_HELP,
  status: STATUS_HELP,
  stop: STOP_HELP,
};

/** 需要消费下一个 token 作为值的 `--flag`（其值不应被当作裸参数/未知参数） */
const MCP_VALUE_FLAGS = new Set(['--host', '--port', '--token', '--allowed-hosts']);

/**
 * `ki mcp` 认识的全部 `--flag`（含带值与布尔型）。
 *
 * 单一出处：`parseMcpArgs` 的未知参数校验与 `runRestartCommand` 的前置校验共用本表。
 * 两处各写一份会漂移——新增 flag 时只改一处，另一条路径就会把合法参数报成未知，
 * 或（更糟）把非法参数放行到子进程。
 */
const MCP_KNOWN_FLAGS = [
  '--http', '--host', '--port', '--token', '--allowed-hosts', '--no-local-admin',
  '--status', '--web', '--no-web', '--daemon', '--upload-api', '--no-upload-api',
];

/**
 * 取首个裸参数（子命令名）：跳过 `--flag` 及其分离值、跳过短 flag。
 * 只用于帮助门禁与子命令识别，不做合法性校验。
 */
function firstPositional(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      if (!a.includes('=') && MCP_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    return a;
  }
  return undefined;
}

/** 从 args 取 --flag 的值（支持 --flag=value 与 --flag value 两种形式） */
function getFlagValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) return args[i + 1];
    if (a.startsWith(name + '=')) return a.slice(name.length + 1);
  }
  return undefined;
}

/** 解析 HTTP 绑定地址（CLI > 配置文件 > 默认），供 status 与启动共用 */
function resolveHttpPort(args: string[], httpCfg: { port?: number }): number {
  const portRaw = getFlagValue(args, '--port');
  if (portRaw !== undefined) {
    return parseIntArg(portRaw, DEFAULT_MCP_HTTP_PORT, '--port', { min: 1, max: 65535 });
  }
  if (httpCfg.port !== undefined) {
    if (!Number.isInteger(httpCfg.port) || httpCfg.port < 1 || httpCfg.port > 65535) {
      failJson(
        `配置文件 mcp.http.port 非法（${String(httpCfg.port)}）：端口须为 1-65535 的整数。`,
        'MCP_HTTP_PORT_INVALID',
      );
    }
    return httpCfg.port;
  }
  return DEFAULT_MCP_HTTP_PORT;
}

/** 解析 ki mcp 的命令行参数（无 --http 时走 stdio，行为不变） */
function parseMcpArgs(args: string[]): McpCliOptions {
  // --status 仅为弃用别名（已改为 `ki mcp status` 子命令，分发在 startMcpServer 中提前 return）；
  // 保留在 MCP_KNOWN_FLAGS 里是为了让 `--http --status` 这类混写不被 detectUnknownFlags 误报未知参数。
  detectUnknownFlags(args, MCP_KNOWN_FLAGS, [...MCP_VALUE_FLAGS], MCP_HELP);

  const http = args.includes('--http');
  // --web 显式开启；--no-web 显式关闭（优先级高于 --web，二者同时出现时以后者为准）
  const web = args.includes('--web') && !args.includes('--no-web');
  const daemon = args.includes('--daemon');
  if (!http) {
    // --daemon/-d 仅 HTTP 模式有意义：stdio 依赖 stdin/stdout 通信，后台运行会丢失传输通道
    if (daemon) {
      failJson(
        '--daemon/-d 仅支持 HTTP 模式，需配合 --http 使用（如 ki mcp --http --daemon）。stdio 模式通过 stdin/stdout 通信，无法后台运行。',
        'MCP_DAEMON_REQUIRES_HTTP',
      );
    }
    // 上传开关只对 HTTP 服务有意义：stdio 模式不监听端口，提示一行而不是报错
    // （报错会让既有的 IDE 配置里多一个 flag 就起不来）。
    if (args.includes('--upload-api') || args.includes('--no-upload-api')) {
      process.stderr.write(
        '提示：stdio 模式没有 HTTP 服务，--upload-api / --no-upload-api 不生效；如需开关上传通道请用 ki mcp --http --daemon。\n',
      );
    }
    return { http: false, host: '', port: 0, localAdmin: true, web, uploadApi: true, downloadApi: true, uploadMaxBytes: DEFAULT_UPLOAD_MAX_BYTES };
  }

  const config = loadConfig();
  const httpCfg = config.mcp?.http ?? {};
  // 启动时没有「上次运行值」可言（那是 restart 的事），故只按 CLI > 配置 > 默认 解析
  const upload = resolveUploadApi({ cliArgs: args, configValue: httpCfg.uploadApi });
  // 读出口没有 CLI flag（只走配置）：关闭是收紧动作，必须显式写 `downloadApi: false`
  const downloadApi = httpCfg.downloadApi !== false;
  const uploadMaxBytes = httpCfg.uploadMaxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;

  const host = getFlagValue(args, '--host') ?? httpCfg.host ?? DEFAULT_MCP_HTTP_HOST;

  const port = resolveHttpPort(args, httpCfg);

  const tokenFromFlag = getFlagValue(args, '--token');
  if (tokenFromFlag !== undefined) {
    process.stderr.write(
      '提示：通过 --token 传入 Token 会暴露在进程列表/命令历史中，推荐改用环境变量 KI_MCP_TOKEN。\n',
    );
  }
  const token = tokenFromFlag ?? process.env.KI_MCP_TOKEN;
  let resolvedToken = token;
  let tokenSource = tokenFromFlag !== undefined ? '--token 参数' : token ? '环境变量 KI_MCP_TOKEN' : '';

  // NEG-03：回环绑定时鉴权被禁用，此时提供 Token 不生效，明确告知避免安全误判
  if (isLoopbackHost(host) && (tokenFromFlag !== undefined || process.env.KI_MCP_TOKEN)) {
    process.stderr.write(
      `提示：当前绑定回环地址（${host}），鉴权已禁用，提供的 Token 不生效；` +
        `如需鉴权请绑定非回环地址（--host 0.0.0.0 或具体 IP）。\n`,
    );
  }
  const allowedHostsRaw = getFlagValue(args, '--allowed-hosts');
  const allowedHosts = allowedHostsRaw
    ? allowedHostsRaw.split(',').map((s) => s.trim()).filter(Boolean)
    : httpCfg.allowedHosts;
  const localAdmin = !args.includes('--no-local-admin') && httpCfg.localAdmin !== false;

  // 非回环绑定必须可鉴权（远程裸奔不安全）：
  //   - 显式全权临时 Token（--token/env）优先，进程级生效，优先级高于存储；
  //   - 否则走多 Token 存储（~/.ki/mcp-tokens.json，ki mcp token generate 创建），须至少存在一个。
  // 回环绑定不校验存储：鉴权本就禁用，Token 不会生效。
  if (!isLoopbackHost(host) && (!resolvedToken || !resolvedToken.trim())) {
    const count = tokenCount();
    const userStatus = getUserStoreStatus();
    if (userStatus.corrupt) {
      failJson(
        `账号文件损坏或无法解析（~/.ki/users.json）。请先在本机执行 ki user list 检查并修复，` +
          `修复前拒绝启动，避免把损坏状态当成“无账号”。`,
        'USER_STORE_CORRUPT',
      );
    }
    if (count === 0 && userStatus.enabled === 0) {
      if (userStatus.total > 0) {
        failJson(
          `HTTP 模式绑定非回环地址（${host}）时，所有 Web 账号均被禁用且没有 MCP Token：` +
            `请在本机执行 ki user enable <username>，或 ki user create <username> --role admin；` +
            `也可执行 ki mcp token generate --scope <...> 创建 Token。`,
          'MCP_HTTP_ALL_ACCOUNTS_DISABLED',
        );
      }
      failJson(
        `HTTP 模式绑定非回环地址（${host}）时需配置鉴权：` +
          `推荐执行 ki mcp token generate --scope <...> 创建授权 Token，` +
          `或设置环境变量 KI_MCP_TOKEN / 传入 --token <值>（全权临时 Token）；` +
          `也可执行 ki user create <username> --role admin 创建 Web 登录账号。` +
          `（若仅本机访问，可用默认回环绑定免鉴权）`,
        'MCP_HTTP_TOKEN_REQUIRED',
      );
    }
    if (count > 0) {
      tokenSource = `多 Token 存储（~/.ki/mcp-tokens.json，共 ${count} 个）`;
      if (userStatus.enabled === 0) {
        process.stderr.write(
          '警告：当前没有可用的 Web 登录账号；Web 登录不可用，MCP 客户端请使用 Bearer Token。\n',
        );
      }
    } else {
      process.stderr.write(
        `提示：当前没有 MCP Token；Web 登录使用账号（${userStatus.enabled} 个启用），` +
          `MCP 远程客户端需先执行 ki mcp token generate --scope <...>。\n`,
      );
    }
  }

  // REQ-04：非回环模式明示 Token 来源，避免“改了文件/环境变量为何不生效”的困惑
  if (!isLoopbackHost(host) && tokenSource) {
    process.stderr.write(
      `鉴权 Token 来源：${tokenSource}（优先级 --token > KI_MCP_TOKEN > 多 Token 存储）。\n`,
    );
  }

  return {
    http: true,
    host,
    port,
    token: resolvedToken,
    allowedHosts,
    localAdmin,
    web,
    uploadApi: upload.uploadApi,
    downloadApi,
    uploadMaxBytes,
  };
}

/**
 * 把 `--scope` 里的名字按「当前是否已存在同名视图」分流到 scopes / viewGrants。
 *
 * 为什么按当前视图表判定：用户敲 `--scope team` 时的**意图**取决于 team 是什么。
 * 若 team 已是视图，就应记成视图授权（便于将来迁移与审计）；如果先授权、后建视图
 * （前向声明），当时会落进 scopes —— 运行时两者同权，不影响安全，
 * 由 `ki mcp token list` 标「分类可能过时」，可用 `--view` 一键纠正。
 *
 * @param forcedViews `--view` 显式声明的名字，**无条件**归入 viewGrants
 */
function splitGrants(scopeRaw: string | undefined, viewRaw: string | undefined): { scopes: string[]; viewGrants: string[] } {
  let known: Set<string>;
  /** 视图名 → 稳定 ID（D7：授权落 ID，改名不断授权） */
  let idByName: Map<string, string>;
  /** 视图名 → 成员（授权视图时自动带上成员，见下面的 autoMembers） */
  let membersByName: Map<string, string[]>;
  try {
    const views = readViews(loadConfig());
    known = new Set(Object.keys(views));
    idByName = new Map(Object.entries(views).map(([name, def]) => [name, def.id]));
    membersByName = new Map(Object.entries(views).map(([name, def]) => [name, [...def.members]]));
  } catch {
    known = new Set(); // 视图文件损坏时不阻塞授权，退化为全部记入 scopes
    idByName = new Map();
    membersByName = new Map();
  }

  const viewGrants: string[] = [];
  /**
   * 授权视图时**自动带上成员**（落进 scopes）。
   *
   * 为什么必须自动补：运行期规则是「视图名被授权 ∧ 全部成员也被授权」才放行
   * （`scope-access.ts`）。只写 `--view team` 而不写成员，会得到一个
   * 「授权成功、但所有读都 403」的 Token —— 用户看到的是"授权了却用不了"，
   * 且 403 文案为了防枚举刻意不解释原因，极难自查。
   *
   * 自动补全后：MCP 与 REST 两条通道结论一致，且 `token list` 里仍能看到被补了哪些库。
   * 反向（视图后续新增成员）不会被自动补 —— 那属于扩大可读范围，必须管理员显式动作。
   */
  const autoMembers: string[] = [];

  /**
   * 记录一条视图授权。
   * 已知视图 → 落**稳定 ID**（改名免疫）；未知名字 → 按原样保留（003 §3.2 的前向声明）。
   */
  const addView = (nameOrId: string): void => {
    const grant = idByName.get(nameOrId) ?? nameOrId;
    if (!viewGrants.includes(grant)) viewGrants.push(grant);
    for (const m of membersByName.get(nameOrId) ?? []) {
      if (!autoMembers.includes(m)) autoMembers.push(m);
    }
  };

  for (const v of (viewRaw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    /*
     * ★ 这里**不能**只放宽 ASCII 正则了事：一旦放开，任意字符串（含 `a,b`、`../x`）
     *   都能被写进 token 授权。改用 §1.4 的视图名规则做字符集校验，
     *   既支持中文，又挡住分隔符与路径语义。
     */
    const formatError = viewNameCharsetError(v);
    if (formatError) {
      failJson(`视图名 "${v}" 不合法：${formatError}`, 'MCP_TOKEN_VIEW_INVALID');
    }
    if (!known.has(v)) {
      // 前向声明：允许先授权、后建视图（003 §3.2），但要提醒它还没绑定 ID
      process.stderr.write(
        `[kisearch] 视图「${v}」尚不存在，已按名字记录授权；创建该视图后请重新授权以绑定稳定 ID。\n`,
      );
    }
    addView(v);
  }

  const scopes: string[] = [];
  if (scopeRaw && scopeRaw.trim()) {
    /*
     * ★ 解析顺序（§1.4 硬要求）：**先按视图名比对**，命中才归 viewGrants；
     *   未命中的段才交给 `resolveScopesArg`（ASCII-only）。反过来的话，
     *   中文视图名会先被 scope 正则拒掉（`INVALID_SCOPE`），永远授权不了。
     */
    for (const segment of scopeRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (segment === ALL_SCOPES) return { scopes: [ALL_SCOPES], viewGrants: [] };
      if (known.has(segment)) {
        addView(segment);
        continue;
      }
      for (const name of resolveScopesArg(segment)) scopes.push(name);
    }
  }

  // 视图成员补全：只补"新增的"，并把补了什么明确打印出来（不静默扩大授权）
  const added: string[] = [];
  for (const m of autoMembers) {
    if (scopes.includes(m)) continue;
    scopes.push(m);
    added.push(m);
  }
  if (added.length > 0) {
    process.stderr.write(
      `[kisearch] 已一并授权视图成员：${added.join(', ')}（视图授权需成员授权才生效；`
      + '可用 ki mcp token update <id> --scope ... 调整）\n',
    );
  }
  return { scopes, viewGrants };
}

/**
 * 把 `viewGrants` 渲染成人可读的名字。
 *
 * D7 之后授权存**稳定 ID**，直接 `join` 会让用户看到一串 `v_xxxxxxxx`
 * 无从与视图对照；这里反查成名字，翻不出来（前向声明的名字 / 已删视图的 ID）就原样显示。
 */
function formatViewGrants(grants: string[]): string {
  if (grants.length === 0) return '';
  let idToName: Map<string, string>;
  try {
    const views = readViews(loadConfig());
    idToName = new Map(Object.entries(views).map(([name, def]) => [def.id, name]));
  } catch {
    idToName = new Map();
  }
  return grants.map((g) => idToName.get(g) ?? g).join(', ');
}

/** 从 args 解析授权（`--scope` 与 `--view` 至少给一个） */
function resolveGrantsFlag(args: string[], action: string): { scopes: string[]; viewGrants: string[] } {
  const scopeRaw = getFlagValue(args, '--scope');
  const viewRaw = getFlagValue(args, '--view');
  if ((!scopeRaw || !scopeRaw.trim()) && (!viewRaw || !viewRaw.trim())) {
    failJson(
      `${action} 必须显式指定 --scope 或 --view（--scope 可逗号分隔多个，或用 ${ALL_SCOPES} 表示全部）。` +
        `例如：ki mcp token ${action}${action === 'generate' ? '' : ' <id>'} --scope team-a --view work`,
      'MCP_TOKEN_SCOPE_REQUIRED',
    );
  }
  return splitGrants(scopeRaw, viewRaw);
}

/**
 * `ki mcp token` 子命令允许的 flag。
 * ⚠️ 缺了这道校验，`--readonly`（少一个连字符）、`--readOnly` 这类拼错会被静默忽略 ——
 * 用户以为已经设成只读，实际仍是读写（安全属性静默失效）。
 */
const TOKEN_ALLOWED_FLAGS = ['--scope', '--view', '--granting-view', '--read-only', '--read-write', '--label', '--owner', '--id'];

/**
 * 拼写近似匹配：把 `--readonly` / `--readOnly` / `--Read-Only` 这类写法归一到
 * `--read-only`，在错误文案里给出「您是否想输入 …？」。
 *
 * ★ 不把这些变体做成别名：`--read-only` 与 `--read-write` 是成对语义，
 *   多一套拼写只会让文档与 `--help` 分裂；而拼错必须**报错**——
 *   改动前 `--readonly` 会被静默忽略，命令返回 ok 但 Token 仍是读写（安全属性静默失效）。
 */
function suggestTokenFlag(name: string): string | undefined {
  const normalize = (s: string): string => s.replace(/^-+/, '').replace(/[-_]/g, '').toLowerCase();
  const target = normalize(name);
  return TOKEN_ALLOWED_FLAGS.find((f) => normalize(f) === target);
}

function rejectUnknownTokenFlags(args: string[]): void {
  for (const a of args) {
    if (!a.startsWith('--')) continue; // action / id 等位置参数
    const name = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (TOKEN_ALLOWED_FLAGS.includes(name)) continue;
    const suggestion = suggestTokenFlag(name);
    failJson(
      `未知参数 ${name}（ki mcp token 支持：${TOKEN_ALLOWED_FLAGS.join(' / ')}）。`
        + (suggestion
          ? `您是否想输入 ${suggestion}？`
          : '注意：--read-only 与 --read-write 需完整连字符，不是 --readonly。'),
      'MCP_TOKEN_UNKNOWN_OPTION',
    );
  }
}

/** 解析 `--read-only` / `--read-write` → boolean；都没传返回 undefined（保持当前模式）；同传报冲突 */
function resolveAccessModeFlag(args: string[]): boolean | undefined {
  const wantReadOnly = args.includes('--read-only');
  const wantReadWrite = args.includes('--read-write');
  if (wantReadOnly && wantReadWrite) {
    failJson(
      '--read-only 与 --read-write 不能同时使用：请二选一（都不传则保持当前访问模式）。',
      'MCP_TOKEN_FLAGS_CONFLICT',
    );
  }
  if (wantReadOnly) return true;
  if (wantReadWrite) return false;
  return undefined;
}

/** 访问模式标签（generate / list / update 输出统一口径） */
function accessModeLabel(readOnly: boolean): string {
  return readOnly ? '只读' : '读写';
}

/** ki mcp token <generate|list|update|delete> 子命令：多 Token + scope 授权 + 访问模式的生命周期管理 */
function runTokenCommand(args: string[]): void {
  const action = args[0];
  // 未知参数校验在**所有子命令**统一做（含 list/delete）：`--readonly` 这类拼错若被静默忽略，
  // 用户会以为设置已生效，而实际权限没变（安全属性静默失效）。
  rejectUnknownTokenFlags(args);

  // generate：生成授权 Token，必须显式指定 scope；--read-only 生成只读 Token
  if (action === 'generate') {
    try {
      const { scopes, viewGrants } = resolveGrantsFlag(args, 'generate');
      const readOnly = resolveAccessModeFlag(args) === true;
      const label = getFlagValue(args, '--label')?.trim() || `CLI Token ${new Date().toISOString().slice(0, 10)}`;
      if (label.length > 64) {
        failJson('Token 名称长度需为 1-64 个字符。', 'MCP_TOKEN_LABEL_INVALID');
      }
      const record = createToken(scopes, undefined, readOnly, {
        label,
        ownerId: resolveDefaultCliTokenOwner(),
        createdBy: 'cli',
        viewGrants,
      });
      console.log(
        JSON.stringify(
          {
            ok: true,
            id: record.id,
            label: record.label,
            ownerId: record.ownerId,
            createdBy: record.createdBy,
            token: record.token,
            scopes: record.scopes,
            viewGrants: record.viewGrants ?? [],
            readOnly,
            accessMode: accessModeLabel(readOnly),
            createdAt: record.createdAt,
            hint:
              'Token 已生成（0600 落盘到 ~/.ki/mcp-tokens.json）。' +
              `授权 scope：${record.scopes.length > 0 ? record.scopes.join(', ') : '（无）'}`
              + `${(record.viewGrants ?? []).length > 0 ? `；授权视图：${formatViewGrants(record.viewGrants ?? [])}` : ''}`
              + `；访问模式：${accessModeLabel(readOnly)}。` +
              (readOnly
                ? '远程 MCP 客户端连上后只会看到读工具（检索/读取），写工具不会出现在工具列表里，构造调用也会被拒绝。'
                  + '注意：只读仅对**非回环来源**生效——本机 127.0.0.1 直连免鉴权，不受该限制；'
                  + '验证请从其他机器（或本机非回环 IP）连接。'
                : '该 Token 可读写。') +
              'IDE 客户端配置 Authorization: Bearer <token>。请勿将明文粘贴到公开渠道。',
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const e = err as Error & { code?: string };
      failJson(e.message, e.code ?? 'MCP_TOKEN_GENERATE_FAILED');
    }
    return;
  }

  // list：列出所有 Token（含明文、授权 scope、访问模式，用户明确要求）
  if (action === 'list') {
    try {
      const grantingView = getFlagValue(args, '--granting-view')?.trim();
      let records = listTokensStrict(); // 损坏时报错（MCP_TOKEN_CORRUPT），避免静默空列表误导
      if (grantingView) {
        const viewNames = new Set(listViewNamesSafe());
        /*
         * ★ viewGrants 存的是稳定 ID，用户敲的是名字 —— 必须先把名字换成 ID 再比对，
         *   否则「这个视图被哪些 Token 授权」永远返回空（影响面核对直接失效）。
         *   同时保留按名字匹配，兼容 003 阶段写入的存量记录与 scopes 混写。
         */
        let grantKey = grantingView;
        try {
          grantKey = getViewId(loadConfig(), grantingView) ?? grantingView;
        } catch {
          grantKey = grantingView; // 视图文件损坏时不阻断列表
        }
        records = records.filter((r) => {
          const grants = r.viewGrants ?? [];
          return grants.includes(grantKey)
            || grants.includes(grantingView)
            || r.scopes.includes(grantingView);
        });
        // 视图已不存在时给提示，避免用户以为"没人授权"其实是名字拼错
        if (!viewNames.has(grantingView) && records.length === 0) {
          // 不中断：仍返回空列表，但带上说明
        }
      }
      const tokens = records.map((r) => {
        const readOnly = r.readOnly === true;
        // 字段被手改坏（"true" / 1）时按读写处理 —— 必须显式告警，否则只读限制静默失效
        const invalid = isReadOnlyFieldInvalid(r);
        const viewGrants = Array.isArray(r.viewGrants) ? r.viewGrants : [];
        const viewSet = new Set(listViewNamesSafe());
        // 分类可能过时：先授权后建视图 / 视图改名，名字会停留在 scopes 里
        const staleViews = r.scopes.filter((x) => viewSet.has(x));
        return {
          ...r,
          label: tokenLabel(r),
          creator: tokenCreator(r),
          viewGrants,
          ...(staleViews.length > 0
            ? {
              classificationWarning:
                `scopes 中含视图名：${staleViews.join(', ')}（分类可能过时）；`
                + `如需纠正：ki mcp token update ${r.id} --view ${staleViews[0]}`,
            }
            : {}),
          readOnly,
          accessMode: accessModeLabel(readOnly),
          ...(invalid
            ? {
              warning:
                `readOnly 字段非法（值：${JSON.stringify(r.readOnly)}），已按读写处理；` +
                `如需只读请执行 ki mcp token update ${r.id} --read-only`,
            }
            : {}),
        };
      });
      console.log(
        JSON.stringify(
          {
            ok: true,
            ...(grantingView ? { grantingView } : {}),
            count: tokens.length,
            tokens,
            hint: grantingView
              ? `以上是授权了视图「${grantingView}」的 Token。删除该视图后，这些 Token 将失去该视图的访问。`
              : 'Token 明文已列出（按需回显）。请勿将输出粘贴到公开渠道；' +
                '用 ki mcp token delete <id> 吊销，' +
                'ki mcp token update <id> [--scope <...>] [--view <...>] [--read-only|--read-write] 改权限。',
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const e = err as Error & { code?: string };
      failJson(e.message, e.code ?? 'MCP_TOKEN_LIST_FAILED');
    }
    return;
  }

  // update <id> [--scope <...>] [--read-only|--read-write]：改授权 scope / 切换访问模式
  if (action === 'update') {
    const id = args[1];
    if (!id) {
      failJson(
        'update 需要指定 Token 短 ID：ki mcp token update <id> [--scope <...>] [--read-only|--read-write]'
          + '（用 ki mcp token list 查看 id）。',
        'MCP_TOKEN_ID_REQUIRED',
      );
    }
    try {
      // scope / 视图 / 访问模式均可单独修改：只想切只读时不必复述授权范围（避免顺手改错）
      const patch: { scopes?: string[]; viewGrants?: string[]; readOnly?: boolean } = {};
      const scopeRaw = getFlagValue(args, '--scope');
      const viewRaw = getFlagValue(args, '--view');
      if (scopeRaw !== undefined || viewRaw !== undefined) {
        const grants = splitGrants(scopeRaw, viewRaw);
        // 传了哪个就替换哪个，没传的那一类保持原样（避免顺手清空另一半授权）
        if (scopeRaw !== undefined) patch.scopes = grants.scopes;
        if (viewRaw !== undefined) patch.viewGrants = grants.viewGrants;
        // 只改 --scope 且其中含视图名：分类结果里的视图部分也要落盘
        if (scopeRaw !== undefined && viewRaw === undefined && grants.viewGrants.length > 0) {
          patch.viewGrants = grants.viewGrants;
        }
      }
      const mode = resolveAccessModeFlag(args);
      if (mode !== undefined) patch.readOnly = mode;
      if (patch.scopes === undefined && patch.viewGrants === undefined && patch.readOnly === undefined) {
        failJson(
          'update 至少需要一项变更：--scope <...> / --view <...> 或 --read-only/--read-write（都不传则无任何改动）。',
          'MCP_TOKEN_UPDATE_NOTHING_TO_DO',
        );
      }
      const record = updateToken(id, patch);
      const readOnly = record.readOnly === true;
      console.log(
        JSON.stringify(
          {
            ok: true,
            id: record.id,
            scopes: record.scopes,
            viewGrants: record.viewGrants ?? [],
            readOnly,
            accessMode: accessModeLabel(readOnly),
            createdAt: record.createdAt,
            hint: `Token（id: ${record.id}）已更新：授权 scope = ${record.scopes.join(', ') || '（无）'}`
              + `${(record.viewGrants ?? []).length > 0 ? `、授权视图 = ${formatViewGrants(record.viewGrants ?? [])}` : ''}，`
              + `访问模式 = ${accessModeLabel(readOnly)}。`
              + '该变更对新请求立即生效；已连接的客户端需重连（或重启 IDE）才能刷新工具列表'
              + `（切回读写后写工具才会重新出现）。`,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const e = err as Error & { code?: string };
      failJson(e.message, e.code ?? 'MCP_TOKEN_UPDATE_FAILED');
    }
    return;
  }

  // adopt：把旧版本 ownerless Token 显式迁移给管理员（不自动在读取/启动时改归属）
  if (action === 'adopt') {
    try {
      const ownerRaw = getFlagValue(args, '--owner')?.trim();
      let ownerId = '';
      let ownerLabel = '';
      if (ownerRaw === LOCAL_ADMIN_OWNER_ID) {
        if (listUsers().some((user) => user.role === 'admin')) {
          failJson(
            '已有管理员账号，请用 --owner <admin> 指定；local-admin 仅用于没有 admin 记录的部署。',
            'TOKEN_OWNER_LOCAL_ADMIN_CONFLICT',
          );
        }
        ownerId = LOCAL_ADMIN_OWNER_ID;
        ownerLabel = '本机管理员';
      } else {
        const users = listUsers();
        if (ownerRaw) {
          const wanted = ownerRaw.toLowerCase();
          const owner = users.find((user) => user.username.toLowerCase() === wanted || user.id === ownerRaw);
          if (!owner) failJson(`账号不存在：${ownerRaw}`, 'TOKEN_OWNER_NOT_FOUND');
          if (owner.role !== 'admin') failJson('迁移目标必须是管理员账号', 'TOKEN_OWNER_NOT_ADMIN');
          if (!isUserActive(owner)) failJson('目标管理员已禁用或已过期', 'TOKEN_OWNER_INACTIVE');
          ownerId = owner.id;
          ownerLabel = owner.username;
        } else {
          ownerId = resolveDefaultCliTokenOwner();
          ownerLabel = ownerId === LOCAL_ADMIN_OWNER_ID
            ? '本机管理员'
            : (users.find((user) => user.id === ownerId)?.username ?? ownerId);
          if (ownerId !== LOCAL_ADMIN_OWNER_ID) {
            const owner = users.find((user) => user.id === ownerId);
            if (!owner) failJson('找不到默认管理员账号', 'TOKEN_OWNER_NOT_FOUND');
            if (!isUserActive(owner)) failJson('默认管理员已禁用或已过期', 'TOKEN_OWNER_INACTIVE');
          }
        }
      }
      const tokenId = getFlagValue(args, '--id')?.trim() || undefined;
      const adopted = adoptOwnerlessTokens(ownerId, tokenId);
      console.log(
        JSON.stringify(
          {
            ok: true,
            ownerId,
            owner: ownerLabel,
            count: adopted.length,
            tokens: adopted.map((record) => ({ id: record.id, label: tokenLabel(record) })),
            hint: adopted.length > 0
              ? `已迁移 ${adopted.length} 个无归属 Token 给 ${ownerLabel}；旧 Token 在迁移前仍可鉴权。`
              : '没有需要迁移的 Token（只处理 ownerless 记录；已归属 Token 不会被改动）。',
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const e = err as Error & { code?: string };
      failJson(e.message, e.code ?? 'MCP_TOKEN_ADOPT_FAILED');
    }
    return;
  }

  // delete <id>：删除 Token，立即失效
  if (action === 'delete') {
    const id = args[1];
    if (!id) {
      failJson(
        'delete 需要指定 Token 短 ID：ki mcp token delete <id>（用 ki mcp token list 查看 id）。',
        'MCP_TOKEN_ID_REQUIRED',
      );
    }
    try {
      deleteToken(id);
      console.log(
        JSON.stringify(
          {
            ok: true,
            deleted: id,
            hint: `Token（id: ${id}）已删除并立即失效；已用该 Token 建立的服务端会话仍保留，但新请求会 401。`,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const e = err as Error & { code?: string };
      failJson(e.message, e.code ?? 'MCP_TOKEN_DELETE_FAILED');
    }
    return;
  }

  failJson(
    `未知的 token 子命令（${action ?? '缺失'}）。可用：` +
      `ki mcp token generate --scope <...> | ki mcp token list | ki mcp token update <id> --scope <...> | ki mcp token delete <id>`,
    'MCP_TOKEN_UNKNOWN_ACTION',
  );
}

/** pid 存活校验（与 listLiveStdioLocks 同手法：信号 0 探测，EPERM 也算存活） */
function isPidAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 读取 HTTP 单例 lock 文件（host/port/web/uploadApi 供 restart 沿用上次运行值），缺失/损坏返回 null */
function readHttpLock(): {
  pid?: number;
  host?: string;
  port?: number;
  startedAt?: string;
  web?: boolean;
  uploadApi?: boolean;
} | null {
  try {
    const raw = JSON.parse(fs.readFileSync(getHttpLockPath(), 'utf-8')) as {
      pid?: number;
      host?: string;
      port?: number;
      startedAt?: string;
      web?: boolean;
      /** 旧版 lock 无该字段：undefined 交由 resolveUploadApi 回落配置/默认 */
      uploadApi?: unknown;
    };
    return {
      ...raw,
      uploadApi: typeof raw.uploadApi === 'boolean' ? raw.uploadApi : undefined,
    };
  } catch {
    return null;
  }
}

/** 判断 args 中是否含某 --flag（支持 --flag=value 与 --flag value 两种形式） */
function hasFlagValue(args: string[], name: string): boolean {
  return args.some((a) => a === name || a.startsWith(name + '='));
}

/**
 * 以守护进程方式重新拉起 HTTP 单例（detached + stdio 忽略，父进程负责回传预检报告）。
 * 与 bin/ki.mjs 的 daemon 启动路径一致：当前 Node 进程直接执行本地 jiti CLI，
 * 避免 Windows 下无法 spawn npx.cmd。
 * 返回子进程句柄，供 restart 就绪等待使用（探测子进程是否在启动阶段退出）。
 */
function spawnMcpDaemon(args: string[]): ChildProcess {
  const mcpServerPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [jitiCliPath, mcpServerPath, ...args], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    // Windows：与 bin/ki.mjs 一致，detached 子进程不显示控制台窗口
    windowsHide: true,
  });
  child.unref();
  return child;
}

/**
 * restart 就绪等待参数：jiti 冷启动（编译 TS）+ 启动预检（真实 embedding 探测 + 逐 Collection
 * 维度诊断）实测可达 1~2 分钟，故窗口默认 120s，并每 5s 输出心跳——旧实现静默轮询 30s，
 * 用户看到的是"命令挂住不动"。可用 KI_RESTART_READY_TIMEOUT_MS 覆盖。
 */
const RESTART_READY_TIMEOUT_MS = (() => {
  const raw = Number(process.env.KI_RESTART_READY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
})();
const RESTART_POLL_INTERVAL_MS = 300;
/** 就绪等待期间的心跳间隔：避免前台命令静默数分钟被误认为卡死 */
const RESTART_READY_HEARTBEAT_MS = 5_000;

/**
 * 等待重启后的新实例就绪（healthz ok）。
 * - 子进程在启动阶段退出 / spawn 失败 → fail-loud（复用 bin/ki.mjs 直启探测的语义，补齐 restart 链路缺口）
 * - 就绪 → 返回 true（此时新实例 lock 已写，后续 status 目标解析正确）
 * - 超时 → 返回 false（不判死，调用方以"仍在启动中"提示收尾，status 兜底）
 */
async function waitForRestartReady(child: ChildProcess, host: string, port: number): Promise<boolean> {
  // 用对象包装承载闭包赋值（TS 不追踪回调内的直接变量赋值收窄）
  const spawnError: { msg: string | null } = { msg: null };
  child.on('error', (err) => { spawnError.msg = err.message; });

  const start = Date.now();
  let lastHeartbeat = start;
  while (Date.now() - start < RESTART_READY_TIMEOUT_MS) {
    if (spawnError.msg) {
      failJson(
        `重启失败 —— daemon 进程启动异常（${spawnError.msg}）。` +
        `请前台运行同样命令（去掉 -d/--daemon）查看具体错误：\n  ki mcp --http --host ${host} --port ${port}`,
        'MCP_RESTART_FAILED',
      );
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      failJson(
        `重启失败 —— 新实例在启动阶段退出（exit ${child.exitCode ?? child.signalCode}），旧实例已停止。` +
        `请前台运行同样命令（去掉 -d/--daemon）查看具体错误：\n  ki mcp --http --host ${host} --port ${port}`,
        'MCP_RESTART_FAILED',
      );
    }
    const info = await fetchHealthz(probeHost(host), port, 1500);
    if (info?.ok === true && info.name === SERVICE_NAME) {
      process.stderr.write(`新实例已就绪（pid ${info.pid}，用时 ${Math.round((Date.now() - start) / 1000)}s）。\n`);
      return true;
    }
    if (Date.now() - lastHeartbeat >= RESTART_READY_HEARTBEAT_MS) {
      lastHeartbeat = Date.now();
      process.stderr.write(
        `  等待新实例就绪… ${Math.round((Date.now() - start) / 1000)}s`
        + '（冷启动需编译 TS + 启动预检，属正常慢启动，非卡死）\n',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, RESTART_POLL_INTERVAL_MS));
  }
  return false;
}

/**
 * 预检进度输出（单行覆盖写 stderr）：健康检查里的长耗时阶段（embedding 批量探测、
 * 逐 Collection 维度诊断）必须可见，否则 `ki doctor` / `ki mcp restart` 会静默数分钟。
 * 非 TTY（重定向/日志采集）不刷行，避免把日志塞满控制字符。
 */
function reportHealthProgress(done: number, total: number, label: string): void {
  if (total <= 0 || !process.stderr.isTTY) return;
  process.stderr.write(`\r  [${done}/${total}] ${label}`.padEnd(78).slice(0, 78));
}

/** 结束进度行（清掉残影，让后续报告从行首开始打印） */
function finishHealthProgress(): void {
  if (process.stderr.isTTY) process.stderr.write(`\r${' '.repeat(78)}\r`);
}

/**
 * ki mcp restart：停止现有 HTTP 单例后，以守护进程方式后台重启（仅 HTTP 模式）。
 * host/port 解析优先级：CLI > lock 文件（上次运行值）> 配置文件 > 默认。
 * 无运行实例时等价于直接启动（幂等）；重启后默认后台常驻（daemon）。
 */
async function runRestartCommand(args: string[]): Promise<void> {
  const config = loadConfig();
  const httpCfg = config.mcp?.http ?? {};
  const lock = readHttpLock();

  // 守卫①（必须在任何破坏性动作之前）：未知参数就地拦截。
  //
  // 为什么不能只靠 parseMcpArgs 的校验：它在本文件里唯一被调用处是下面的「非回环 host
  // token 预检」，且入参是硬编码的 `['--http','--host',…,'--port',…]` —— 用户敲的
  // `--webx` / `--prot` 根本不在那份入参里。默认 host 是回环 127.0.0.1，该分支整段跳过，
  // 拼错的 flag 会一路透传给子进程；子进程启动时才被 detectUnknownFlags 拦下并 exit 1，
  // 而此时**旧实例已经被停掉了**（stop 在 spawn 之前），用户得到的是「服务没了、也没起来」。
  // 这与 MCP_RESTART_PREFLIGHT_FAILED 的既有保护语义直接矛盾（那段注释写明：避免先停掉可用服务）。
  //
  // 用 MCP_HELP 而非 RESTART_HELP 作为错误上下文：与 `ki mcp --http <坏flag>` 的既有
  // 体例一致（未知参数时 stderr 打父级帮助），stderr 内容不参与 JSON 契约。
  detectUnknownFlags(args, MCP_KNOWN_FLAGS, [...MCP_VALUE_FLAGS], MCP_HELP);

  // host：CLI > lock > 配置 > 默认
  const cliHost = getFlagValue(args, '--host');
  const host = cliHost ?? lock?.host ?? httpCfg.host ?? DEFAULT_MCP_HTTP_HOST;

  // port：CLI > lock > 配置 > 默认
  const cliPortRaw = getFlagValue(args, '--port');
  let port: number;
  if (cliPortRaw !== undefined) {
    port = parseIntArg(cliPortRaw, DEFAULT_MCP_HTTP_PORT, '--port', { min: 1, max: 65535 });
  } else if (
    typeof lock?.port === 'number' &&
    Number.isInteger(lock.port) &&
    lock.port >= 1 &&
    lock.port <= 65535
  ) {
    port = lock.port;
  } else {
    port = resolveHttpPort(args, httpCfg);
  }

  // 仅拦截升级前遗留的直连 stdio 实例；新版本 stdio 是 daemon 桥接，不会持有 zvec 锁。
  // 若在此静默 kill 旧实例会让用户某 IDE 的连接无提示中断，因此 fail-loud。
  const stdioLocks = listLiveStdioLocks();
  if (stdioLocks.length > 0) {
    const first = stdioLocks[0];
    const extra = stdioLocks.length > 1 ? `（另有 ${stdioLocks.length - 1} 个 stdio 实例）` : '';
    process.stderr.write(
      `检测到升级前遗留的直连 ki mcp stdio 实例（pid ${first.pid}，启动于 ${first.startedAt}${extra}），` +
        `restart 不会静默关闭它，以免中断正在使用该实例的 IDE 连接。\n` +
        `请先关闭该旧实例（或重启对应 IDE）后，再执行 ki mcp restart。\n`,
    );
    process.exit(1);
  }

  // 守卫②（对齐 startMcpServer 的非回环 token 校验）：重启后新进程才会 fail-loud 校验 token，
  // 若此处不提前拦截，restart 会先打印 ok:true 造成「重启成功」假象，随后新进程因缺 token 退出。
  // 复用 parseMcpArgs 的完整 token 校验链（--token > KI_MCP_TOKEN > 托管文件），仅用于验证不采信其返回值。
  if (!isLoopbackHost(host)) {
    parseMcpArgs(['--http', '--host', host, '--port', String(port)]);
  }

  // 重启前在父进程完成预检：embedding 外部服务失败重试 1 次后只告警，
  // 同时让配置/目录等硬错误在停止旧实例前就 fail-loud，避免先停掉可用服务。
  // ⚠️ 这里**不做**逐 Collection 维度诊断（checkCollectionDimensions:false）：它是 O(scope)
  // 操作（每个 scope 开一次 Collection），1000 个 scope 会让"重启"变成分钟级阻塞，
  // 且旧实例仍在运行时每个持锁 scope 还要等探测超时。维度冲突在写入/检索时会按需拦截并给出
  // ki restore <scope> --rebuild-vector 指引；需要全量体检请单独跑 ki doctor。
  process.stderr.write('重启预检中（配置 / embedding；不含逐 scope 维度诊断）…\n');
  const preflight = await runHealthCheck(config, {
    embeddingFailure: 'warn',
    collectionDimensionFailure: 'warn',
    checkCollectionDimensions: false,
    onProgress: reportHealthProgress,
  });
  finishHealthProgress();
  process.stderr.write(renderHealthReport(preflight) + '\n');
  if (preflight.fail > 0) {
    failJson(
      '重启预检失败：存在 ❌ 硬失败项，旧实例未停止。请运行 `ki doctor` 排查配置或目录问题。',
      'MCP_RESTART_PREFLIGHT_FAILED',
    );
  }

  // 前置判定（在任何破坏性动作之前）：healthz 报出健康实例，但 stop 语义下我们无法
  // 确定能停掉它时，直接拒绝。判据用「本机不可见」而不是「unreachable 列表」——
  // 后者要等 stop 跑完才有，而这时本地实例可能已经被杀掉了（原来就踩了这个顺序坑：
  // 用户落得「本地服务没了、远端还在跑」，报错却说「未启动新实例」，掩盖了已发生的停止）。
  const liveBeforeStop = await fetchHealthz(probeHost(host), port);
  const prePid =
    liveBeforeStop?.ok === true && liveBeforeStop.name === SERVICE_NAME ? liveBeforeStop.pid : null;
  if (prePid !== null && !isPidAlive(prePid)) {
    failJson(
      `检测到健康实例（pid ${prePid}）不在当前 PID 命名空间内，本地信号无法停止它，` +
        `故未停止任何实例、也未启动新实例。` +
        `这是容器 / 沙箱 / 远端主机接入同一 daemon 的正常现象：请在启动它的宿主侧执行 ki mcp restart。`,
      'MCP_RESTART_TARGET_UNREACHABLE',
    );
  }

  // 关闭现有实例（复用 stop 的身份校验 + SIGTERM 优雅退出 + SIGKILL 兜底 + lock 清理）
  const report = await stopMcpInstances({ host: probeHost(host), port });

  // 后置校验：pre 判定之后仍有漏网情况——pid 被复用（stop 报 skipped）、SIGKILL 后 1s
  // 未确认退出（D 状态），以及 pre 探活与 stop 之间的竞态。判据用「停完后端口还能探到
  // 健康实例」这个客观事实，不用 stopped 的结果列表：漏掉任何一种，新 spawn 的进程都会
  // 在启动守卫里探活命中旧实例、复用退出，而本函数随后打印 restarted:true，形成
  // 「重启成功但什么都没换」的假成功（与本文件 token 缺失那段同一类陷阱）。
  // 只认「停之前那个 pid 仍在」：pid 变了说明旧实例确实走了、是别的进程顶上来的
  // （command 型接入的 IDE 会立刻拉起新的），不能据此判定本次重启失败。
  const liveAfterStop = await fetchHealthz(probeHost(host), port);
  const stillTheSameInstance =
    liveAfterStop?.ok === true &&
    liveAfterStop.name === SERVICE_NAME &&
    prePid !== null &&
    liveAfterStop.pid === prePid;
  if (stillTheSameInstance) {
    const unreachable = report.stopped.filter((s) => s.result === 'unreachable');
    const skipped = report.stopped.filter((s) => s.result === 'skipped');
    const detail =
      unreachable.length > 0
        ? `该实例不在当前 PID 命名空间内，本地信号无法停止它；` +
          `请在启动它的宿主侧执行 ki mcp restart。`
        : skipped.length > 0
          ? `目标 pid（${skipped.map((s) => s.pid).join(', ')}）疑似被其他进程复用，未发送信号。`
          : `旧实例未在超时内退出（可能处于不可中断的 IO 等待）。`;
    failJson(
      `旧实例（pid ${liveAfterStop!.pid}）在 ${probeHost(host)}:${port} 仍可访问，未启动新实例。${detail}`,
      'MCP_RESTART_STOP_FAILED',
    );
  }

  // 后台重启：强制 --http --daemon；host/port/web 未显式传入时补齐（web 沿用上次运行值），
  // 再透传其余参数（--allowed-hosts/--token 等）。
  const filteredArgs = args.filter((a) => a !== '--daemon' && a !== '-d');
  const spawnArgs = ['--http', '--daemon'];
  if (!hasFlagValue(filteredArgs, '--host')) spawnArgs.push('--host', host);
  if (!hasFlagValue(filteredArgs, '--port')) spawnArgs.push('--port', String(port));
  // --web 延续：上次以 --web 启动（lock.web===true）且本次未显式指定 web 状态时，自动补回。
  // --no-web 显式关闭优先（可覆盖 lock 延续，让用户能去掉 web）；--web 显式开启则原样透传。
  const webExplicit = hasFlagValue(filteredArgs, '--web') || hasFlagValue(filteredArgs, '--no-web');
  if (!webExplicit && lock?.web === true) spawnArgs.push('--web');
  // 上传 API 开关延续：与 --web 同一体例，但语义更硬 —— 不显式补回就会落到默认开启，
  // 即「关掉后重启又开了」的安全回退（验收锚点 A9）。取值优先级 CLI > 配置 > lock > 默认，
  // 与实际启动（parseMcpArgs）共用 resolveUploadApi，避免两处口径分叉。
  const uploadExplicit = filteredArgs.includes('--upload-api') || filteredArgs.includes('--no-upload-api');
  const uploadResolution = resolveUploadApi({
    cliArgs: filteredArgs,
    configValue: httpCfg.uploadApi,
    lockValue: lock?.uploadApi,
  });
  if (!uploadExplicit) spawnArgs.push(uploadResolution.uploadApi ? '--upload-api' : '--no-upload-api');
  spawnArgs.push(...filteredArgs);
  const child = spawnMcpDaemon(spawnArgs);

  // 就绪等待（bug 修复）：此前 spawn 后立即 ok:true，新实例尚在 jiti 冷启动/预检阶段，
  // lock 未写、healthz 未服务——紧随的 status 读不到 lock 回退默认端口（探错地址）报
  // running:false。现等待 healthz 就绪再返回；子进程早期退出则 fail-loud 暴露真实失败。
  const ready = await waitForRestartReady(child, probeHost(host), port);

  const nothing = report.stopped.length === 0 && report.cleanedLocks.length === 0;
  console.log(
    JSON.stringify(
      {
        ok: true,
        restarted: true,
        ready,
        target: { host: probeHost(host), port },
        uploadApi: uploadResolution.uploadApi,
        uploadApiSource: uploadResolution.source,
        stopped: report.stopped,
        cleanedLocks: report.cleanedLocks,
        ...(report.preservedLocks.length > 0 ? { preservedLocks: report.preservedLocks } : {}),
        hint: !ready
          ? `已后台重启，但 ${RESTART_READY_TIMEOUT_MS / 1000}s 内未就绪（可能仍在启动），请稍后执行 ki mcp status 确认。`
          : nothing
          ? '未发现运行中的实例，已直接后台启动并就绪（幂等）。'
          : '已后台重启 kisearch HTTP 服务（daemon 模式），新实例已就绪。',
      },
      null,
      2,
    ),
  );
}

export async function startMcpServer(): Promise<void> {
  let argv = process.argv.slice(2);

  // -d 是 --daemon 的短别名，统一归一为 --daemon，后续逻辑只看 --daemon。
  // 必须在 positional 检测之前：否则 -d 会被下方「未知短 flag」分支拦截报错。
  argv = argv.map((a) => (a === '-d' ? '--daemon' : a));

  // token 子命令判定只做一次：帮助门禁与下方分发必须用同一条件，
  // 两处各写一遍 `argv[0] === 'token'` 一旦漂移，就会出现「-h 打印 token 帮助、
  // 但 token 命令实际落到了别的分支」的错配。
  const isTokenCommand = argv[0] === 'token';

  // ─── 子命令 -h/--help：打印该子命令的专属帮助后退出 ───
  // 必须排在下方全局 help 门禁**之前**：否则 `ki mcp token -h` 会被当作 `ki mcp -h`
  // 打印父级帮助，子命令与参数说明永远看不到（子命令帮助被父级吞掉）。
  // 用 firstPositional 而不是 argv[0]：`ki mcp --host x restart -h` 也应命中子命令帮助。
  if (argv.includes('-h') || argv.includes('--help')) {
    const sub = firstPositional(argv);
    const subHelp = sub !== undefined ? SUBCOMMAND_HELP[sub] : undefined;
    if (subHelp !== undefined) {
      console.log(subHelp);
      return;
    }
  }

  // ─── ki mcp -h/--help：打印帮助后直接退出，绝不落入默认 stdio 启动 ───
  //（-h 不带 -- 前缀，detectUnknownFlags 拦不住；必须在所有分发之前处理）
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(MCP_HELP);
    return;
  }

  // ─── 裸参数（positional）校验：仅允许 status / stop / token / restart 四个子命令 ───
  // 其他裸参数在 detectUnknownFlags 拦截不到（它只扫 -- 前缀），若不校验会被静默忽略
  // 并直接启动 stdio 服务（NEG-01）。
  // 注意：必须跳过「带值 flag」的分离值（--host 127.0.0.1 中的 127.0.0.1），
  // 否则会把合法 flag 值误判为裸参数（P1 回归）。但只有 valueFlags 里的 flag 才有分离值：
  // 布尔 flag（--http / --web / --no-web / --daemon …）后面紧跟的裸 token 必须被识别为子命令，
  // 否则 `ki mcp --http status` 会被漏判成"无子命令"而直接启动服务。
  // 单横线短 flag（-status 等）同样拦截：-h 已在上方 return，此处出现的任何 -xxx 均为未知。
  const knownPositionals = ['status', 'stop', 'token', 'restart'];
  let positional: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      // 分离值形式：--flag <value> 时 value 不是 flag，跳过
      if (!a.includes('=') && MCP_VALUE_FLAGS.has(a) && i + 1 < argv.length && !argv[i + 1].startsWith('-')) i++;
      continue;
    }
    if (a.startsWith('-')) {
      // 未知短 flag（如 -status）：-h 已提前处理，此处应为非法输入
      const tip = a === '-status' ? '，您是否想输入 ki mcp status（子命令写法，不带横线）？' : '';
      process.stderr.write(MCP_HELP + '\n');
      failJson(`未知参数 ${a}${tip}`, 'UNKNOWN_OPTION');
    }
    positional = a; // 首个非 flag token 即裸参数
    break;
  }
  if (positional !== undefined && !knownPositionals.includes(positional)) {
    process.stderr.write(MCP_HELP + '\n');
    failJson(`未知参数 ${positional}`, 'UNKNOWN_OPTION');
  }

  // ─── ki mcp token <generate|reset>：托管 Token 管理，不启动服务、跳过预检 ───
  if (isTokenCommand) {
    runTokenCommand(argv.slice(1));
    return;
  }

  // ─── ki mcp status：只读诊断，读 lock + 探活，跳过预检与启动（NEG-01/02） ───
  // 旧写法 `--status` 保留为弃用别名（脚本/IDE 配置里可能仍在用），打一行提示引导迁移。
  // 判定用 positional 而非 argv[0]：`ki mcp --host x status` 也应命中（否则会被静默忽略并启动 stdio 服务）。
  if (positional === 'status' || argv.includes('--status')) {
    if (positional !== 'status') {
      process.stderr.write('提示：--status 已改为子命令写法，请改用 ki mcp status（旧写法本次仍可用）。\n');
    }
    const config = loadConfig();
    const httpCfg = config.mcp?.http ?? {};
    // 探测目标解析（与 restart 语义对齐）：CLI 显式 > lock（pid 存活的运行值）> 配置 > 默认。
    // 此前 status 只走 CLI > 配置 > 默认——daemon 启动在非默认地址时，裸 status 探错地址
    // 报 running:false，而输出里明明展示了 lock（target 与 lock 同屏不一致却不交叉验证）。
    // 陈旧 lock 防护：pid 已死的 lock 不参与回退（否则服务跑在 config 地址时反而探错）。
    const lock = readHttpLock();
    const liveLock = lock && isPidAlive(lock.pid) ? lock : null;
    const host = getFlagValue(argv, '--host') ?? liveLock?.host ?? httpCfg.host ?? DEFAULT_MCP_HTTP_HOST;
    const port = getFlagValue(argv, '--port') !== undefined
      ? resolveHttpPort(argv, httpCfg)
      : (liveLock?.port ?? resolveHttpPort(argv, httpCfg));
    await printHttpStatus(host, port);
    return;
  }

  // ─── ki mcp stop：一键关闭本机所有 ki mcp 实例（stdio + HTTP）并清理 lock，跳过预检 ───
  // 按 lock/healthz 定位真正的服务进程直接发信号，规避「杀顶层壳留下持锁孤儿」的多层进程链坑。
  if (argv[0] === 'stop') {
    const config = loadConfig();
    const httpCfg = config.mcp?.http ?? {};
    const host = getFlagValue(argv, '--host') ?? httpCfg.host ?? DEFAULT_MCP_HTTP_HOST;
    const port = resolveHttpPort(argv, httpCfg);
    // 停之前的实例身份：停完后用它判断「旧的是否真走了」，而不是「端口上有没有实例」。
    const preStop = await fetchHealthz(host, port);
    const preStopPid =
      preStop?.ok === true && preStop.name === SERVICE_NAME ? preStop.pid : null;
    const report = await stopMcpInstances({ host, port });
    const unreachable = report.stopped.filter((s) => s.result === 'unreachable');
    const skipped = report.stopped.filter((s) => s.result === 'skipped');
    // 端口上还能探到健康实例 = 真身没停掉。与 restart 的后置校验同一判据，避免两个
    // 命令对同一状态给出相反的结论（stop 说明「已关闭」、restart 说明「仍可访问」）。
    // 只认「停之前那个 pid 仍在」：若换成了新 pid，说明旧实例确实停了、是 IDE 又拉起了
    // 一个（command 型接入的已知行为），不能算本次停止失败。
    const liveAfterStop = await fetchHealthz(host, port);
    const stillRunningRaw =
      liveAfterStop?.ok === true && liveAfterStop.name === SERVICE_NAME ? liveAfterStop.pid : null;
    const stillRunning = stillRunningRaw !== null && stillRunningRaw === preStopPid ? stillRunningRaw : null;
    const nothing =
      report.stopped.length === 0 && report.cleanedLocks.length === 0 && report.preservedLocks.length === 0;
    // 存在未能停止的目标时 ok 必须为 false：JSON 里的 ok 和退出码是同一事实的两种表达，
    // 不一致会让脚本/CI 采信 ok 而忽略退出码，又退回「看起来成功、实际没停」的老问题。
    const stopFailed = stillRunning !== null || unreachable.length > 0 || skipped.length > 0;
    console.log(
      JSON.stringify(
        {
          ok: !stopFailed,
          stopped: report.stopped,
          cleanedLocks: report.cleanedLocks,
          ...(report.preservedLocks.length > 0 ? { preservedLocks: report.preservedLocks } : {}),
          hint:
            unreachable.length > 0
              ? `检测到 ${unreachable.length} 个健康实例（pid ${unreachable.map((s) => s.pid).join(', ')}）不在当前 PID ` +
                `命名空间内，本地信号无法送达，实例仍在运行；` +
                `请在启动它的宿主侧执行 kill 或 ki mcp stop。${
                  report.preservedLocks.length > 0
                    ? `对应 lock 已保留（不是陈旧锁），避免 ki mcp status 失去 host/port 回退依据。`
                    : ''
                }`
              : stillRunning !== null
                ? `实例（pid ${stillRunning}）在 ${host}:${port} 仍可访问，未被停止。${
                    skipped.length > 0
                      ? `目标 pid（${skipped.map((s) => s.pid).join(', ')}）疑似被其他进程复用，未发送信号；` +
                        `请核对 lock 内容后手动处理。`
                      : `旧实例未在超时内退出（可能处于不可中断的 IO 等待）。`
                  }`
                : nothing
                  ? '未发现运行中的 ki mcp 实例，也没有残留 lock。' +
                    '注意：升级前启动的旧 stdio 进程不写 lock，本命令无法定位；' +
                    '如怀疑仍有残留，可用 ps -ef | grep mcp-server 人工确认后 kill。'
                  : report.preservedLocks.length > 0 && report.stopped.length === 0
                    ? `未停止任何实例（探测目标 ${host}:${port} 上没有可停止的进程）；` +
                      `已保留 ${report.preservedLocks.length} 个仍健康的实例 lock（不在本次探测目标上）。` +
                      `如需停止它们，请对其记录的 host/port 执行 ki mcp stop --host <h> --port <p>。`
                    : '已关闭的实例若由 IDE 以 command 型配置拉起，IDE 可能自动重启它；' +
                      '如需长期使用 HTTP 单例，请将 IDE 配置迁移为 URL 型接入后再 ki mcp --http。',
        },
        null,
        2,
      ),
    );
    // 退出码承载「有没有真的停掉」：代码库里多处错误提示写着
    // `ki mcp stop && ki mcp --http --daemon`，若 stop 在停不掉时仍 exit 0，
    // 这条链会继续启动第二个 daemon（端口/锁冲突），而用户只看到前半段「成功」。
    // 只有存在未能停止的目标时才非零；纯清理陈旧锁、无实例可停仍算成功。
    if (stopFailed) process.exitCode = 1;
    return;
  }

  // ─── ki mcp restart：仅 HTTP 模式，stop + 后台常驻重启 ───
  if (argv[0] === 'restart') {
    await runRestartCommand(argv.slice(1));
    return;
  }

  const opts = parseMcpArgs(argv);

  // stdio 作为薄桥接，不在客户端进程打开 zvec；首次使用时自动拉起本机 daemon。
  if (!opts.http) {
    await startStdioDaemonBridge();
    return;
  }

  // ─── 启动守卫（预检之前）：幂等复用 / 多实例冲突检测 ───
  // 探活与 lock 检查必须前置，保证「已有实例可复用/该被拒绝」的判定不被预检
  // （如缺 embedding Key 的异构 shell）拦截——重复运行在任何环境下都安全。
  // 命中健康实例 → 复用退出，全程不做预检
  const live = await fetchHealthz(opts.host, opts.port);
  if (live?.ok === true && live?.name === SERVICE_NAME) {
    process.stderr.write(
      `已有健康的 kisearch 实例在 ${opts.host}:${opts.port}（pid ${live.pid}），复用该实例，本次不再启动。\n`,
    );
    // 复用时本进程直接退出，开关类参数不会生效；运行中实例仍按它启动时的值工作。
    // 不提示的话 `--no-upload-api` 会被当成已关闭，而通道其实还开着。
    // 只采信「pid 存活」的 lock：健康实例正在应答，但 lock 可能是别的进程残留的。
    const liveLock = (() => {
      const l = readHttpLock();
      return l && isPidAlive(l.pid) ? l : null;
    })();
    const reuseHint = describeUploadApiReuseMismatch(liveLock?.uploadApi, opts.uploadApi);
    if (reuseHint) process.stderr.write(reuseHint);
    process.exit(0);
  }
  // 旧版 stdio 实例仍可能直接持有旧布局的 zvec 锁；拒绝其与新 owner 并存，
  // 避免旧客户端绕过 daemon 造成跨进程锁竞争。
  const stdioLocks = listLiveStdioLocks();
  if (stdioLocks.length > 0) {
    const pids = stdioLocks.map((l) => l.pid).join(' ');
    process.stderr.write(
      `检测到存活的旧版 ki mcp stdio 实例（pid ${pids}），` +
        `它可能绕过 daemon 直接占用向量库，拒绝启动。\n` +
        `请先关闭该 stdio 进程（kill ${pids}）后再启动 HTTP daemon。\n`,
    );
    process.exit(1);
  }

  // ─── 启动预检（REQ-16）：复用 ki doctor 检查逻辑 ───
  // stdio 协议占用 stdout，报告一律写 stderr。
  // 拒绝启动的只有「进程无法安全提供服务」的本地硬失败（配置非法 / 目录不可用 / flock 冲突）；
  // 「向量能力不可用」（网络故障、缺 key、**密钥无效 401/403**、维度不符）一律 ⚠️ 继续启动 ——
  // 全文检索、浏览、FTS-only 导入与前端三页面的动作层降级都不依赖 embedding，
  // 用拒绝启动来"提醒配置错了"会把向量暂缺放大成整个产品不可用（含所有需 daemon 的 CLI）。
  // ⚠️ 不做逐 Collection 维度诊断（O(scope)：1000 个 scope 会让启动阻塞数分钟，且开机对每个
  // Collection 做 probe/open 正是历史上批量撞锁/泄漏 flock 的放大器）。维度冲突改为按需拦截：
  // 写入/检索命中时返回 VECTOR_DIMENSION_MISMATCH + 重建指引，前端两个页面也按该状态提示。
  try {
    const config = loadConfig();
    const report = await runHealthCheck(config, {
      embeddingFailure: 'warn',
      collectionDimensionFailure: 'warn',
      checkCollectionDimensions: false,
      // 启动预检是最长的启动阶段（真实 embedding 探测），输出进度便于运维判断"慢"而非"卡"
      onProgress: reportHealthProgress,
    });
    finishHealthProgress();
    process.stderr.write(renderHealthReport(report) + '\n');
    if (report.fail > 0) {
      process.stderr.write(
        '\n启动预检失败：存在 ❌ 检查项，拒绝启动。请运行 `ki doctor` 排查或 `ki config init` 重新配置。\n'
      );
      process.exit(1);
    }
    if (report.warn > 0) {
      process.stderr.write('\n启动预检存在 ⚠️ 警告，继续启动。\n');
    }
  } catch (err) {
    process.stderr.write(`启动预检异常（配置加载失败）：${(err as Error).message}\n`);
    process.exit(1);
  }

  // NEG-13：长驻进程版本自检 banner + 升级监听（升级后提示重启）
  const stopVersionGuard = startVersionGuard(SERVICE_NAME);

  // HTTP 进程即为唯一 zvec owner，同时开放本地 RPC 给 CLI/stdio 使用。
  process.env.KI_DAEMON_OWNER = '1';
  // 捕获启动时的身份指纹（vectorDir + dataDir）。loadConfig 已支持 mtime 热失效：
  // scope 授权类变更可热生效（否则撤权后仍 fail-open），但 vectorDir/dataDir 变更
  // 会让内存 engine 与新解析路径不一致，必须由 assertDaemonIdentityCurrent fail-loud。
  // 注意：客户端与 daemon 读同一份配置文件，热失效后两边指纹仍相同，ping 拦不住
  // 这类漂移（它比的是“客户端 vs 磁盘”，而漂移是“daemon 内存 vs 磁盘”）。
  captureDaemonIdentity(loadConfig());
  // 配置热失效的已知边界：statSync 只能看 mtimeMs + size，若配置文件被改写为
  // **字节数相同**的内容且落在同一毫秒内（如脚本 sed -i 原地替换同长度值），
  // 缓存不会失效 —— 实测可复现且非确定性（同长度改名零间隔：一次检出、一次漏检）。
  // 因该窗口涉及授权（撤权后仍可能放行），提供 SIGHUP 作为确定性出路（Unix 惯例）。
  // 仅对真正的后台 daemon 注册：前台 `ki mcp --http` 仍在终端进程组内，注册监听器
  // 会抑制 Node 默认终止行为 → 关终端后服务不退出、成为继续占用 HTTP 端口/RPC
  // socket/zvec 锁的孤儿；前台模式保留 SIGHUP 的默认终止语义。
  if (process.env.KI_DAEMON_DETACHED === '1') {
    process.on('SIGHUP', () => {
      // 队列非空时拒绝刷新：长操作（import/restore 可达数分钟）中途切配置，会让
      // 同一请求的前后半段按不同路径解析（全仓 82 处独立 loadConfig、无请求级快照），
      // 造成数据混合落位。“确定性出路”不能本身就是一致性风险源。
      const snapshot = getSharedOperationCoordinator().snapshot();
      const pending = Object.values(snapshot.queues).reduce((sum, n) => sum + n, 0);
      if (snapshot.activeWorkers > 0 || pending > 0) {
        process.stderr.write(
          `[kisearch-daemon] SIGHUP 已忽略：当前有 ${snapshot.activeWorkers} 个操作在执行、${pending} 个在排队。`
          + '长操作中途切换配置会导致同一请求前后半段按不同路径解析（数据混合落位）；'
          + '请等操作完成后重发 SIGHUP，或用 ki mcp restart 重启。\n',
        );
        return;
      }
      // 必须「先失效新鲜度、再重读」而不是「先 resetConfigCache 再 loadConfig」：
      // 后者会先销毁 last-known-good、再去读可能已损坏的配置；而信号回调内抛异常
      // 无 uncaughtException 兜底 → daemon 当场崩溃并绕过优雅关闭（HTTP lock 与 RPC
      // socket 残留、在跑的写盘中途被斩断）—— 运维最需要它的时刻（怀疑配置有问题
      // → kill -HUP）反而变成自杀开关。
      try {
        invalidateConfigFreshness();
        const next = loadConfig();
        const issue = getConfigLoadIssue();
        process.stderr.write(
          '[kisearch-daemon] 收到 SIGHUP：配置缓存已强制刷新（scope 授权/token 类变更即时生效）。\n'
          + (isDaemonIdentityDrifted(next)
            ? '[kisearch-daemon] 注意：vectorDir/dataDir 已变，属身份漂移，必须 ki mcp stop && ki mcp --http --daemon 重启；SIGHUP 不能代替重启。\n'
            : '')
          + (issue ? `[kisearch-daemon] 注意：配置源当前有问题（${issue}），已沿用上一份配置。\n` : ''),
        );
      } catch (err) {
        // 走到这里说明连 last-known-good 都没有（首次加载即失败）：保留错误可见，
        // 但绝不让信号回调抛异常终止进程。
        process.stderr.write(
          `[kisearch-daemon] SIGHUP 刷新失败：${(err as Error).message}\n`
          + '请执行 ki doctor 排查配置文件；修复后重发 SIGHUP 即生效，无需重启。\n',
        );
      }
    });
  }
  /*
   * scope 用量统计的启动点（REQ-20261112-001 S-01）。
   *
   * ★ 必须在 daemon 的唯一启动流程里、且在任何入口开始接请求之前初始化：
   *   RPC（CLI）与 HTTP（MCP/Web）共用本进程，两条通道都会走到 coordinator 埋点。
   * ★ 刻意**不**放进 `createMcpHttpServer`：它是导出函数，单测与嵌入式调用也会创建，
   *   放在那里会让每次跑 HTTP 测试都在 dataDir 下真实生成统计文件并拉起定时器，
   *   「只有 daemon 是统计写者」这条前提当场失效。
   * ★ 不初始化时 `recordScopeUsage` 静默丢弃 ⇒ CLI 直连、单测零副作用。
   */
  initScopeUsage(loadConfig());
  const daemonRpc = await startDaemonRpcServer();

  // daemon 启用向量库空闲释放：空闲超时后释放已打开的 Collection，降低 mmap/worker 占用。
  enableIdleClose(VECTOR_IDLE_CLOSE_MS);

  await startHttpMcpServer({
    host: opts.host,
    port: opts.port,
    token: opts.token,
    allowedHosts: opts.allowedHosts,
    localAdmin: opts.localAdmin,
    web: opts.web,
    uploadApi: opts.uploadApi,
    downloadApi: opts.downloadApi,
    uploadMaxBytes: opts.uploadMaxBytes,
    // 文档链接的对外地址（REQ-20261123-003）：仅配置文件提供，无 CLI 参数——
    // 它与 `--web` 走 lock 延续的方式不同，配在 config 里 `ki mcp restart` 自然带上。
    publicUrl: loadConfig().mcp?.http?.publicUrl ?? null,
    buildServer: buildKiMcpServer,
    onShutdown: () => {
      stopDataSourceScheduler();
      stopVersionGuard();
      daemonRpc.close();
    },
  });
  // HTTP 服务已监听成功后才启动调度（重复实例会在 startHttpMcpServer 内直接 exit）
  startDataSourceScheduler();
}

// 入口
startMcpServer().catch((err: unknown) => {
  // 启动失败多为配置/端口类问题：直接打印 Error 对象会把唯一可读的信息淹没在
  // 几十行调用帧里（用户看到的是 "at parseAndExpand (...)" 而不是"配置哪错了"）。
  // 默认只输出 message，多行时统一缩进；完整堆栈用 KI_DEBUG=1 显式索取。
  const message = err instanceof Error ? err.message : String(err);
  console.error(`MCP Server 启动失败：\n  ${message.split('\n').join('\n  ')}`);
  if (process.env.KI_DEBUG === '1' && err instanceof Error && err.stack) {
    console.error(err.stack);
  }
  process.exit(1);
});

/** 读当前视图名；视图文件损坏时返回空数组（不阻塞 token list） */
function listViewNamesSafe(): string[] {
  try {
    return listViewNames(loadConfig());
  } catch {
    return [];
  }
}
