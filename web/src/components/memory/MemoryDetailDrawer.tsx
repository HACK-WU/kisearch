/**
 * MemoryDetailDrawer —— 记忆详情抽屉（复用 DetailDrawer / DetailSection / Notice）
 *
 * 结构对齐已确认 UI demo（70vw 宽，与数据源详情同宽）：
 *   内容区（正文预览 / 落盘可看三种文本：.md / .json / 原始正文？按 demo 是「正文预览 / 落盘 .md」）
 *   → 锚点、关键词与存储标识 → 关联 wiki 文档 → 单条变动留痕 → 固定底栏（编辑 / 删除）。
 */
import { useMemo, useState, type JSX, type ReactNode } from 'react';
import { DetailDrawer, DetailSection } from '@/components/DetailDrawer';
import { Notice } from '@/components/Notice';
import { Icon } from '@/components/icons';
import {
  buildMemoryJson,
  buildMemoryMarkdown,
  formatMemoryShortTime,
  MEMORY_DIR_NAME,
  MEMORY_GROUP_KEY,
  MEMORY_TAG,
  safeMemoryStem,
  type MemoryListView,
} from '@/lib/memoryModel';

export interface MemoryDetailDrawerProps {
  memory: MemoryListView;
  /** 当前是否可写（只读账号 / 视图只读为 false） */
  canWrite: boolean;
  /** 当前范围为视图（跨库只读聚合） */
  isView: boolean;
  onClose: () => void;
  onEdit: (memory: MemoryListView) => void;
  onDelete: (memory: MemoryListView) => void;
  /** 打开关联的 wiki 文档（跳浏览页深链） */
  onOpenWiki?: (group: string, relation: string, scope?: string) => void;
  /** 「查找目标」按钮（未解析关联）：给一句提示即可 */
  onHintUnresolved?: (group: string, relation: string) => void;
}

type ContentMode = 'preview' | 'md' | 'json';

function formatFull(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function MemoryDetailDrawer(props: MemoryDetailDrawerProps): JSX.Element {
  const { memory: m, canWrite, isView, onClose, onEdit, onDelete, onOpenWiki, onHintUnresolved } = props;
  const [mode, setMode] = useState<ContentMode>('preview');

  const mdText = useMemo(() => buildMemoryMarkdown(m), [m]);
  const jsonText = useMemo(() => buildMemoryJson(m), [m]);
  const stem = useMemo(() => safeMemoryStem(m), [m]);

  const body = (
    <>
      {m.unresolved > 0 ? (
        <Notice tone="warn" title={`${m.unresolved} 个关联 wiki 目标未解析`}>
          关联记录按稳定坐标（group + relation）保存在同名 .json 中，不会因目标缺失而丢弃；目标文档导入后重跑导入或编辑保存可恢复解析。
        </Notice>
      ) : null}

      <DetailSection
        material="data"
        title="记忆内容"
        hint={m.source}
        actions={(
          <div className="gov-seg gov-seg--vis" role="group" aria-label="内容展示方式">
            <button type="button" aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}>正文预览</button>
            <button type="button" aria-pressed={mode === 'md'} onClick={() => setMode('md')}>落盘 .md</button>
            <button type="button" aria-pressed={mode === 'json'} onClick={() => setMode('json')}>.json</button>
          </div>
        )}
      >
        {mode === 'preview' ? (
          <>
            <div className="mem-md-card">
              <h4>{m.title}</h4>
              <p className="mem-md-body">
                {m.anchor ? <span className="mem-md-anchor">【{m.anchor}】</span> : null}
                {m.content}
              </p>
              {m.keywords.length > 0 ? (
                <div className="mem-md-kws">
                  <span>关键词</span>
                  {m.keywords.map((k) => <span key={k} className="mem-kw">{k}</span>)}
                </div>
              ) : null}
            </div>
            <p className="mem-caption">正文预览已将锚点与关键词结构化展示；「落盘 .md」显示写入知识库与导出目录的完整正文。</p>
          </>
        ) : mode === 'md' ? (
          <>
            <div className="mem-code-head">
              <span>{MEMORY_DIR_NAME}/{stem}.md</span>
              <span>同名 .json 承载 id / 锚点 / 关键词 / 关联</span>
            </div>
            <pre className="mem-code" tabIndex={0}>{mdText}</pre>
          </>
        ) : (
          <>
            <div className="mem-code-head">
              <span>{MEMORY_DIR_NAME}/{stem}.json</span>
              <span>associations 为稳定坐标</span>
            </div>
            <pre className="mem-code" tabIndex={0}>{jsonText}</pre>
          </>
        )}
      </DetailSection>

      <DetailSection material="meta" title="锚点、关键词与存储标识" hint="单记忆单锚点">
        <div className="mem-kv-grid">
          <div className="mem-kv">
            <div className="mem-kv__label">记忆锚点（唯一）</div>
            <div className="mem-kv__val">
              {m.anchor ? <span className="mem-md-anchor">【{m.anchor}】</span> : <span className="gov-hint">未设置</span>}
            </div>
          </div>
          <div className="mem-kv">
            <div className="mem-kv__label">关键词（{m.keywords.length}/10）</div>
            <div className="mem-kv__val">
              {m.keywords.length > 0
                ? m.keywords.map((k) => <span key={k} className="mem-kw">{k}</span>)
                : <span className="gov-hint">无</span>}
            </div>
          </div>
          <div className="mem-kv">
            <div className="mem-kv__label">内置专属标签（只读）</div>
            <div className="mem-kv__val"><span className="mem-pill mem-pill--tag">{MEMORY_TAG}</span></div>
          </div>
          <div className="mem-kv">
            <div className="mem-kv__label">存储位置</div>
            <div className="mem-kv__val mem-mono">{m.scope} / {MEMORY_GROUP_KEY}（{MEMORY_DIR_NAME}/）</div>
          </div>
          <div className="mem-kv">
            <div className="mem-kv__label">唯一记忆 ID（关联主键）</div>
            <div className="mem-kv__val mem-mono">{m.id}</div>
          </div>
          <div className="mem-kv">
            <div className="mem-kv__label">生命周期</div>
            <div className="mem-kv__val">长期保留（不参与临时到期清理）</div>
          </div>
        </div>
      </DetailSection>

      <DetailSection material="meta" title="关联 wiki 文档" hint={`${m.associationTotal} 条关联`}>
        {m.associations.length > 0 ? (
          <div className="mem-rel-list">
            {m.associations.map((a) => {
              const path = `${a.target.group} / ${a.target.relation}`;
              return (
                <div key={path} className={`mem-rel-item${a.resolved ? '' : ' mem-rel-item--unresolved'}`}>
                  <span className="mem-rel-item__icon"><Icon name="file" /></span>
                  <span className="mem-rel-item__path" title={path}>{path}</span>
                  {a.resolved
                    ? <span className="mem-pill mem-pill--ok">已关联</span>
                    : <span className="mem-pill mem-pill--warn">目标未解析</span>}
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm gov-btn--ghost"
                    onClick={() => {
                      if (a.resolved) onOpenWiki?.(a.target.group, a.target.relation, a.target.scope);
                      else onHintUnresolved?.(a.target.group, a.target.relation);
                    }}
                  >
                    {a.resolved ? '打开' : '查找目标'}
                  </button>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="gov-hint">尚未关联 wiki 文档，可在编辑抽屉中搜索当前库的文档并添加关联。</p>
        )}
      </DetailSection>

      <DetailSection material="meta" title="该记忆的变动留痕" hint={`${m.history.length} 条`}>
        {m.history.length > 0 ? (
          <ul className="mem-tl-list">
            {m.history.map((h) => (
              <li key={h.id} className={`mem-tl-item mem-tl-item--${h.kind === 'deleted' ? 'deleted' : h.kind}`}>
                <div className="mem-tl-item__main">
                  <span className={`mem-pill mem-pill--${h.kind === 'new' ? 'new' : h.kind === 'deleted' ? 'del' : 'upd'}`}>
                    {h.kind === 'new' ? '新增' : h.kind === 'deleted' ? '删除' : '变更'}
                  </span>
                </div>
                <span className="mem-tl-item__time">{formatMemoryShortTime(h.time)}</span>
                <p className="mem-tl-item__detail">{h.text}</p>
                <div className="mem-tl-item__meta">
                  <span>{h.via}</span>
                  <span>操作人 {h.actor}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="gov-hint">暂无留痕记录。</p>
        )}
      </DetailSection>
    </>
  );

  const footer: ReactNode = (
    <footer className="mem-drawer-foot">
      <span className="gov-hint">
        创建于 {formatFull(m.createdAt)} · 更新于 {formatFull(m.updatedAt)}
      </span>
      <div className="mem-drawer-foot__actions">
        <button
          type="button"
          className="gov-btn gov-btn--primary"
          disabled={!canWrite}
          title={canWrite ? '编辑记忆' : isView ? '切换为只读聚合，请切到具体知识库后再编辑' : '当前账号为只读'}
          onClick={() => onEdit(m)}
        >
          编辑
        </button>
        <button
          type="button"
          className="gov-btn gov-btn--danger-ghost"
          disabled={!canWrite}
          title={canWrite ? '删除记忆' : '只读状态下不可删除'}
          onClick={() => onDelete(m)}
        >
          删除
        </button>
      </div>
    </footer>
  );

  return (
    <DetailDrawer
      ariaLabel="记忆详情"
      title={m.title}
      status={{ tone: 'succeeded', label: '长期保留' }}
      meta={(
        <>
          <span>id <code>{m.id}</code></span>
          <span>所属库 {m.scope}</span>
        </>
      )}
      onClose={onClose}
      footer={footer}
    >
      {body}
    </DetailDrawer>
  );
}

