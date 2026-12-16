/**
 * `events` / `commit add` 共用的事件不存在渲染：同一份 JSON envelope 与 available 清单口径。
 */
const AVAILABLE_CAP = 5;

export interface EventNotFoundItem {
  id?: string;
  shortId?: number;
  title?: string;
}

export function reportEventNotFound(opts: {
  asJson: boolean;
  remoteName: string;
  scope: string;
  eventRef: string;
  details?: Record<string, unknown>;
}): number {
  const available = Array.isArray(opts.details?.available)
    ? (opts.details!.available as EventNotFoundItem[])
    : [];

  if (opts.asJson) {
    console.log(JSON.stringify({
      ok: false,
      remote: opts.remoteName,
      scope: opts.scope,
      event: opts.eventRef,
      error: 'OPEN_API_EVENT_NOT_FOUND',
      available,
    }, null, 2));
    return 1;
  }

  console.log(`事件「${opts.eventRef}」在 scope=${opts.scope} 里不存在。`);
  console.log(available.length > 0 ? '可挂的未收口事件：' : '当前没有任何未收口事件（可先用 ki_event_create 建一个）。');
  for (const item of available) {
    const id = typeof item.shortId === 'number' ? `#${item.shortId}` : (item.id ?? '?');
    console.log(`  ${id}  ${item.title ?? ''}`);
  }
  if (available.length > 0) {
    if (available.length >= AVAILABLE_CAP) {
      console.log(`（服务端最多回显 ${AVAILABLE_CAP} 条，可能还有更多：ki-client events --scope ${opts.scope} 看全量）`);
    } else {
      console.log('\n改用其中之一的编号重跑，或确认 scope 是否传对。');
    }
  }
  return 1;
}
