/**
 * MemoryActivityDrawer —— 记忆新增与变更记录抽屉
 *
 * 独立于「分类」页的时间线留痕（需求 REQ-20261224-004）：
 * 顶部按类型筛选（全部 / 新增 / 变更 / 删除），按日分组展示操作类型、标题、锚点、
 * 变更说明、来源与操作人；底部口径说明「为什么分类页看不到这些」。
 */
import { useMemo, useState, type JSX } from 'react';
import { DetailDrawer, DetailSection } from '@/components/DetailDrawer';
import { Notice } from '@/components/Notice';
import {
  formatMemoryClock,
  formatMemoryShortTime,
  groupActivitiesByDay,
  type MemoryActivity,
  type MemoryActivityKind,
} from '@/lib/memoryModel';

type ActivityFilter = 'all' | MemoryActivityKind;

export interface MemoryActivityDrawerProps {
  activities: readonly MemoryActivity[];
  isView: boolean;
  onClose: () => void;
  /** 点时间线标题 → 打开该记忆详情（已删除的不触发） */
  onOpenMemory: (id: string) => void;
}

const KIND_LABEL: Record<MemoryActivityKind, string> = { new: '新增', updated: '变更', deleted: '删除' };
const KIND_PILL: Record<MemoryActivityKind, string> = { new: 'mem-pill--new', updated: 'mem-pill--upd', deleted: 'mem-pill--del' };

export function MemoryActivityDrawer({ activities, isView, onClose, onOpenMemory }: MemoryActivityDrawerProps): JSX.Element {
  const [filter, setFilter] = useState<ActivityFilter>('all');

  const counts = useMemo(() => ({
    all: activities.length,
    new: activities.filter((a) => a.kind === 'new').length,
    updated: activities.filter((a) => a.kind === 'updated').length,
    deleted: activities.filter((a) => a.kind === 'deleted').length,
  }), [activities]);

  const visible = useMemo(
    () => (filter === 'all' ? activities : activities.filter((a) => a.kind === filter)),
    [activities, filter],
  );
  const groups = useMemo(() => groupActivitiesByDay(visible), [visible]);

  const body = (
    <>
      <DetailSection material="data" title="筛选与时间线" hint={`共 ${visible.length} 条`}>
        <div className="gov-toolbar" style={{ marginBottom: 6 }}>
          <div className="gov-seg" role="group" aria-label="按变动类型筛选">
            {([
              ['all', `全部动态 ${counts.all}`],
              ['new', `新增 ${counts.new}`],
              ['updated', `变更 ${counts.updated}`],
              ['deleted', `删除 ${counts.deleted}`],
            ] as Array<[ActivityFilter, string]>).map(([key, label]) => (
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>
            ))}
          </div>
        </div>
        {groups.length === 0 ? (
          <p className="gov-hint" style={{ padding: '24px 0', textAlign: 'center' }}>当前筛选下暂无变动记录</p>
        ) : groups.map((g) => (
          <section key={g.label} className="mem-timeline-group">
            <div className="mem-timeline-group__date">{g.label}</div>
            <ul className="mem-tl-list">
              {g.items.map((a) => (
                <li key={a.id} className={`mem-tl-item mem-tl-item--${a.kind}`}>
                  <div className="mem-tl-item__main">
                    {a.kind !== 'deleted' ? (
                      <button type="button" className="mem-tl-item__title" onClick={() => onOpenMemory(a.memoryId)}>{a.title}</button>
                    ) : (
                      <span className="mem-tl-item__title" style={{ cursor: 'default' }}>{a.title}</span>
                    )}
                    <span className={`mem-pill ${KIND_PILL[a.kind]}`}>{KIND_LABEL[a.kind]}</span>
                    {a.anchor ? <span className="mem-md-anchor" style={{ fontSize: 11, padding: '0 6px' }}>【{a.anchor}】</span> : null}
                  </div>
                  <span className="mem-tl-item__time" title={formatMemoryShortTime(a.time)}>{formatMemoryClock(a.time)}</span>
                  <p className="mem-tl-item__detail">{a.text}</p>
                  <div className="mem-tl-item__meta">
                    <span>来源：{a.via}</span>
                    <span>操作人：{a.actor}</span>
                    <span>库：{a.scope}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </DetailSection>

      <div style={{ marginTop: 16 }}>
        <Notice tone="info" title="为什么「分类」页看不到这些新增和变更？">
          分类页的列表、计数、时间窗统计与侧栏红点都排除内置记忆分组 <code>__memory__</code>；
          同一批变动统一记入「记忆」页的统计卡与这里的变动记录{isView ? '（当前为视图，聚合多个成员库的留痕）' : ''}。
        </Notice>
      </div>
    </>
  );

  return (
    <DetailDrawer
      ariaLabel="记忆变动记录"
      title="记忆新增与变更记录"
      status={{ tone: 'running', label: '仅记忆域' }}
      meta={(
        <>
          <span>独立于「分类」页统计</span>
          <span>记录新增 / 变更 / 删除 / 导入</span>
        </>
      )}
      onClose={onClose}
      dataAttributes={{ 'data-memory-activity-drawer': 'true' }}
    >
      {body}
    </DetailDrawer>
  );
}
