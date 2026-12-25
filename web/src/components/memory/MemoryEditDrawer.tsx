/**
 * MemoryEditDrawer —— 新建 / 编辑记忆抽屉（复用 DetailDrawer + Notice）
 *
 * 字段与交互对齐已确认 UI demo：标题（计数）/ 单值锚点（常用词 + 实时前缀）/ 正文（计数）/
 * 关键词 chips（上限与去重提示）/ 关联 wiki 搜索选择（已选含未解析态）/ 底部固定保存栏。
 *
 * 保存时把草稿交回父组件；不关抽屉由父组件在成功后再处理。
 * 字段校验复用 `memoryModel.validateMemoryField`，与假数据层 / 未来后端同一套规则。
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type JSX, type ReactNode } from 'react';
import { DetailDrawer } from '@/components/DetailDrawer';
import { Notice } from '@/components/Notice';
import {
  associationKey,
  filterWikiCandidates,
  hasAssociation,
  MEMORY_DIR_NAME,
  MEMORY_GROUP_KEY,
  MEMORY_LIMITS,
  normalizeKeyword,
  validateMemoryDraft,
  type MemoryAssociation,
  type MemoryDraft,
  type MemoryListView,
} from '@/lib/memoryModel';
import type { WikiCandidate } from '@/api/memoryApi';

export interface MemoryEditDrawerProps {
  /** null = 新建；否则编辑该记忆 */
  memory: MemoryListView | null;
  scope: string;
  /** 当前范围是否视图（新建/编辑只在物理库发起） */
  isView: boolean;
  /** 常用锚点（当前库已有锚点，按数量降序） */
  anchorSuggestions: readonly string[];
  /** 搜索关联 wiki 文档（当前库） */
  onSearchWiki: (query: string) => Promise<WikiCandidate[]>;
  onClose: () => void;
  /** 提交草稿（校验已在抽屉内通过）；父组件负责调接口并关抽屉 / 回详情 */
  onSubmit: (draft: MemoryDraft) => Promise<void>;
}

type FieldKey = 'title' | 'anchor' | 'content' | 'keywords';

export function MemoryEditDrawer(props: MemoryEditDrawerProps): JSX.Element {
  const { memory, scope, isView, anchorSuggestions, onSearchWiki, onClose, onSubmit } = props;
  const isEdit = memory !== null;

  const [title, setTitle] = useState(memory?.title ?? '');
  const [anchor, setAnchor] = useState(memory?.anchor ?? '');
  const [content, setContent] = useState(memory?.content ?? '');
  const [keywords, setKeywords] = useState<string[]>(memory ? [...memory.keywords] : []);
  const [associations, setAssociations] = useState<MemoryAssociation[]>(
    memory ? memory.associations.map((a) => ({ type: 'wiki', target: { ...a.target } })) : [],
  );
  const [kwInput, setKwInput] = useState('');
  const [kwError, setKwError] = useState('');
  const [relInput, setRelInput] = useState('');
  const [relOptions, setRelOptions] = useState<Array<WikiCandidate & { added: boolean }>>([]);
  const [relOpen, setRelOpen] = useState(false);
  const [touched, setTouched] = useState<Partial<Record<FieldKey, boolean>>>({});
  const [submitTried, setSubmitTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const titleRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const kwRef = useRef<HTMLInputElement>(null);
  const relRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    titleRef.current?.focus();
    titleRef.current?.select();
  }, []);

  const draft: MemoryDraft = useMemo(
    () => ({ title, anchor, content, keywords, associations }),
    [title, anchor, content, keywords, associations],
  );

  const errors = validateMemoryDraft(draft, { submitTried, touched });
  const kwFieldError = kwError || errors.keywords || '';

  // 关联搜索（防抖 240ms）
  useEffect(() => {
    if (!relOpen) return undefined;
    let alive = true;
    const timer = window.setTimeout(() => {
      void onSearchWiki(relInput).then((list) => {
        if (!alive) return;
        setRelOptions(filterWikiCandidates(list, relInput, associations));
      }).catch(() => { if (alive) setRelOptions([]); });
    }, 240);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [relInput, relOpen, onSearchWiki, associations]);

  // 关联候选下拉点外部关闭
  useEffect(() => {
    if (!relOpen) return undefined;
    const onDocClick = (e: MouseEvent): void => {
      if (e.target instanceof Element && !e.target.closest('.mem-picker')) setRelOpen(false);
    };
    document.addEventListener('click', onDocClick);
    return () => document.removeEventListener('click', onDocClick);
  }, [relOpen]);

  const addKeyword = (): void => {
    setTouched((t) => ({ ...t, keywords: true }));
    const res = normalizeKeyword(kwInput, keywords);
    if (!res.ok) {
      setKwError(res.error);
      return;
    }
    setKeywords((prev) => [...prev, res.keyword]);
    setKwInput('');
    setKwError('');
    kwRef.current?.focus();
  };

  const addAssociation = (target: WikiCandidate): void => {
    const next: MemoryAssociation = { type: 'wiki', target: { group: target.group, relation: target.relation } };
    if (hasAssociation(associations, next)) return;
    if (associations.length >= MEMORY_LIMITS.relCount) return;
    setAssociations((prev) => [...prev, next]);
    setRelInput('');
    setRelOpen(false);
  };

  // 输入框里还有未回车的关键词草稿：保存时尝试一并纳入（合法才纳入）
  const handleSave = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const pendingKw = kwInput.trim();
    let nextKeywords = keywords;
    if (pendingKw) {
      const res = normalizeKeyword(pendingKw, keywords);
      if (!res.ok) {
        setTouched((t) => ({ ...t, keywords: true }));
        setKwError(res.error);
        // 关键词本身超限不应阻断其它字段的校验展示
        if (res.error) setSubmitTried(true);
      } else {
        nextKeywords = [...keywords, res.keyword];
        setKeywords(nextKeywords);
        setKwInput('');
        setKwError('');
      }
    }
    setSubmitTried(true);
    const finalDraft: MemoryDraft = { ...draft, keywords: nextKeywords };
    if (Object.keys(validateMemoryDraft(finalDraft, { submitTried: true })).length > 0) return;
    if (kwError && !pendingKw) return;
    setBusy(true);
    try {
      await onSubmit(finalDraft);
    } finally {
      setBusy(false);
    }
  };

  const firstErr = errors.title || errors.anchor || errors.content || kwFieldError || errors.associations || '';
  const previewAnchor = anchor.trim();

  const body = (
    <form id="memory-edit-form" className="mem-form-stack" noValidate onSubmit={(e) => { void handleSave(e); }}>
        <Notice tone="info" slim title="保存即写入知识库与记忆独立统计">
          系统会把锚点与关键词写入正文并同步同名 .json（含关联坐标）；新增 / 变更只记录在「记忆」页，<strong>不会进入「分类」页统计</strong>。
        </Notice>

        <section className="ki-detail-sec ki-detail-sec--data">
          <div className="ki-detail-sec__head">
            <span className="ki-detail-sec__mark" aria-hidden />
            <h3 className="ki-detail-sec__title">记忆内容</h3>
            <span className="ki-detail-sec__hint">字段超限拒绝保存，不静默截断</span>
          </div>
          <div className="mem-form-stack">
            {/* 标题 */}
            <div className="gov-field">
              <label className="mem-label-line" htmlFor="mem-title">
                <span className="mem-label">标题 *</span>
                <span className={`mem-count${title.length > MEMORY_LIMITS.title ? ' mem-count--over' : ''}`}>
                  {title.length}/{MEMORY_LIMITS.title}
                </span>
              </label>
              <input
                ref={titleRef}
                id="mem-title"
                className={`gov-input mem-input-full${errors.title ? ' mem-input--error' : ''}`}
                maxLength={160}
                placeholder="例如：套餐续费口径"
                value={title}
                aria-invalid={errors.title ? 'true' : 'false'}
                onChange={(e) => { setTitle(e.target.value); setTouched((t) => ({ ...t, title: true })); }}
              />
              {errors.title ? <span className="gov-error" role="alert">{errors.title}</span> : null}
            </div>

            {/* 锚点 */}
            <div className="gov-field">
              <label className="mem-label-line" htmlFor="mem-anchor">
                <span className="mem-label">记忆锚点 *</span>
                <span className={`mem-count${anchor.length > MEMORY_LIMITS.anchor ? ' mem-count--over' : ''}`}>
                  {anchor.length}/{MEMORY_LIMITS.anchor}
                </span>
              </label>
              <input
                ref={anchorRef}
                id="mem-anchor"
                className={`gov-input mem-input-full${errors.anchor ? ' mem-input--error' : ''}`}
                maxLength={80}
                placeholder="例如：处理套餐（表示该记忆归属的功能域）"
                value={anchor}
                aria-invalid={errors.anchor ? 'true' : 'false'}
                onChange={(e) => { setAnchor(e.target.value); setTouched((t) => ({ ...t, anchor: true })); }}
              />
              {anchorSuggestions.length > 0 ? (
                <div className="mem-suggest">
                  <span>常用锚点：</span>
                  {anchorSuggestions.slice(0, 6).map((a) => (
                    <button key={a} type="button" onClick={() => { setAnchor(a); setTouched((t) => ({ ...t, anchor: true })); anchorRef.current?.focus(); }}>
                      {a}
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="mem-live-preview">
                {previewAnchor
                  ? `正文首段预览：【${previewAnchor}】${content.trim().slice(0, 46) || '（正文内容）'}${content.length > 46 ? '…' : ''}`
                  : '正文首段预览：（请先填写上方「记忆锚点」）'}
              </div>
              <span className="gov-hint">每条记忆仅 1 个锚点；不可含「】」或换行。搜锚点词可文本命中，下拉锚点筛选走结构化精确过滤。</span>
              {errors.anchor ? <span className="gov-error" role="alert">{errors.anchor}</span> : null}
            </div>

            {/* 正文 */}
            <div className="gov-field">
              <label className="mem-label-line" htmlFor="mem-content">
                <span className="mem-label">记忆正文 *</span>
                <span className={`mem-count${content.length > MEMORY_LIMITS.content ? ' mem-count--over' : ''}`}>
                  {content.length}/{MEMORY_LIMITS.content}
                </span>
              </label>
              <textarea
                ref={contentRef}
                id="mem-content"
                className={`gov-input mem-input-full${errors.content ? ' mem-input--error' : ''}`}
                placeholder="写下精炼、可复用的结论或约束（2000 字以内）"
                value={content}
                aria-invalid={errors.content ? 'true' : 'false'}
                onChange={(e) => { setContent(e.target.value); setTouched((t) => ({ ...t, content: true })); }}
              />
              <div className="mem-field-foot">
                <span className="gov-hint">字数只统计正文本身，不含系统拼接的 # 标题、【锚点】前缀与关键词行。</span>
              </div>
              {errors.content ? <span className="gov-error" role="alert">{errors.content}</span> : null}
            </div>

            {/* 关键词 */}
            <div className="gov-field">
              <div className="mem-label-line">
                <label className="mem-label" htmlFor="mem-kw">关键词（选填，最多 {MEMORY_LIMITS.kwCount} 个）</label>
                <span className="mem-count">已添加 {keywords.length}/{MEMORY_LIMITS.kwCount}</span>
              </div>
              <div className="mem-kw-row">
                <input
                  ref={kwRef}
                  id="mem-kw"
                  className="gov-input"
                  placeholder={`输入关键词后按回车添加（单个 ≤${MEMORY_LIMITS.kwLen} 字）`}
                  value={kwInput}
                  onChange={(e) => { setKwInput(e.target.value); if (kwError) setKwError(''); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addKeyword();
                    }
                  }}
                />
                <button type="button" className="gov-btn" onClick={addKeyword}>添加</button>
              </div>
              {keywords.length > 0 ? (
                <div className="mem-chips-box">
                  {keywords.map((k, idx) => (
                    <span key={k} className="mem-chip">
                      <span>{k}</span>
                      <button
                        type="button"
                        aria-label={`移除关键词 ${k}`}
                        onClick={() => {
                          setKeywords((prev) => prev.filter((_, i) => i !== idx));
                          setKwError('');
                        }}
                      >×</button>
                    </span>
                  ))}
                </div>
              ) : null}
              <span className="gov-hint">去首尾空白、忽略大小写去重；写入结构化元数据与正文关键词行，不作为普通标签污染全局标签库。</span>
              {kwFieldError ? <span className="gov-error" role="alert">{kwFieldError}</span> : null}
            </div>
          </div>
        </section>

        {/* 关联 wiki */}
        <section className="ki-detail-sec ki-detail-sec--meta">
          <div className="ki-detail-sec__head">
            <span className="ki-detail-sec__mark" aria-hidden />
            <h3 className="ki-detail-sec__title">关联 wiki 文档</h3>
            <span className="ki-detail-sec__hint">已选 {associations.length}/{MEMORY_LIMITS.relCount}</span>
          </div>
          <div className="mem-form-stack">
            <div className="mem-picker">
              <input
                ref={relRef}
                className="gov-input mem-input-full"
                autoComplete="off"
                aria-label="搜索要关联的 wiki 文档"
                placeholder="搜索标题或 Group（如「退款」「支付」）添加关联…"
                value={relInput}
                onChange={(e) => { setRelInput(e.target.value); setRelOpen(true); }}
                onFocus={(e) => { setRelInput(e.target.value); setRelOpen(true); }}
              />
              {relOpen ? (
                <div className="mem-picker__pop">
                  {relOptions.length > 0 ? relOptions.map((opt) => (
                    <button
                      key={`${opt.group}\u0000${opt.relation}`}
                      type="button"
                      className="mem-picker__opt"
                      disabled={opt.added}
                      onClick={() => addAssociation(opt)}
                    >
                      <span>{opt.group} / {opt.relation}</span>
                      <span>{opt.added ? '已添加' : '+ 添加'}</span>
                    </button>
                  )) : <div className="mem-picker__empty">未找到匹配的库内文档</div>}
                </div>
              ) : null}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <span className="gov-hint">关联按 <code>group + relation</code> 坐标存储，跨环境导入后仍可解析。</span>
            </div>
            {associations.length > 0 ? (
              <div className="mem-rel-list">
                {associations.map((a, idx) => {
                  const resolved = memory ? memory.associations.find((x) => associationKey(x) === associationKey(a))?.resolved !== false : true;
                  return (
                    <div key={associationKey(a)} className={`mem-rel-item${resolved ? '' : ' mem-rel-item--unresolved'}`}>
                      <span className="mem-pill mem-pill--tag">wiki</span>
                      <span className="mem-rel-item__path">{a.target.group} / {a.target.relation}</span>
                      {resolved
                        ? <span className="mem-pill mem-pill--ok">已关联</span>
                        : <span className="mem-pill mem-pill--warn">目标未解析</span>}
                      <button
                        type="button"
                        className="gov-btn gov-btn--ghost gov-btn--sm"
                        onClick={() => setAssociations((prev) => prev.filter((_, i) => i !== idx))}
                      >移除</button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="gov-hint" style={{ padding: '4px 2px' }}>暂未选择关联文档，可直接搜索上方输入框添加。</p>
            )}
            {errors.associations ? <span className="gov-error" role="alert">{errors.associations}</span> : null}
          </div>
        </section>
    </form>
  );

  const footer: ReactNode = (
    <footer className="mem-drawer-foot">
      <span className="mem-drawer-foot__err" role="alert">
        {submitTried && firstErr ? '请先修正标红项后再保存（内容不会丢失）' : ''}
      </span>
      <div className="mem-drawer-foot__actions">
        <button type="button" className="gov-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="submit" form="memory-edit-form" className="gov-btn gov-btn--primary" disabled={busy}>
          {busy ? '保存中…' : isEdit ? '保存修改' : '保存记忆'}
        </button>
      </div>
    </footer>
  );

  return (
    <DetailDrawer
      ariaLabel={isEdit ? '编辑记忆' : '新建记忆'}
      title={isEdit ? '编辑记忆' : '新建记忆'}
      status={{ tone: 'running', label: isEdit ? '编辑中' : '新建草稿' }}
      meta={(
        <>
          <span>目标库 {scope}</span>
          <span>落点 {MEMORY_GROUP_KEY}（{MEMORY_DIR_NAME}/）</span>
          {isView ? <span>视图只读，请切到具体知识库</span> : null}
        </>
      )}
      onClose={onClose}
      footer={footer}
    >
      {body}
    </DetailDrawer>
  );
}
