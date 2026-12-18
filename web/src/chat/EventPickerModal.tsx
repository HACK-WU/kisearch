/**
 * EventPickerModal —— AI 对话「引用事件」选择器（REQ-20261217-003 · S-04）
 *
 * 交互与 `DocPickerModal` 的壳同口径（`gov-modal-*` 样式类，不另造弹窗样式）：
 *   · 顶部搜索框（`#编号 / 标题`，防抖 250ms 调 `listEvents(scope, { status:'all', q, limit:50 })`）；
 *   · 列表行显示 `#shortId 标题`、类型名、阶段名、`已关闭（只读）` 标记、视图下的来源库；
 *   · 多选最多 `CHAT_EVENT_REF_MAX_COUNT` 条；总数与文档引用共用 `CHAT_REF_MAX_COUNT`；
 *   · 底部「已选事件 N / 2」与 `[取消] [加入引用]`。
 *
 * ⚠️ 只做选择，不写 store（`onAdd` 回传，由 ChatPanel 走 `checkEventRefAdd` 守卫）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listEvents, type EventView } from '@/api/governanceApi';
import { CHAT_EVENT_REF_MAX_COUNT, CHAT_REF_MAX_COUNT, type ChatEventRef, type ChatRef } from '@/api/chatContract';

export interface EventPickerModalProps {
  /** 当前顶栏 scope（可为视图名） */
  scope: string;
  /** 已加入的文档引用（用于计数：合计 ≤ CHAT_REF_MAX_COUNT） */
  currentRefs: readonly ChatRef[];
  /** 已加入的事件引用（用于计数与去重） */
  currentEventRefs: readonly ChatEventRef[];
  onAdd: (events: ChatEventRef[]) => void;
  onClose: () => void;
}

function eventKey(e: { scope?: string; id?: string; eventId?: string }): string {
  return `${e.scope ?? ''}\u0000${e.id ?? e.eventId ?? ''}`;
}

export function EventPickerModal(props: EventPickerModalProps): JSX.Element {
  const { scope, currentRefs, currentEventRefs, onAdd, onClose } = props;
  const [q, setQ] = useState('');
  const [events, setEvents] = useState<EventView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const seqRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const totalCount = currentRefs.length + currentEventRefs.length;
  const remainingSlots = Math.max(0, CHAT_REF_MAX_COUNT - totalCount);
  const remainingEventSlots = Math.max(0, CHAT_EVENT_REF_MAX_COUNT - currentEventRefs.length);
  const maxPickable = Math.min(remainingSlots, remainingEventSlots);

  const load = useCallback(async (keyword: string): Promise<void> => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await listEvents(scope, {
        status: 'all',
        ...(keyword.trim() ? { q: keyword.trim() } : {}),
        limit: 50,
      });
      if (seq !== seqRef.current) return;
      setEvents(res.events ?? []);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setEvents([]);
      setError(err instanceof Error ? err.message : '事件列表加载失败');
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [scope]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(q); }, q.trim() ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [q, load]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: 0 });
  }, [events]);

  // 搜索结果换了一批 → 剪掉不在当前列表里的已选键：否则底部计数 / 上限 / 确认按钮
  // 会被不可见的旧键卡住（用户看不到也取消不了，只能关闭重开）
  useEffect(() => {
    setPicked((prev) => {
      if (prev.length === 0) return prev;
      const visible = new Set(events.map((e) => eventKey(e)));
      const next = prev.filter((k) => visible.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [events]);

  const existingKeys = useMemo(() => new Set(currentEventRefs.map((r) => eventKey(r))), [currentEventRefs]);

  const toggle = (key: string): void => {
    setPicked((prev) => {
      if (prev.includes(key)) return prev.filter((k) => k !== key);
      if (prev.length >= maxPickable) return prev;
      return [...prev, key];
    });
  };

  const pickedEvents: ChatEventRef[] = events
    .filter((e) => picked.includes(eventKey(e)))
    .map((e) => ({
      scope: e.scope ?? scope,
      eventId: e.id,
      shortId: `#${e.shortId}`,
      title: e.title,
    }));

  const confirm = (): void => {
    if (pickedEvents.length === 0) return;
    onAdd(pickedEvents);
    onClose();
  };

  const disabledAll = maxPickable <= 0;

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="gov-modal" role="dialog" aria-label="选择事件">
        <div className="gov-modal__head gov-modal__head--stack">
          <div className="gov-modal__title">选择事件</div>
          <div className="gov-hint">按 #编号 或标题搜索当前库（视图下含成员库）的事件；一次最多引用 {CHAT_EVENT_REF_MAX_COUNT} 个事件，并与文档引用合计不超过 {CHAT_REF_MAX_COUNT} 条</div>
        </div>
        <div className="gov-modal__body">
          <input
            className="gov-input"
            type="search"
            placeholder="搜索：#编号 / 标题"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoFocus
          />
          <div ref={listRef} className="gov-cand-list gov-cand-list--doc-picker">
            {error ? (
              <div className="gov-hint">
                {error}{' '}
                <button type="button" className="gov-btn gov-btn--sm" onClick={() => void load(q)}>重试</button>
              </div>
            ) : loading ? (
              <div className="gov-hint">加载中…</div>
            ) : events.length === 0 ? (
              <div className="gov-hint">{q.trim() ? `没有匹配「${q.trim()}」的事件` : '当前库暂无事件'}</div>
            ) : (
              events.map((e) => {
                const key = eventKey(e);
                const already = existingKeys.has(key);
                const selected = picked.includes(key);
                const atMax = !selected && picked.length >= maxPickable;
                const disabled = already || atMax;
                return (
                  <label key={key} className="gov-cand" data-added={disabled ? '' : undefined}>
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={already || selected}
                      onChange={() => toggle(key)}
                    />
                    <span>
                      <span className="gov-cand__name">#{e.shortId} {e.title}</span>
                      <span className="gov-cand__meta">
                        {e.typeName ? `${e.typeName} · ` : ''}
                        {e.stage?.name ?? '未知阶段'}
                        {e.closedAt !== null ? ' · 已关闭（只读）' : ''}
                        {e.scope && e.scope !== scope ? ` · 来源库 ${e.scope}` : ''}
                        {already ? ' · 已引用' : ''}
                      </span>
                    </span>
                  </label>
                );
              })
            )}
          </div>
        </div>
        <div className="gov-modal__foot">
          <span className="gov-hint">
            已选事件 {picked.length} / {maxPickable}（文档已引用 {currentRefs.length} 条，合计上限 {CHAT_REF_MAX_COUNT}）
            {disabledAll ? ' · 已达引用上限，请先移除已有引用' : ''}
          </span>
          <button className="gov-btn gov-btn--sm" onClick={onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={pickedEvents.length === 0 || pickedEvents.length > maxPickable}
            onClick={confirm}
          >
            加入引用
          </button>
        </div>
      </div>
    </div>
  );
}
