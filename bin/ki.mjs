#!/usr/bin/env node

/**
 * kisearch CLI 入口
 * 
 * 使用方式：
 *   ki <command> [options]
 * 
 * 示例：
 *   ki import --scope my-project --source ./wiki --group wiki
 *   ki group create "我的项目/API" --scope my-project
 *   ki group delete "我的项目/API" --yes --scope my-project
 *   ki group list --scope my-project
 */

import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import http from 'http';
import { fileURLToPath } from 'url';
import path from 'path';
import { jitiCliPath } from '../src/lib/jiti-cli.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

// 读取版本号
const pkg = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf-8'));
const VERSION = pkg.version;

// 命令映射
const COMMANDS = {
  'import': 'src/import.ts',
  'datasource': 'src/datasource.ts',
  'group': 'src/group.ts',
  'get-module-info': 'src/get-module-info.ts',
  'sync-relation': 'src/sync-relation.ts',
  'delete-relation': 'src/delete-relation.ts',
  'mcp': 'src/mcp-server.ts',
  'search': 'src/search.ts',
  'store': 'src/store.ts',
  'bulk-store': 'src/bulk-store.ts',
  'scope': 'src/scope.ts',
  'view': 'src/view.ts',
  'doc': 'src/doc.ts',
  'tag': 'src/tag.ts',
  'assets': 'src/assets.ts',
  'user': 'src/user.ts',
  'config': 'src/config.ts',
  'doctor': 'src/doctor.ts',
  'log': 'src/log.ts',
  'backup': 'src/backup.ts',
  'restore': 'src/restore.ts',
  'export': 'src/export.ts',
  'wiki-backfill': 'src/wiki-backfill.ts',
  'migrate-relation-cache': 'src/migrate-relation-cache.ts',
  'index-optimize': 'src/index-optimize.ts',
  'event-types': 'src/event-types.ts',
  // 图集（REQ-20261120-003）：一期唯一写入口；页面上传是二期
  'atlas': 'src/atlas.ts',
};

// 获取命令和参数
const args = process.argv.slice(2);

// 预解析全局 --config 参数（可在任意位置）
let configPath = null;
const filteredArgs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--config' && i + 1 < args.length) {
    configPath = args[++i];
  } else {
    filteredArgs.push(args[i]);
  }
}

const command = filteredArgs[0];

// 显示版本（支持过滤 --config 后的位置）
if (command === '--version' || command === '-V' || command === '-v' || filteredArgs.includes('--version')) {
  console.log(VERSION);
  process.exit(0);
}

// ─── `ki mcp ... -h` 快路径：直接打印帮助，不 spawn jiti ───
//
// 为什么放在这里而不是交给 src/mcp-server.ts：走 jiti 加载该入口要转译整条依赖图，
// 实测 3.4s（冷启动 6.9s）——用户只是看一段硬编码文本。帮助文本已抽到
// `src/lib/mcp-help.mjs`（纯 JS，本文件可直接 import），因此两边读的是同一份常量，
// 不存在文本漂移（`test/cli-help.test.ts` 有逐字一致的守卫断言）。
//
// 判定要覆盖 `ki mcp -h`、`ki mcp restart -h`、`ki mcp --port 7423 status -h` 等形态：
// 用「首个裸参数」识别子命令，并跳过 --host/--port 这类带值 flag 的分离值。
if (command === 'mcp' && filteredArgs.some((a) => a === '-h' || a === '--help')) {
  const valueFlags = new Set(['--host', '--port', '--token', '--allowed-hosts']);
  let sub;
  for (let i = 1; i < filteredArgs.length; i++) {
    const a = filteredArgs[i];
    if (a.startsWith('--')) {
      if (!a.includes('=') && valueFlags.has(a)) i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    sub = a;
    break;
  }
  const help = await import('../src/lib/mcp-help.mjs');
  const text = sub === 'token' ? help.TOKEN_HELP
    : sub === 'restart' ? help.RESTART_HELP
    : sub === 'status' ? help.STATUS_HELP
    : sub === 'stop' ? help.STOP_HELP
    : help.MCP_HELP;
  console.log(text);
  process.exit(0);
}

// 显示帮助
if (!command || command === '--help' || command === '-h') {
  console.log(`ki - AI 知识索引整理工具 (knowledge-indexer)

用法：
  ki <command> [options]

命令：
  import            导入外部 Wiki（--source 直导，幂等追加）
  datasource        数据源登记与同步：add / list / remove / sync（只导入+算候选，永不删除）
  index-optimize    整理 zvec 索引（optimize：构建 dense 索引；导入收尾已自动触发，可手动重跑）
  event-types       事件类型运维（migrate：把存量「技术债」中间插入成四阶段，幂等、可 --dry-run）
  group             Group 管理：create / delete / list（单一路径，无 --parent/--name）
  get-module-info   读取本地 KB 原文
  sync-relation     写入 Relation + 本地 KB
  delete-relation   删除 Relation 及其关联数据（cache + KB + wiki + 向量）
  search            语义检索知识库内容
  store             存储文本到向量索引
  bulk-store        批量存储文本到向量索引
  scope             scope 管理：list / readonly / delete / clear（KB + 向量两层）
  view              知识视图管理：list / show / create / rename / add / remove / delete（多个 scope 的只读聚合）
  doc               向量文档管理：list / delete
  tag               向量 tag 发现：list（只读，含文档数）
  assets            附件治理：gc（找没被任何文档引用的图片，默认 dry-run）
  user              Web 登录账号：create / list / reset-password / set-role / disable / enable / delete
  config            配置管理：init（生成 YAML）
  doctor            配置诊断（apiKey/连通性/维度/目录）
  log               任务运行诊断：按任务 ID 查看失败原因（只读；台账保留 7 天）
  backup            备份 scope 目录快照
  restore           从快照还原
  export            导出 KB 为 Wiki Markdown
  wiki-backfill     KB 历史关系全量写回 Wiki（幂等补齐）
  migrate-relation-cache  显式迁移 relations 元数据到 per-Group 分片布局（幂等；写路径已带惰性迁移）
  atlas             知识地图图集：upload / status / remove / link（本机取回用 ki-client atlas get）
  mcp               启动 MCP Server（stdio 默认 / --http 共享单例）

全局参数：
  --config <path>   指定配置文件路径（可在任意命令位置使用）

示例：
  ki config init
  ki doctor
  ki log 46aa5f08-14c0-425b-af8a-c47bcb8199c2   # 任务失败原因（任务 ID 从任务详情复制）
  ki log --scope my-project --failed             # 某知识库最近的失败任务
  ki import --scope my-project --source ./wiki --group wiki
  ki datasource add --scope my-project --source ./wiki --group wiki
  ki datasource sync --scope my-project          # 导入 + 算待删候选（不删除）
  ki datasource list --json
  ki index-optimize -s my-project         # 整理索引：构建 dense 索引（导入收尾已自动做，失败可重跑）
  ki scope list
  ki view create work --members kisearch,kisearch-memory  # 建视图（可当 scope 用）
  ki view rename work 工作台                              # 改名：ID 不变，token 授权不受影响
  ki search --scope work --query "登录流程"                # 一次检索多个库
  ki doc list --scope my-project --limit 10
  ki tag list --scope my-project
  ki backup my-project
  ki restore my-project --from-snapshot --yes
  ki export my-project --output ./wiki-output
  ki group create "我的项目/API" --scope my-project
  ki group delete "我的项目/API" --yes --scope my-project   # 无 --yes 只预览
  ki group list --scope my-project
  ki search --scope my-project --query "用户登录流程"
  ki mcp                                  # stdio 模式（默认，桥接本机 daemon）
  ki mcp --http                           # HTTP 共享单例/唯一 zvec owner（默认回环 127.0.0.1，本机免鉴权）
  ki mcp --http --daemon                  # HTTP 模式后台常驻运行（-d 同义，脱离终端）
  ki mcp restart                          # 重启 HTTP 单例（仅 HTTP 模式，后台常驻）
  ki mcp status                           # 查看 HTTP 单例运行状态（只读，不启动服务）
  ki user create admin --role admin       # 创建 Web 登录账号（管理员）
  ki user create viewer --role viewer     # 创建只读账号
  ki user list                            # 列出 Web 账号（不显示密码）
  ki mcp token generate --scope team-a    # 生成授权 Token（必须指定 scope：单个/多个/all）
  ki mcp token list                       # 列出所有 Token（含明文与授权 scope）
  ki mcp token update <id> --scope all    # 修改指定 Token 的授权 scope
  ki mcp token delete <id>                # 删除指定 Token（立即失效）
  ki mcp --http --host 0.0.0.0            # 对外监听（远程需 Bearer Token，鉴权基于多 Token 存储）

详细帮助：
  ki <command> --help
`);
  process.exit(0);
}

// ── 旧命令迁移提示（零兼容：只报错，不执行） ──
function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('-') ? args[i + 1] : '';
}

/**
 * 探测目标 host:port 是否为健康的 kisearch HTTP 实例。
 *
 * 为什么在 bin 里内联而不用 `src/lib/mcp-http.ts::fetchHealthz`：
 * bin/ki.mjs 是**纯 Node ESM**（生产环境不加载 jiti，只负责 spawn），
 * 直接 import `.ts` 会 ERR_MODULE_NOT_FOUND（实测：version-guard.js 解析失败）。
 * 这里只需要「GET /healthz 是否 200 + JSON」，20 行足够，不引入依赖。
 *
 * 返回 true = 已监听且健康；false = 未就绪/非本服务/超时。
 */
function probeHealthz(host, port, timeoutMs = 800) {
  const h = String(host).trim().toLowerCase();
  const connectHost = (h === '0.0.0.0' || h === '::' || h === '' || h === 'localhost') ? '127.0.0.1' : host;
  return new Promise((resolve) => {
    const req = http.get(
      { host: connectHost, port, path: '/healthz', timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve(false);
          try {
            const parsed = JSON.parse(body);
            // 端口上可能是**别的**服务：要求带 kisearch 的健康体特征
            resolve(Boolean(parsed && typeof parsed === 'object' && ('ok' in parsed || 'version' in parsed)));
          } catch { resolve(false); }
        });
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function renamedMessage(cmd, rest) {
  const scope = argValue(rest, '-s') || argValue(rest, '--scope');
  const scopeArg = scope ? ` --scope ${scope}` : '';
  if (cmd === 'manage-index') {
    const action = argValue(rest, '--action') || 'create';
    const parent = argValue(rest, '--parent').replace(/^\/+|\/+$/g, '');
    const name = argValue(rest, '--name');
    const full = [parent, name].filter(Boolean).join('/');
    if (action === 'list-scopes') return ['ki scope list'];
    if (action === 'create' && full) return [`ki group create "${full}"${scopeArg}`];
    if (action === 'delete' && full) return [`ki group delete "${full}" --yes${scopeArg}`];
    return [
      `ki group create "<parent/name>"${scopeArg}`,
      `ki group delete "<parent/name>" --yes${scopeArg}`,
      'ki scope list',
    ];
  }
  if (cmd === 'query-group') {
    const subtree = argValue(rest, '--subtree');
    const groups = argValue(rest, '--groups') || argValue(rest, '-g');
    if (subtree) return [`ki group list "${subtree}"${scopeArg}`];
    return [`ki group list${groups ? ` --groups ${groups}` : ''}${scopeArg}`];
  }
  return [];
}

if (command === 'manage-index' || command === 'query-group') {
  const lines = renamedMessage(command, filteredArgs.slice(1));
  console.error(`错误：命令 "${command}" 已移除（REQ-20261019-005，零兼容）`);
  console.error('新命令：');
  for (const line of lines) console.error(`  ${line}`);
  process.exit(1);
}

// 检查命令是否存在
// 用 Object.hasOwn 而非 COMMANDS[command]：普通对象字面量会从 Object.prototype 取到
// constructor/toString/valueOf 等函数，绕过假值检查后把函数喂给 path.join →
// 实测 `ki constructor` 抛裸 TypeError 栈（node:path validateString），而非「未知命令」友好提示。
if (!Object.hasOwn(COMMANDS, command)) {
  console.error(`错误：未知命令 "${command}"`);
  console.error(`可用命令：${Object.keys(COMMANDS).join(', ')}`);
  process.exit(1);
}

// 构建脚本路径
const scriptPath = path.join(PROJECT_ROOT, COMMANDS[command]);

// 获取剩余参数
const scriptArgs = filteredArgs.slice(1);

// 构建子进程环境变量
const childEnv = { ...process.env, KI_ORIGINAL_CWD: process.cwd() };
// 标记真实 CLI 客户端：命令的 execute 层将通过本机 daemon RPC 统一排队。
// daemon 自身稍后设置 KI_DAEMON_OWNER=1，避免 RPC 回调自身。
childEnv.KI_DAEMON_CLIENT = '1';
if (configPath) {
  childEnv.KI_CONFIG_PATH = path.resolve(configPath);
}

try {
  // 守护进程模式：--daemon/-d 后台常驻，仅 HTTP 模式有效（须与 --http 同时出现）。
  // detached + stdio 忽略，子进程脱离终端与父进程组；父进程 unref 后立即退出。
  // 不带 --http 的 --daemon 走正常 spawn，交由 mcp-server 内的「仅 HTTP 模式」校验报错。
  const isDaemon =
    scriptArgs.includes('--http') && (scriptArgs.includes('--daemon') || scriptArgs.includes('-d'));

  // 标记真正的后台 daemon（detached + stdio ignore），供 mcp-server 判定 SIGHUP 语义：
  // 前台 `ki mcp --http` 仍在终端进程组内，注册 SIGHUP 监听器会抑制 Node 默认终止
  // 行为，导致关闭终端后服务不退出、成为继续占用 HTTP 端口/RPC socket/zvec 锁的孤儿。
  if (isDaemon) childEnv.KI_DAEMON_DETACHED = '1';

  // 使用当前 Node 进程直接执行本地 jiti CLI，避免 Windows 下无法 spawn npx.cmd。
  // spawn 异步 + 信号转发保持原有行为。
  // cwd 设为用户当前目录，确保相对路径参数（如 --results）正确解析
  const child = spawn(process.execPath, [jitiCliPath, scriptPath, ...scriptArgs], {
    stdio: isDaemon ? 'ignore' : 'inherit',
    detached: isDaemon,
    cwd: process.cwd(),
    env: childEnv,
    // Windows：daemon 模式是 detached（DETACHED_PROCESS 会新建控制台窗口），必须用
    // CREATE_NO_WINDOW 启动；非 daemon 前台进程本就继承当前终端、不会弹窗，而
    // CREATE_NO_WINDOW 会让子进程拿不到 console 句柄（isTTY 变 false，颜色/进度条失效），
    // 故只在 daemon 分支开启。
    ...(isDaemon ? { windowsHide: true } : {}),
  });

  if (isDaemon) {
    // ── 启动期判定（bug 修复：假成功）──
    //
    // 历史实现用「固定 3s 窗口内子进程是否退出」推断成功/失败。但子进程是 jiti 拉起
    // 的，冷启动要 4~5.3s 才走到参数/鉴权校验并退出（实测非回环无 token 时 exit 1
    // 发生在 5284ms）。3s 窗口必然先超时，随后按「存活」处理 → 打印「已在后台启动」
    // 并 exit 0，而子进程其实已经因 MCP_HTTP_TOKEN_REQUIRED 失败退出。
    // 即「固定窗口猜结果」这个模型本身不成立：窗口调大只是把破点往后推。
    //
    // 改为按**事实验证**，直到拿到确定结论为止：
    //   1) 子进程退出 → 退出码 0 = 复用了已有健康实例；非 0 = 真失败（立即暴露）
    //   2) /healthz 可访问 → 确认已监听，真成功
    //   3) 超时仍未退出且端口不可达 → 无法判定，按「未确认」处理并给出排查指引
    //      （绝不谎报成功；旧实现在这一支同样会报成功）
    const host = argValue(scriptArgs, '--host') || '127.0.0.1';
    const port = Number(argValue(scriptArgs, '--port')) || 7423;
    // 上限只用于「无限等下去」的兜底，不是判定依据：取 60s 远大于最慢冷启动。
    const deadlineMs = Date.now() + 60_000;
    const pollMs = 250;

    let childExited = null;
    child.on('exit', (code) => { childExited = { code }; });

    let health = null;
    while (Date.now() < deadlineMs) {
      if (childExited) break;
      health = await probeHealthz(host, port);
      if (health) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }

    if (childExited) {
      if (childExited.code === 0) {
        // 目标 host:port 已有健康实例时子进程会复用它并以 0 退出（幂等单例语义）
        console.log('kisearch MCP 服务已就绪（检测到已有健康实例，本次未重复启动）。');
        console.log('查看状态：ki mcp status    |    关闭：ki mcp stop');
        process.exit(0);
      }
      const fgArgs = scriptArgs.filter((a) => a !== '--daemon' && a !== '-d').join(' ');
      console.error(`错误：daemon 启动失败 —— 子进程在预检阶段退出（exit ${childExited.code ?? 'signal'}）。`);
      console.error('请前台运行同样命令（去掉 -d/--daemon）查看具体错误：');
      console.error(`  ki mcp ${fgArgs}`);
      process.exit(1);
    }

    if (health) {
      child.unref();
      console.log('kisearch MCP 服务已在后台启动（daemon 模式）。');
      console.log('查看状态：ki mcp status    |    关闭：ki mcp stop    |    重启：ki mcp restart');
      process.exit(0);
    }

    // 超时既未退出也未监听：不能断定成功。保留子进程（可能只是极慢），但如实告知。
    child.unref();
    console.error(`警告：daemon 启动结果未确认 —— ${60}s 内既未退出，也未在 ${host}:${port} 提供 /healthz。`);
    console.error('请用以下命令确认实际状态：');
    console.error(`  ki mcp status --port ${port}`);
    process.exit(1);
  }

  // REQ-01 信号透传：父进程收到 SIGTERM/SIGINT → 转发给子进程（子进程的 handler 写中断标记/清理后退出）。
  // 否则 SIGTERM 打到 ki.mjs 时 execFileSync/spawnSync 默认行为直接终止父进程，子进程 handler 不执行，
  // 导致"导入中断标记"机制在真实 CLI 链路失效（P0）。
  const forward = (sig) => {
    try { child.kill(sig); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  const code = await new Promise((resolve) => {
    child.on('exit', (c) => resolve(c ?? 1));
    child.on('error', (err) => {
      console.error(`错误：启动子进程失败 — ${err.message}`);
      resolve(1);
    });
  });
  // 子进程退出后移除转发 handler，避免父进程常驻
  process.removeListener('SIGINT', forward);
  process.removeListener('SIGTERM', forward);
  process.exit(code);
} catch (error) {
  // 如果脚本执行失败，退出码与子进程一致
  process.exit(error.status || 1);
}
