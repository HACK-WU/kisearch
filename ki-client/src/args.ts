/**
 * 极简参数解析（零依赖，不引 commander）。
 *
 * ═══ 为什么需要「哪些 flag 带值」的白名单 ═══
 * 最初按「`--x` 后面不是 `-` 就当作它的值」实现，结果 `upload-dir --wait /tmp/dir`
 * 里的 `--wait` 把目录吞了，位置参数凭空消失（报「缺目录参数」）——用户很难自己看出原因。
 * 现在改成：
 *   · **值型 flag** 才吞下一个词（白名单见 `VALUE_FLAGS`）；
 *   · **布尔 flag** 一律不吞（`BOOL_FLAGS`）；
 *   · 两者都不认识的 `--xxx` → 直接报未知参数（fail-loud）——拼错的 flag 不会静默变成布尔。
 *
 * 代价：新增 flag 必须登记。忘了登记会立刻报错而不是静默走偏，这个代价是值得的。
 */

import { ClientError } from './errors.js';

/** 需要取值的 flag（多个别名写法都登记，避免驼峰/连字符混用时踩空） */
const VALUE_FLAGS = new Set([
  'config', 'remote', 'scope', 'group', 'relation', 'refs', 'out', 'task',
  'tags', 'lifecycle', 'event', 'token',
  'ttl-days', 'ttlDays',
  'chunk-size', 'chunkSize',
  'chunk-overlap', 'chunkOverlap',
  'batch-bytes', 'batchBytes',
  /* 上传的可见性指定（REQ-20261207-001）：stage / searchable / hidden */
  'visibility',
  // 图集远程部署（2026-11-25）
  'file', 'title',
  // 事件查询（2026-12-04）：与 `status` 子命令同名，但这里说的是 `--status` 这个值型 flag
  'status', 'q', 'limit',
  // 提交记录上报（REQ-20261215-005）：本地 git 仓库 / 范围 / 覆盖说明
  'repo', 'range', 'since', 'description',
  // 上下文命令（REQ-20261222-002 · S-04）：目录反查 / 上传映射 / 显式建库
  'cwd', 'set-scope', 'setScope', 'create-scope', 'createScope',
]);

/** 纯布尔 flag */
const BOOL_FLAGS = new Set([
  'json', 'help', 'version', 'overwrite', 'wait', 'no-assets', 'token-stdin',
  'archive', 'force', 'no-state',
  // 上传：正文引用的图片缺失时，默认按失败返回；加它降级为警告（#101）
  'allow-missing-assets', 'allowMissingAssets',
  // 同步清理候选（2026-11-26 · 事件 #105）：只算并打印，不删除
  'prune',
  // 图集：取回 archive 里那一版（`--version` 已是「看版本号」的布尔，故用 --previous 区分）
  'previous',
  // 上下文命令：只输出 block 纯文本（默认 JSON）
  'raw',
]);

/** 短参数别名（映射到长参数名；单字母，不支持合并写法如 -hv） */
const SHORT_ALIASES: Record<string, string> = {
  '-h': 'help',
  '-v': 'version',
};

export interface ParsedArgs {
  positionals: string[];
  /** 取字符串值；flag 形态（`--json`）返回 undefined */
  string(name: string): string | undefined;
  /** 取布尔；`--flag` 或 `--flag=true` 为真 */
  bool(name: string): boolean;
  has(name: string): boolean;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    let normalized = token;
    if (!token.startsWith('--')) {
      const longName = SHORT_ALIASES[token];
      if (!longName) {
        throw new ClientError(
          'USAGE',
          `未知参数 ${token}`,
          '用 ki-client --help 查看可用参数；位置参数以 - 开头时用 -- 分隔',
        );
      }
      normalized = `--${longName}`;
    }
    const body = normalized.slice(2);
    if (!body) continue;

    const eq = body.indexOf('=');
    if (eq >= 0) {
      const name = body.slice(0, eq);
      flags.set(name, body.slice(eq + 1));
      continue;
    }

    if (VALUE_FLAGS.has(body)) {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('-') && next !== '-')) {
        throw new ClientError(
          'USAGE',
          `参数 --${body} 缺少值`,
          `示例：--${body} <值>；把值用引号包住可避免被 shell 拆开`,
        );
      }
      flags.set(body, next);
      i += 1;
      continue;
    }

    if (BOOL_FLAGS.has(body)) {
      flags.set(body, true);
      continue;
    }

    throw new ClientError(
      'USAGE',
      `未知参数 --${body}`,
      '用 ki-client --help 查看可用参数；参数名拼错不会静默忽略',
    );
  }

  return {
    positionals,
    string: (name) => {
      const value = flags.get(name);
      return typeof value === 'string' ? value : undefined;
    },
    bool: (name) => {
      const value = flags.get(name);
      return value === true || value === 'true';
    },
    has: (name) => flags.has(name),
  };
}
