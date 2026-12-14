/**
 * host-identity.ts —— 启动 `--host` 的「三义分流」与 Host 头校验（REQ-20261214-001）。
 *
 * 为什么需要它：`--host` 过去只有一种含义（传给 `server.listen` 的绑定地址），实际被当成
 * 三种东西用，混在一个值里必然互相踩：
 *   ① **绑定地址** bindHost   —— listen 用；域名不可能是本机地址，只能绑 `0.0.0.0`
 *   ② **对外身份** publicHost —— Host 白名单 + 写工具 `url` 的 host；域名/IP 才有值
 *   ③ **自连地址** connectHost —— 本机探活 / stdio 桥接 / restart 探测用；**恒不回环以外的值**
 *
 * 三义若不拆开，最典型的两个事故：
 *   - 把域名写进锁文件当探测目标 ⇒ 域名在本机解析不到时 `ki mcp status` 报「没在运行」、
 *     IDE 的 stdio 桥接直接连不上（`mcp-http-client.ts::probeHost` 只归一通配/localhost）；
 *   - 用域名（或它解析出的 IP）去 listen ⇒ 绑定失败，用户看到的是「无法绑定地址」，
 *     而真实原因只是「这台机器没有那个地址」。
 *
 * ═══ 四条硬约定（改本文件前先读）═══
 * 1. **纯函数**：不做 IO、不读配置、不打日志。调用方（`parseMcpArgs` / `startHttpMcpServer`）
 *    负责把 invalid 变成 fail-loud 或降级，这里只给事实。
 * 2. **对外身份只认域名/IP**：`localhost` 与通配（`0.0.0.0`/`::`）定不出「用户点得开的唯一地址」，
 *    `publicHost` 一律为 null —— 链接宁可不给，也不给一条必然打不开的（与 doc-link 第 4 条同源）。
 * 3. **Host 强制只对域名启用**（`enforceHostname` 非 null 即是）：具体 IP 不强制，因为
 *    `--host 192.168.1.10` 的现有用户可能用 `http://ki.lan:7433` 这类别名访问，一强制就全断。
 * 4. **回环来源永远放行**：本机探活（`/healthz`）、`ki mcp status/restart`、排障都靠它；
 *    没有这条豁免，域名实例会把自己的运维链路一起拦死。
 */

import net from 'node:net';

import { isLoopbackAddr } from './net-addr.js';

/** 启动 host 的语义分类 */
export type HostKind =
  /** `127.0.0.1` / `::1`：只能本机可达 */
  | 'loopback'
  /** `localhost`：名字虽指向回环，但不是「对外唯一地址」，故不给链接 */
  | 'loopback-name'
  /** `0.0.0.0` / `::` / `*`：全接口监听，无唯一对外身份 */
  | 'wildcard'
  /** 具体 IP（域名场景之外的另一类「对外身份」） */
  | 'ip'
  /** 域名 / 主机名 */
  | 'domain'
  /** 解析不出语义（带协议、带端口、非法字符） */
  | 'invalid';

export interface HostIdentity {
  /** 用户原样输入（仅用于回显与排障） */
  raw: string;
  kind: HostKind;
  /** 传给 `server.listen` 的地址；域名恒为 `0.0.0.0` */
  bindHost: string;
  /** 对外声称的身份（Host 校验与链接 host）；`localhost`/通配为 null */
  publicHost: string | null;
  /** 本机自连目标；域名/通配/localhost 一律 `127.0.0.1` */
  connectHost: string;
  /** 链接基址 `http://<publicHost>:<port>`（无路径）；publicHost 为 null 时同为 null */
  publicBase: string | null;
  /** 需要强制校验的 Host hostname（仅域名有值）；null = 不校验 */
  enforceHostname: string | null;
}

/**
 * 拒绝结果。
 *
 * ═══ 为什么对外只有一个 `Forbidden`（REQ-20261214-001 修订）═══
 * 初版把「本实例的对外身份是 <域名>」和「用 --allowed-hosts 追加 / 以 127.0.0.1 访问」
 * 写进了 403 文案 —— 那等于把正确答案连同旁路一起告诉扫描者：知道域名就能伪造 Host
 * 通过这一道（Host 校验不是认证），知道回环豁免就会去试代理头。
 * 现约定：**对外不解释**，配置细节只进本机 stderr（见 `detail`）。
 */
export interface HostReject {
  status: 403;
  /** 对外响应体：只有「被拒」这一个事实，不含域名 / 别名 / 处置办法 */
  body: { ok: false; error: 'Forbidden' };
  /** `/mcp` 用的 JSON-RPC 错误（同样通用，不带 data 细节） */
  rpcMessage: 'Forbidden';
  /** 仅写本机 stderr 的排障细节，**绝不下发** */
  detail: string;
}

/** 通配监听地址（Node 里 `::` 与 `0.0.0.0` 等价于「所有网卡」） */
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '*']);

/** 主机名形状：字母数字 + 连字符，点分段；不接受端口、协议、路径 */
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

/** 去掉 IPv6 的方括号（`[::1]` → `::1`）；非方括号形式原样返回 */
export function stripBrackets(value: string): string {
  const v = value.trim();
  return v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
}

/** URL / Host 头比较用的归一：小写 + 去尾部点（`WWW.Example.com.` 与 `www.example.com` 等价） */
export function normalizeHostname(value: string): string {
  return stripBrackets(value).trim().toLowerCase().replace(/\.+$/, '');
}

/** IPv6 拼进 URL 需要方括号 */
function formatHostForUrl(host: string): string {
  return net.isIP(host) === 6 ? `[${host}]` : host;
}

/**
 * 解析启动 host。**不抛错**：语义不明时返回 `kind: 'invalid'`，由调用方决定 fail-loud 还是降级。
 *
 * @param rawHost `--host` / `mcp.http.host` 的值
 */
export function resolveHostIdentity(rawHost: string, port: number): HostIdentity {
  const raw = typeof rawHost === 'string' ? rawHost.trim() : '';
  // 尾部点（`www.example.com.`）是 FQDN 的合法写法，与不带点是同一台主机
  const bare = stripBrackets(raw).replace(/\.+$/, '');
  const lower = bare.toLowerCase();
  const identity = (kind: HostKind, fields: Partial<HostIdentity> = {}): HostIdentity => ({
    raw,
    kind,
    bindHost: raw,
    publicHost: null,
    connectHost: '127.0.0.1',
    publicBase: null,
    enforceHostname: null,
    ...fields,
  });

  // 带协议 / 路径 / 端口一律 invalid：这类值永远匹配不上 Host 头，会变成「起得来但谁都访问不了」
  if (!raw || /:\/\//.test(raw) || raw.includes('/')) return identity('invalid');

  if (WILDCARD_HOSTS.has(lower)) {
    // 全接口：绑定照原值，但没有唯一对外身份（不给链接、不校验 Host）
    return identity('wildcard', { bindHost: bare });
  }

  if (lower === 'localhost') {
    // 名字可能解析成 v4/v6 任意一个，不当作对外身份；自连走 127.0.0.1
    return identity('loopback-name', { bindHost: raw });
  }

  const ipVersion = net.isIP(bare);
  if (ipVersion !== 0) {
    const isLoopbackLiteral = lower === '127.0.0.1' || lower === '::1';
    return identity(isLoopbackLiteral ? 'loopback' : 'ip', {
      bindHost: bare,
      publicHost: bare,
      connectHost: bare,
      publicBase: `http://${formatHostForUrl(bare)}:${port}`,
    });
  }

  if (HOSTNAME_RE.test(lower)) {
    // 域名：绑 0.0.0.0（域名解析到哪不该决定监听面），对外身份 = 域名，自连 = 127.0.0.1
    const publicHost = normalizeHostname(lower);
    return identity('domain', {
      bindHost: '0.0.0.0',
      publicHost,
      connectHost: '127.0.0.1',
      publicBase: `http://${publicHost}:${port}`,
      enforceHostname: publicHost,
    });
  }

  // 典型漏网：`x:7433`（带端口）
  return identity('invalid');
}

/** invalid 的人话解释（供 fail-loud 与启动告警复用，避免两处文案漂移） */
export function describeInvalidHost(rawHost: string): string {
  const raw = typeof rawHost === 'string' ? rawHost.trim() : '';
  return (
    `--host 的取值「${raw}」不是可用的监听/对外地址：` +
    `只接受 IP（127.0.0.1 / 0.0.0.0 / 具体 IP）或域名（www.example.com），` +
    `不要带协议（http://）、端口（:7433）或路径。端口请用 --port 单独指定。`
  );
}

/**
 * 拆 `Host` 头里的 host 与 port；非法（空、带路径、带协议）返回 null。
 * 也用于把 `--allowed-hosts` 的条目归一成 hostname（此时忽略端口）。
 */
export function parseHostHeader(raw: string | string[] | undefined): { hostname: string; port: string } | null {
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  if (!value || value.includes('/') || value.includes('://')) return null;

  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    const hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (!rest) return { hostname, port: '' };
    if (!rest.startsWith(':')) return null;
    return { hostname, port: rest.slice(1) };
  }

  const colon = value.lastIndexOf(':');
  if (colon < 0) return { hostname: value, port: '' };
  const maybePort = value.slice(colon + 1);
  // 冒号后不是纯数字 ⇒ 整串当主机名（不含方括号的 IPv6），交给后续比较去判
  if (!/^\d+$/.test(maybePort)) return { hostname: value, port: '' };
  return { hostname: value.slice(0, colon), port: maybePort };
}

/**
 * 校验请求的 `Host` 头。返回 null 表示放行。
 *
 * 放行条件（顺序即优先级）：
 *   ① 该实例没有对外身份（`--host 0.0.0.0` / `localhost`）—— 不校验；
 *   ② 来源是回环（本机探活、`status/restart`、本机排障）—— 永远放行；
 *   ③ Host 归一后命中对外身份，或命中 `--allowed-hosts` 里的额外别名。
 *
 * 拒绝时**只给对外一个 `Forbidden`**：具体期望域名、实际 Host、来源都放进 `detail`，
 * 由调用方写本机日志（见 `HostReject` 的注释）。
 *
 * @param extraAllowed `--allowed-hosts` 的条目（含端口也可，按 hostname 比较）
 */
export function checkHostHeader(
  rawHostHeader: string | string[] | undefined,
  identity: HostIdentity,
  clientAddr?: string,
  extraAllowed: string[] = [],
): HostReject | null {
  if (!identity.enforceHostname) return null;
  if (clientAddr && isLoopbackAddr(clientAddr)) return null;

  const parsed = parseHostHeader(rawHostHeader);
  if (!parsed || !parsed.hostname) {
    return reject(identity, rawHostHeader, clientAddr, '请求缺少可识别的 Host 头');
  }
  const actual = normalizeHostname(parsed.hostname);
  if (actual === identity.enforceHostname) return null;
  const extra = extraAllowed
    .map((entry) => normalizeHostname(parseHostHeader(entry)?.hostname ?? entry))
    .filter(Boolean);
  if (extra.includes(actual)) return null;

  return reject(identity, rawHostHeader, clientAddr, `当前 Host 为 ${actual}`);
}

function reject(
  identity: HostIdentity,
  rawHostHeader: string | string[] | undefined,
  clientAddr: string | undefined,
  reason: string,
): HostReject {
  const shown = (Array.isArray(rawHostHeader) ? rawHostHeader[0] : rawHostHeader)?.trim() || '（空）';
  return {
    status: 403,
    body: { ok: false, error: 'Forbidden' },
    rpcMessage: 'Forbidden',
    // ⚠️ 这一行只允许进 stderr：它包含对外身份（等价于「正确答案」）
    detail:
      `对外身份=${identity.enforceHostname}；${reason}；原始 Host 头=${shown}` +
      `；来源=${clientAddr ?? '未知'}`,
  };
}

/**
 * 传给 MCP SDK 的 `allowedHosts`。
 *
 * ⚠️ SDK 是**含端口的精确字符串匹配**（`webStandardStreamableHttp.js`：
 * `this._allowedHosts.includes(hostHeader)`），与我们对 hostname 的比较口径不同。
 * 因此域名身份下**不传**（避免 sdk 用另一套判据把 `domain:port` 判 403），
 * 由 `checkHostHeader` 独占判定；其余情况保持既有语义原样透传。
 */
export function sdkAllowedHosts(
  identity: HostIdentity,
  extraAllowed?: string[],
): string[] | undefined {
  if (identity.enforceHostname) return undefined;
  return extraAllowed;
}
