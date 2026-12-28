/**
 * HTTP 层：`/open/v1` 的唯一出口。
 *
 * 三条纪律：
 * 1. **只打 `/open/v1`**：`/api/*` 是浏览器语义（Cookie / 本机免登录），没有对外契约
 *    稳定性承诺，客户端不得依赖它。
 * 2. **服务端错误码原样透出**：`OPEN_API_*` 是给程序分支用的稳定标识，不要靠文案匹配。
 * 3. **网络错误必须区分**：连不上要 `REMOTE_UNREACHABLE` 并给出「先 ping / 查地址」的出路，
 *    不能和其他失败混成一句"请求失败"。
 */

import { ClientError } from './errors.js';
import type { ResolvedRemote } from './remote.js';

export interface PingInfo {
  /** 契约版本；服务端字段缺失（旧版本）视为 0 */
  contractVersion: number;
  capabilities: {
    asset: boolean;
    doc: boolean;
    maxAssetSize: number | null;
    /**
     * 图集远程部署（2026-11-25）。
     *
     * 旧服务端（含 `/open/v1/atlas/*` 上线前的全部版本）没有这一项 → 三个都按 false / null，
     * 于是 `atlas upload` 会明确报「服务端不支持」而不是打到一个 404 上去猜。
     */
    atlas: {
      upload: boolean;
      download: boolean;
      /** 服务端图集包上限；`null` = 服务端没回显（按客户端默认值兜底） */
      maxPackageSize: number | null;
    };
    /**
     * 同步清理的候选查询（2026-11-26 · 事件 #105 批 2）。
     *
     * 旧服务端没有这一项 → `query=false`，`upload-dir --prune` 会明确报「服务端不支持」，
     * 而不是打到一个必然 404 的路径上（404 与「路径写错」同形，客户端无法分支）。
     */
    prune: {
      /** `POST /open/v1/import/prune` 是否可用（受服务端 uploadApi 管） */
      query: boolean;
    };
    eventRecord: {
      /** `POST /open/v1/events/commit` 是否可用（受服务端 uploadApi 管；旧服务端缺失视为 false） */
      commit: boolean;
    };
    /**
     * 上下文注入（REQ-20261222-002 · S-02/S-03）。
     *
     * `read` 反映服务端 `downloadApi`（`GET /open/v1/context`），`mapping` 反映 `uploadApi`
     * （`POST /open/v1/context/mapping`、`/context/scope`）。旧服务端无此字段 → 都按 false，
     * `context` 命令明确报「服务端不支持」而不是打到一个 404 上去猜。
     */
    context: {
      read: boolean;
      mapping: boolean;
    };
  };
  /** 原始返回体，`--json` 时原样输出 */
  raw: Record<string, unknown>;
}

/** 拼 URL：基地址可能含子路径（反代 `/ki`），path 以 `/` 开头 */
export function joinUrl(base: string, pathname: string, query?: Record<string, string | undefined>): string {
  const trimmedBase = base.replace(/\/+$/, '');
  const trimmedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  const url = new URL(`${trimmedBase}${trimmedPath}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | undefined>;
  /** 二进制响应（下载）；JSON 请求自动序列化 */
  body?: unknown;
  headers?: Record<string, string>;
  /** 可选取消信号（仅显式传入时挂到 fetch；缺省不挂以保持既有调用行为） */
  signal?: AbortSignal;
  rejectRedirect?: boolean;
}

async function request(remote: ResolvedRemote, pathname: string, opts: RequestOptions = {}): Promise<Response> {
  const url = joinUrl(remote.url, pathname, opts.query);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${remote.token}`,
    Accept: 'application/json',
    ...opts.headers,
  };
  // 只发 JSON 字符串（multipart 上传走单独实现，避免把表单拼装混进通用请求）
  let payload: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(opts.body);
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      ...(opts.rejectRedirect ? { redirect: 'error' } : {}),
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  } catch (err) {
    throw new ClientError(
      'REMOTE_UNREACHABLE',
      `连不上 ${remote.name}（${remote.url}）：${(err as Error).message}`,
      '先跑 ki-client ping --remote <名字> 验证地址与端口；跨机请确认防火墙',
    );
  }

  if (res.ok) return res;
  return raiseForError(res, remote);
}

/** 把非 2xx 响应翻成 `ClientError`（携带服务端的 `OPEN_API_*` 码与 hint） */
async function raiseForError(res: Response, remote: ResolvedRemote): Promise<never> {
  let code = '';
  let message = '';
  let hint = '';
  let details: Record<string, unknown> | undefined;
  try {
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.code === 'string') code = body.code;
    if (typeof body.error === 'string') message = body.error;
    if (typeof body.hint === 'string') hint = body.hint;
    // 附加字段（如事件不存在时的 available 清单）要原样带给调用方 —— 它本身就是出路，
    // 拼进 message 会迫使调用方去匹配文案。
    const extra = Object.fromEntries(
      Object.entries(body).filter(([key]) => !['ok', 'code', 'error', 'hint'].includes(key)),
    );
    if (Object.keys(extra).length > 0) details = extra;
  } catch {
    // 非 JSON（如 404 被反代拦截返回 HTML）：保持空，用状态码兜底
  }

  if (res.status === 401 && !code) code = 'OPEN_API_TOKEN_REQUIRED';
  const detail = [code, message].filter(Boolean).join('：') || `HTTP ${res.status}`;
  throw new ClientError(
    'SERVER_ERROR',
    `${remote.name} 返回 ${res.status}（${detail}）`,
    hint || defaultHintFor(res.status),
    { ...(code ? { serverCode: code } : {}), ...(details ? { details } : {}) },
  );
}

/**
 * 上传 multipart。**不能自己设 `Content-Type`** —— 必须让 fetch 生成带 boundary 的头，
 * 手写会导致 boundary 与 body 不一致（服务端报 `OPEN_API_BAD_MULTIPART`）。
 */
export async function postMultipart<T = Record<string, unknown>>(
  remote: ResolvedRemote,
  pathname: string,
  form: FormData,
  query?: Record<string, string | undefined>,
): Promise<T> {
  const url = joinUrl(remote.url, pathname, query);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${remote.token}`, Accept: 'application/json' },
      body: form,
    });
  } catch (err) {
    throw new ClientError(
      'REMOTE_UNREACHABLE',
      `连不上 ${remote.name}（${remote.url}）：${(err as Error).message}`,
      '先跑 ki-client ping --remote <名字> 验证地址与端口',
    );
  }
  if (!res.ok) return raiseForError(res, remote);
  return (await res.json()) as T;
}

function defaultHintFor(status: number): string {
  if (status === 401) return '核对 token：ki mcp token list / 重新签发；本机访问也必须带 token';
  if (status === 403) return '该 token 未被授权访问这个库，或路径越界；核对 scope 授权范围';
  if (status === 404) return '路径或资源不存在；若确认存在，检查服务端是否关闭了对应接口（downloadApi / uploadApi）';
  return '查看服务端日志定位；若为反向代理拦截，先确认代理放行了该路径与请求体大小';
}

/** 取 JSON（服务端契约返回 `{ ok, ... }`）；opts.timeoutMs 传入时超时中止请求，缺省不超时 */
export async function getJson<T = Record<string, unknown>>(
  remote: ResolvedRemote,
  pathname: string,
  query?: Record<string, string | undefined>,
  opts?: { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = opts?.timeoutMs !== undefined && opts.timeoutMs > 0 ? opts.timeoutMs : undefined;
  const controller = timeoutMs !== undefined ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const res = await request(remote, pathname, controller ? { query, signal: controller.signal } : { query });
    return (await res.json()) as T;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 取二进制 + 声明的 Content-Type（附带响应头：下载类命令要核对 X-Md-Digest 之类） */
export async function getBinary(
  remote: ResolvedRemote,
  pathname: string,
  query?: Record<string, string | undefined>,
): Promise<{ bytes: Buffer; contentType: string; headers: Headers }> {
  const res = await request(remote, pathname, { query });
  const ab = await res.arrayBuffer();
  return { bytes: Buffer.from(ab), contentType: res.headers.get('content-type') ?? '', headers: res.headers };
}

/** POST JSON */
export async function postJson<T = Record<string, unknown>>(
  remote: ResolvedRemote,
  pathname: string,
  body: unknown,
  query?: Record<string, string | undefined>,
  options?: Pick<RequestOptions, 'signal' | 'rejectRedirect'>,
): Promise<T> {
  const res = await request(remote, pathname, { method: 'POST', body, query, ...options });
  return (await res.json()) as T;
}

/**
 * 上传二进制（tar.gz）。服务端按 `Content-Type: application/gzip` 走解包分支。
 *
 * 与 multipart 相比：多一层压缩、少一层 boundary 开销，适合「文件多 / 总体积大」的批量；
 * 代价是服务端要解包，且解包后仍有体积与条目数闸门，所以超大目录还是要分批。
 */
export async function postBinary<T = Record<string, unknown>>(
  remote: ResolvedRemote,
  pathname: string,
  body: Buffer,
  contentType: string,
  query?: Record<string, string | undefined>,
): Promise<T> {
  const url = joinUrl(remote.url, pathname, query);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${remote.token}`, Accept: 'application/json', 'Content-Type': contentType },
      // Buffer 本身就是 Uint8Array，**直接传**：`new Uint8Array(body)` 会把整个包再复制一份
      // （512MB 的归档因此多占 512MB 内存）。类型上不写 `BodyInit` 是为了不依赖全局类型名。
      body,
    });
  } catch (err) {
    throw new ClientError(
      'REMOTE_UNREACHABLE',
      `连不上 ${remote.name}（${remote.url}）：${(err as Error).message}`,
      '先跑 ki-client ping --remote <名字> 验证地址与端口',
    );
  }
  if (!res.ok) return raiseForError(res, remote);
  return (await res.json()) as T;
}

/**
 * 读能力位。
 *
 * 版本协商口径（契约的一部分）：**字段缺失视为 `contractVersion: 0` + 能力全 false**，
 * 即"服务端太旧，不支持取件"。绝不能按 undefined 继续尝试，那会把「版本不匹配」
 * 误报成「文档不存在」。
 */
export async function pingRemote(remote: ResolvedRemote, scope?: string): Promise<PingInfo> {
  const raw = await getJson<Record<string, unknown>>(remote, '/open/v1/ping', scope ? { scope } : undefined);
  const contractVersion = typeof raw.contractVersion === 'number' ? raw.contractVersion : 0;
  const caps = (raw.capabilities ?? {}) as {
    download?: { asset?: unknown; doc?: unknown };
    maxAssetSize?: unknown;
    atlas?: { upload?: unknown; download?: unknown; maxPackageSize?: unknown };
    prune?: { query?: unknown };
    eventRecord?: { commit?: unknown };
    context?: { read?: unknown; mapping?: unknown };
  };
  const download = caps.download ?? {};
  const atlas = caps.atlas ?? {};
  const prune = caps.prune ?? {};
  const eventRecord = caps.eventRecord ?? {};
  const contextCaps = caps.context ?? {};
  return {
    contractVersion,
    capabilities: {
      asset: download.asset === true,
      doc: download.doc === true,
      maxAssetSize: typeof caps.maxAssetSize === 'number' ? caps.maxAssetSize : null,
      atlas: {
        upload: atlas.upload === true,
        download: atlas.download === true,
        maxPackageSize: typeof atlas.maxPackageSize === 'number' ? atlas.maxPackageSize : null,
      },
      prune: { query: prune.query === true },
      eventRecord: { commit: eventRecord.commit === true },
      context: { read: contextCaps.read === true, mapping: contextCaps.mapping === true },
    },
    raw,
  };
}

/** 取件前先确认服务端确实开了这个能力（避免先下载再撞 404） */
export function assertCapability(info: PingInfo, need: 'asset' | 'doc', remoteName: string): void {
  if (info.contractVersion === 0) {
    throw new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remoteName}" 的服务端不支持取件接口（契约版本 0）`,
      '升级 ki 服务端到包含 /open/v1/asset 与 /open/v1/doc 的版本',
    );
  }
  if (!info.capabilities[need]) {
    throw new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remoteName}" 关闭了${need === 'asset' ? '附件' : '文档'}下载接口`,
      `让运维在服务端配置 mcp.http.downloadApi: true 后重启（当前 ping 显示 download.${need}=false）`,
    );
  }
}

export function assertCommitCapability(info: PingInfo, remoteName: string): void {
  if (!info.capabilities.eventRecord.commit) {
    throw new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remoteName}" 不支持提交记录上报（缺少 POST /open/v1/events/commit 或 uploadApi 已关闭）`,
      '升级 ki 服务端到包含 /open/v1/events/commit 的版本，并确认 uploadApi 开启；旧版本可继续用 MCP ki_event_record 上报',
    );
  }
}

/**
 * 图集上传前的能力与上限确认（2026-11-25）。
 *
 * 两件事一起做，因为两者的失败出路完全不同：
 * ① 服务端有没有这个端点 —— 没有就是版本问题，不要让它去撞 404（404 与「路径写错」同形）；
 * ② 服务端认的包上限是多少 —— 客户端据此本地预检，省一次 20MB 的往返。
 *
 * 返回值是**实际生效**的上限（服务端没回显时用 `DEFAULT_MAX_PACKAGE_SIZE` 兜底）。
 */
export const DEFAULT_MAX_PACKAGE_SIZE = 20 * 1024 * 1024;

export function assertAtlasUpload(info: PingInfo, remoteName: string): number {
  if (!info.capabilities.atlas.upload) {
    throw new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remoteName}" 不支持图集远程部署（缺少 POST /open/v1/atlas/package）`,
      '升级 ki 服务端到包含 /open/v1/atlas/* 的版本；旧版本只能用同机的 ki atlas upload',
    );
  }
  return info.capabilities.atlas.maxPackageSize ?? DEFAULT_MAX_PACKAGE_SIZE;
}

/** `context` 命令的能力确认：读 / 写分别看 `capabilities.context.read` / `.mapping` */
export function assertContextCapability(info: PingInfo, need: 'read' | 'mapping', remoteName: string): void {
  if (!info.capabilities.context[need]) {
    const what = need === 'read' ? '读取上下文' : '上传映射 / 建库';
    throw new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remoteName}" 的服务端不支持${what}（缺少 /open/v1/context${need === 'mapping' ? '/*' : ''} 或对应开关已关闭）`,
      need === 'read'
        ? '升级 ki 服务端到包含 GET /open/v1/context 的版本，并确认 downloadApi 开启'
        : '升级 ki 服务端到包含 POST /open/v1/context/mapping 与 /context/scope 的版本，并确认 uploadApi 开启',
    );
  }
}
