/**
 * `ki-client events` —— 事件状态查询（`GET /open/v1/events`）。
 *
 * ═══ 为什么需要它 ═══
 * `upload --lifecycle event --event '#N'` 要挂事件，但**上传前不确定这个事件能不能挂**：
 * 填错编号、事件已收口、或库里有多个同名事件 —— 任何一种都要等整包传完才被服务端拒绝，
 * 而拒绝响应在 4xx 且可能拿不到「可用事件清单」。所以把查询单独做成一条命令：
 * 先查、再传。
 *
 * ═══ 两种模式（服务端用同一个端点，靠 `event` 参数区分）═══
 *   · `events --event '#3'` → 单个事件的预检（存在 / 是否收口 / 阶段与可见性 / 终态动作）
 *   · 不带 `--event`      → 列表（`--status` / `--q` / `--limit`），用于「该挂哪个」
 *
 * ═══ 与 upload 的分工 ═══
 * 本命令**只读、不挂事件**：`--event` 仍要传给 `upload`。这里查出来的结论是给人和 AI 判断用的，
 * 不写回任何状态 —— 查询端点与服务端事件存储之间没有隐式副作用。
 */

import type { ParsedArgs } from '../args.js';
import { ClientError } from '../errors.js';
import { getJson } from '../http.js';
import type { ResolvedRemote } from '../remote.js';

/** 服务端对外收窄的列表上限（`MAX_LIMIT`，另给默认 20） */
const MAX_LIMIT = 50;

interface EventView {
  id: string;
  shortId: number;
  title: string;
  typeName: string | null;
  /** keep = 收口时文档转长期保留；trash = 文档进回收站。挂产物前必须看这一项 */
  terminalAction: 'keep' | 'trash' | null;
  stage: { key: string; name: string; visibility: string } | null;
  closed: boolean;
  updatedAt: number;
}

interface SingleBody {
  ok: boolean;
  scope: string;
  event: EventView;
}

interface ListBody {
  ok: boolean;
  scope: string;
  status: string;
  total: number;
  hasMore: boolean;
  events: EventView[];
}

const USAGE = [
  'events --scope <库> --event <#N|evt_…>',
  'events --scope <库> [--status open|closed|all] [--q <关键词>] [--limit 1~50]',
].join('\n  ');

/** 可见性对「能不能搜到」的影响 —— 用户最容易误解的一项，必须解释而不是只打枚举值 */
const VISIBILITY_HINT: Record<string, string> = {
  hidden: '语义与全文都搜不到（仍可按 group+name 精确读）',
  'fts-only': '只能全文搜到，语义检索搜不到',
  full: '语义与全文都能搜到',
};

function stageLine(stage: EventView['stage']): string {
  if (!stage) return '阶段：    （类型/阶段悬空，无法判断可见性）';
  const hint = VISIBILITY_HINT[stage.visibility];
  return `阶段：    ${stage.name}（可见性 ${stage.visibility}${hint ? `：${hint}` : ''}）`;
}

/** 单事件的完整回显：判断「能不能挂产物」所需的全部字段 */
function printSingle(scope: string, event: EventView): void {
  const verdict = event.closed ? '已收口' : '未收口';
  console.log(`事件：    #${event.shortId} ${event.title}`);
  console.log(`id：      ${event.id}`);
  console.log(`类型：    ${event.typeName ?? '(类型已删除)'}`);
  console.log(`状态：    ${verdict}${event.closed ? '（挂不了文档，服务端会拒 OPEN_API_EVENT_CLOSED）' : '（可以挂）'}`);
  console.log(stageLine(event.stage));
  /*
   * 终态动作是**预留字段**（REQ-20261207-001 · Q4）：2026-12-08 起收口不再执行它，
   * 文档留在事件上；去留在删除事件时按逐篇可见性判定。仍回显字段值供参考，
   * 但绝不能再说「收口时会送进回收站」——那是旧行为，会让用户按错误预期挂文档。
   */
  if (event.terminalAction === 'trash' || event.terminalAction === 'keep') {
    console.log(`终态动作：${event.terminalAction}（当前不生效）—— 收口只改检索档位、不搬文档；去留在删除事件时按逐篇可见性判定`);
  } else {
    console.log('终态动作：（类型已删除，无法判断）—— 收口不搬文档；去留在删除事件时判定');
  }
  console.log(`scope：   ${scope}`);
}

/** 列表回显：一行一个事件，够扫读也够复制 #N */
function printList(scope: string, body: ListBody): void {
  if (body.events.length === 0) {
    console.log(`scope=${scope} status=${body.status} 没有匹配的事件（total=0）`);
    return;
  }
  console.log(`scope=${scope} status=${body.status} total=${body.total}${body.hasMore ? '（还有更多，加 --limit 或缩小 --q）' : ''}`);
  for (const event of body.events) {
    const state = event.closed ? '已收口' : '未收口';
    const stage = event.stage ? `${event.stage.name}/${event.stage.visibility}` : '阶段悬空';
    console.log(`  #${event.shortId}  [${state}] ${stage}  ${event.title}`);
  }
  console.log('\n挂产物前先看单个：ki-client events --scope <库> --event \'#N\'');
}

export async function runEvents(args: ParsedArgs, remote: ResolvedRemote): Promise<number> {
  const scope = args.string('scope')?.trim();
  if (!scope) {
    throw new ClientError('USAGE', '缺参数：scope', `用法：\n  ${USAGE}`);
  }

  const eventRef = args.string('event')?.trim();
  const asJson = args.bool('json');

  // `--event` 给了但值为空（典型是 shell 里 `--event "$EVT"` 而变量未设）：
  // 直接放过去会静默降级成列表查询，用户以为查的是某个事件。空值一律报用法错误。
  if (args.has('event') && !eventRef) {
    throw new ClientError(
      'USAGE',
      '--event 的值不能为空',
      `要给事件编号（如 #3 或 evt_…）；不查事件就去掉 --event 走列表（用法：\n  ${USAGE}）`,
    );
  }

  // 单事件与列表是两个互斥形态：`--event` 一旦给了就走预检，其余筛选参数会被静默忽略。
  // 静默忽略会让人误以为「查的是该事件且只看未收口」——按本工具 fail-loud 的口径直接报错。
  // 必须放在分支**之前**：放在列表分支里会把「没给 --event 的正常列表」也判成冲突。
  if (eventRef) {
    const ignored = ['status', 'q', 'limit'].filter((name) => args.has(name));
    if (ignored.length > 0) {
      throw new ClientError(
        'USAGE',
        `--event 与 --${ignored.join(' / --')} 不能同时使用`,
        `单事件查询只看那一个事件；要看列表就去掉 --event（用法：\n  ${USAGE}）`,
      );
    }
  }

  // ── 单个事件：上传前预检 ──────────────────────────────
  if (eventRef) {
    try {
      const body = await getJson<SingleBody>(remote, '/open/v1/events', { scope, event: eventRef });
      if (asJson) {
        console.log(JSON.stringify({ remote: remote.name, ...body }, null, 2));
        return 0;
      }
      printSingle(body.scope, body.event);
      return 0;
    } catch (err) {
      // 事件不存在是**预期分支**（用户正在找该挂哪个），不是程序故障：
      // 把服务端随 404 给的 available 清单打出来，再以退出码 1 结束。
      //
      // `OPEN_API_EVENT_NOT_FOUND` 是判据；但 `available` 只在服务端带了这个字段时才有 ——
      // 认码不认字段：没有清单也要给出明确出路，而不是把原始错误抛回去让用户以为程序坏了。
      const notFound = err instanceof ClientError && err.serverCode === 'OPEN_API_EVENT_NOT_FOUND';
      if (!notFound) throw err;
      const available = Array.isArray(err.details?.available)
        ? (err.details!.available as Array<{ id?: string; shortId?: number; title?: string }>)
        : [];

      if (asJson) {
        console.log(JSON.stringify({
          ok: false,
          remote: remote.name,
          scope,
          event: eventRef,
          error: 'OPEN_API_EVENT_NOT_FOUND',
          available,
        }, null, 2));
        return 1;
      }
      console.log(`事件「${eventRef}」在 scope=${scope} 里不存在。`);
      // 服务端 `available` 是**截断**的（只回前 5 条），不能把它当「全部可挂事件」展示，
      // 否则用户会以为库里斯只有这些。命中上限时明确指路到列表模式。
      const CAPPED_AT = 5;
      console.log(available.length > 0 ? '可挂的未收口事件：' : '当前没有任何未收口事件（可先用 ki_event_create 建一个）。');
      for (const item of available) console.log(`  #${item.shortId}  ${item.title}`);
      if (available.length > 0) {
        if (available.length >= CAPPED_AT) {
          console.log(`（服务端最多回显 ${CAPPED_AT} 条，可能还有更多：ki-client events --scope ${scope} 看全量）`);
        } else {
          console.log('\n改用其中之一的编号重跑，或确认 scope 是否传对。');
        }
      }
      return 1;
    }
  }

  // ── 列表 ────────────────────────────────────────────
  // 走到这里说明没给 `--event`（给了的已在上面分支返回），所以筛选参数不会有冲突。
  const status = (args.string('status')?.trim().toLowerCase() ?? 'open');
  if (!['open', 'closed', 'all'].includes(status)) {
    throw new ClientError('USAGE', `--status 只能是 open / closed / all，收到「${status}」`, `用法：\n  ${USAGE}`);
  }

  const limitRaw = args.string('limit')?.trim();
  if (limitRaw !== undefined) {
    const limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new ClientError(
        'USAGE',
        `--limit 必须是 1~${MAX_LIMIT} 之间的整数，收到「${limitRaw}」`,
        '上限由服务端收窄（调用方是脚本，不提供翻页）；要更多请加 --q 缩小范围',
      );
    }
  }

  const body = await getJson<ListBody>(remote, '/open/v1/events', {
    scope,
    status,
    q: args.string('q')?.trim(),
    limit: limitRaw,
  });

  if (asJson) {
    console.log(JSON.stringify({ remote: remote.name, ...body }, null, 2));
    return 0;
  }
  printList(body.scope, body);
  return 0;
}