/**
 * WritePage.tsx —— 知识写入（关系写入 sync-relation）
 *
 * scope 必选（default 兜底，顶栏全局选择）
 * 关系写入：ki_sync_relation（group + relation + module_info + vector）
 *   → 写 relations-cache（Group 树）+ local KB + 可选向量层（内容 / 关系 / 路径向量）
 */

import { useEffect, useRef, useState } from 'react';
import { useScopeValue } from '@/lib/scopeContext';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { WRITE_TAB_PATH } from '@/lib/writeTabs';
import { kiSyncRelation } from '@/api/mcpClient';
import { fetchTags } from '@/api/httpApi';
import { MarkdownPreview } from '@/components/MarkdownPreview';
import { GroupPathSelect } from '@/components/GroupPathSelect';
import { ScopePathSelect } from '@/components/ScopePathSelect';
import { WriteTabs } from '@/components/WriteTabs';
import { groupError, relationError, scopeError, tagError } from '@/lib/validators';
import { resolveWriteGroup } from '@/lib/writeGroup';
import { ROOT_GROUP_KEY } from '@/lib/rootGroup';
import { humanizeHealthError, useScopeReadonly, useScopeReadonlyReason, useVectorAvailability, vectorAvailabilityHint, useWritableScope } from '@/lib/hooks';
import { Notice } from '@/components/Notice';
import { SCOPE_READONLY_BLOCKED_HINT, scopeReadonlyNotice } from '@/lib/scopeReadonly';

export function WritePage(): JSX.Element {
  /**
   * 顶栏值可能是**视图名**（REQ-20261104-003）。三个写类页面一律不认视图：
   * 视图不是知识库，写路径会 fail-loud。这里把视图名归一成空串，
   * 让「当前 scope」标记与 Group 下拉都退回「未选择」状态 —— 绝不把视图名发进任何请求。
   *
   * ★ 写目标本身来自页面内 `scope` 状态（ScopePathSelect 选择并确认），不受影响。
   */
  const topScope = useScopeValue();
  const currentScope = useWritableScope() ?? '';
  /** 顶栏停在视图上：写页没有落点，需要显式提示（而不是让用户点保存后才看到后端报错） */
  const topbarIsView = currentScope === '' && topScope !== '';
  const queryClient = useQueryClient();
  const [scope, setScope] = useState('');
  const [scopeConfirmed, setScopeConfirmed] = useState(false);
  /** 只读 scope（REQ-20261029-001）：表单仍可填写（不遮罩），仅保存不可用 */
  const scopeReadonly = useScopeReadonly(scopeConfirmed ? scope : undefined);
  const scopeReadonlyReason = useScopeReadonlyReason(scopeConfirmed ? scope : undefined);
  /** 「新建 Scope」模式下未回车确认的草稿；非空且与已确认 scope 不同 → 禁止静默写到旧 scope */
  const [scopeDraft, setScopeDraft] = useState('');
  /**
   * 合并页（REQ-20261116-002）：本页改为首次进入后**常驻**（切 tab 不卸载，否则正文草稿会丢），
   * 于是"离开再回来"不再自动清空目标。这里显式补上「每次保存前重新确认目标」的既有约束：
   * 每次进入写入 tab 都把确认态抹掉（正文与 Group 保留），避免"上次确认过的库 + 残留草稿"
   * 被一路点保存直接写进错误的库。
   */
  const location = useLocation();
  const onWriteTab = location.pathname === WRITE_TAB_PATH.write;
  const wasOnWriteTab = useRef(onWriteTab);
  useEffect(() => {
    const was = wasOnWriteTab.current;
    wasOnWriteTab.current = onWriteTab;
    if (!onWriteTab || was) return;
    setScopeConfirmed(false);
  }, [onWriteTab]);
  const [preview, setPreview] = useState(false);
  const [vector, setVector] = useState(true);
  /**
   * 向量能力可用性（windows 4e9d624 的能力，合并 66c3c19 时随 hooks.ts 丢失，2026-10-29 接回）：
   * 不可用时开关置灰，且**提交值**钳为 false（写 FTS-only 全文索引）—— 只置灰不改值会"能点但必失败"。
   * ★ 用派生值而非 effect 强改 state：探测恢复后用户原选择仍然在（不会被永久抹成 false）。
   */
  const vectorAvailability = useVectorAvailability();
  const vectorAvailable = vectorAvailability.status === 'available';
  const effectiveVector = vector && vectorAvailable;

  // relation 表单
  const [group, setGroup] = useState('');
  const [relation, setRelation] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [selectedTags, setSelectedTags] = useState<string[]>([]);

  // tag 选择器状态
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [tagInputErr, setTagInputErr] = useState<string | null>(null);
  const [tagOpen, setTagOpen] = useState(false);
  const tagRef = useRef<HTMLDivElement>(null);

  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [savedTarget, setSavedTarget] = useState<{ scope: string; group: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 本次报错指向的字段：用于在错误块里给「去填写」按钮（null = 与具体字段无关，如后端异常） */
  const [errorField, setErrorField] = useState<'relation' | 'body' | null>(null);
  const relationRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  /**
   * 知识服务整体不可达（fetch 层失败）：保存、Scope 列表、向量探测会同时失败。
   * ★ 与"向量能力不可用"分开呈现：连不上服务时不要把它说成所选/新建 Scope 的向量问题
   *   （2026-12-11 用户报：新建 Scope 后仍提示"无法确定向量可用性"）。
   * ★ `useHealth` 60s staleTime + retry:false，恢复后失败态不会自己消失，故给显式重探。
   */
  const serviceUnreachable = vectorAvailability.serviceUnreachable === true;
  const retryConnection = (): void => {
    setError(null);
    void queryClient.invalidateQueries({ queryKey: ['health'] });
    void queryClient.invalidateQueries({ queryKey: ['scopeList'] });
  };

  /**
   * Group 允许留空：落点由 `resolveWriteGroup` 统一推导（留空 → 根），
   * 与 `ki import` 的根目录口径一致。推导规则与后端保持一致，见 `@/lib/writeGroup`。
   */
  const { group: targetGroup, fellBack: groupFellBack } = resolveWriteGroup(group, scope);

  // 实时校验 group / relation（空字符串时不报错，避免初次进入显示错误）
  const groupErr = group.trim() ? groupError(group) : null;
  const relationErr = relation.trim() ? relationError(relation) : null;
  const scopeErr = scopeConfirmed && scope.trim() ? scopeError(scope) : null;
  /** 必填但界面上此前没有任何标识的字段（正文），纳入阻塞判断才能"点保存前就提示" */
  const missingRelation = !relation.trim();
  const missingBody = !markdown.trim();
  /**
   * 保存被阻塞的原因：按钮保持可点（点击后由 submit() 给出具体错误），
   * 同时把原因写在按钮旁——否则按钮灰着，用户不知道卡在哪。
   */
  /** 新建 Scope 草稿未确认（且与已确认目标不同）——先提示回车确认，避免写到旧 scope */
  const pendingScope = scopeDraft.trim();
  const scopeDraftDirty = pendingScope.length > 0 && pendingScope !== scope;
  const saveBlockedReason = scopeReadonly
    ? SCOPE_READONLY_BLOCKED_HINT
    : scopeDraftDirty
      ? `「${pendingScope}」还没确认，请按回车确认新建的 Scope`
      : !scopeConfirmed
      ? '请先在上方确认目标 Scope'
      : scopeErr
        ? scopeErr
        : missingRelation
          ? '文档名称（Relation）还没填'
          : missingBody
            ? '正文还没写（必填）'
            : groupErr || relationErr
              ? '请先修正标红的字段'
              : null;

  /** 滚到并聚焦缺失字段（窄屏下正文卡常在首屏之外，仅报文字用户找不到） */
  const focusField = (field: 'relation' | 'body'): void => {
    const el = field === 'body' ? bodyRef.current : relationRef.current;
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.focus({ preventScroll: true });
  };

  // 点击外部关闭 tag combobox
  useEffect(() => {
    const onDocClick = (e: MouseEvent): void => {
      if (tagRef.current && !tagRef.current.contains(e.target as Node)) setTagOpen(false);
    };
    document.addEventListener('click', onDocClick);
    return () => document.removeEventListener('click', onDocClick);
  }, []);

  // 加载可用 tag 列表
  useEffect(() => {
    let cancelled = false;
    if (!scope) {
      setAvailableTags([]);
      return () => { cancelled = true; };
    }
    fetchTags(scope).then((res) => {
      if (!cancelled && res.ok) setAvailableTags(res.tags.map((t) => t.tag));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [scope]);

  const submit = async (): Promise<void> => {
    setError(null);
    setErrorField(null);
    setResult(null);
    setSavedTarget(null);
    if (!scopeConfirmed) {
      setError('请先明确选择本次写入目标 Scope');
      return;
    }
    if (scopeErr) {
      setError(scopeErr);
      return;
    }
    // 逐字段报错：此前三者合并成一句「Group、Relation、Module Info 均不能为空」，
    // 用户填了 Group/Relation 时无法判断缺的是正文（本次 debug 的直接起因）。
    if (!relation.trim()) {
      setError('请填写文档名称（Relation）');
      setErrorField('relation');
      focusField('relation');
      return;
    }
    if (!markdown.trim()) {
      setError('请填写正文（Module Info）——「正文」框里还没有内容，正文为必填项');
      setErrorField('body');
      focusField('body');
      return;
    }
    // 字符格式校验（与后端 isUnsafeRelationName / resolveGroupPath 对齐）；Group 留空合法
    const gErr = group.trim() ? groupError(group) : null;
    const rErr = relationError(relation);
    if (gErr || rErr) {
      setError(gErr || rErr);
      setErrorField(gErr ? null : 'relation');
      if (!gErr) focusField('relation');
      return;
    }
    setSubmitting(true);
    try {
      const target = { scope, group: targetGroup };
      /**
       * ★ 必须消费返回值（2026-12-11）：`kiSyncRelation` 对 `{ok:false}` 已改为抛错，
       *   但「成功但降级」（内容进了 KB、向量没写成）仍以 ok:true 返回 —— 回执里要如实说明，
       *   否则用户以为语义检索也能命中。
       */
      const stored = await kiSyncRelation({ scope: target.scope, group: target.group, relation: relation.trim(), content: markdown, vector: effectiveVector, tags: selectedTags });
      void queryClient.invalidateQueries({ queryKey: ['scopeList'] });
      void queryClient.invalidateQueries({ queryKey: ['docList', target.scope] });
      void queryClient.invalidateQueries({ queryKey: ['fullTextSearch', target.scope] });
      void fetchTags(target.scope).then((res) => {
        if (res.ok) setAvailableTags(res.tags.map((tag) => tag.tag));
      }).catch(() => {});
      setResult(
        `写入成功${groupFellBack ? '（Group 留空 → 写入根目录）' : ''}` +
        `${effectiveVector ? '' : '（未向量化）'}${selectedTags.length > 0 ? `（标签：${selectedTags.join(', ')}）` : ''}` +
        `${effectiveVector && stored.vectorStored === false
          ? `（向量未写入：${String(stored.vectorReason ?? '原因未返回')}；KB 已写入，可按 Group/Relation 浏览）`
          : ''}`,
      );
      /**
       * 回执链接用**真实存储键**（根 = `__root__`），与提交给后端的空串分开：
       * 提交空串是后端「留空 → 根」的协议，浏览页定位需要的是 group 键本身。
       */
      setSavedTarget({ scope: target.scope, group: groupFellBack ? ROOT_GROUP_KEY : target.group });
      setScopeConfirmed(false);
      setGroup('');
      setRelation('');
      setMarkdown('');
      setSelectedTags([]);
      setTagInput('');
      setTagInputErr(null);
      setPreview(false);
    } catch (e) {
      const message = (e as Error).message;
      /**
       * 只读 409 降级（REQ-20261029-001 验收 12）：写入走 MCP 工具，错误以文本返回，
       * 故按 `SCOPE_READONLY` / 「为只读」关键字识别 —— 命中即刷新 scope 列表，
       * 让按钮与提示条立刻切到只读态（前端列表可能 stale 30s）。
       */
      if (message.includes('SCOPE_READONLY') || message.includes('为只读')) {
        void queryClient.invalidateQueries({ queryKey: ['scopeList'] });
        setError(`${SCOPE_READONLY_BLOCKED_HINT}（已刷新该库状态）`);
      } else {
        // 浏览器网络层黑话（Failed to fetch）换成可行动人话；业务错误原样透出。
        setError(humanizeHealthError(message));
      }
      setErrorField(null);
      /**
       * ★ 失败后**不清**目标确认态（2026-12-11）：本地校验都在 try 之前 return，走到 catch 的是
       *   后端 / 网络失败，目标 Scope 并没有变。清掉会让按钮旁出现「请先在上方确认目标 Scope」
       *   ——用户明明刚确认过；还会让只读 409 的提示条因 `scopeConfirmed=false` 消失、保存键重新可点。
       *   成功路径（上面）仍重置，切 tab / 清空时也照旧重置，保证"每次保存前重新确认"的约束不丢。
       */
    } finally {
      setSubmitting(false);
    }
  };

  const toggleTag = (tag: string): void => {
    setSelectedTags((prev) => prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]);
  };

  const addTagFromInput = (): void => {
    const t = tagInput.trim().toLowerCase();
    if (!t) { setTagInputErr('Tag 不能为空'); return; }
    const err = tagError(t);
    if (err) { setTagInputErr(err); return; }
    if (selectedTags.includes(t)) { setTagInput(''); setTagInputErr(null); return; }
    setSelectedTags((prev) => [...prev, t]);
    setTagInput('');
    setTagInputErr(null);
    setTagOpen(false);
  };

  const removeTag = (tag: string): void => {
    setSelectedTags((prev) => prev.filter((t) => t !== tag));
  };

  const reset = (): void => {
    setScope('');
    setScopeConfirmed(false);
    setGroup('');
    setRelation('');
    setMarkdown('');
    setSelectedTags([]);
    setTagInput('');
    setTagInputErr(null);
    setPreview(false);
    setResult(null);
    setSavedTarget(null);
    setError(null);
    setErrorField(null);
  };

  return (
    <>
      <div className="ki-page-head">
        <div>
          <p>sync-relation · 目标 scope：{scopeConfirmed ? scope : '尚未确认'}</p>
        </div>
      </div>

      {/* 合并页的页级 tab（REQ-20261116-002）；与 ImportPage 共用同一个组件，
          所以两个 tab 的层级、间距、键盘行为不会各演化一份。
          只在**本页可见时**渲染：本页首次进入后常驻，无条件渲染会与导入页各持一份 tab 条
          （重复 id + 键盘焦点被送进隐藏子树）。 */}
      {onWriteTab ? <WriteTabs /> : null}

      {/* 只读 scope（REQ-20261029-001）：表单保持可填（不做只读遮罩），仅保存不可用 */}
      {scopeReadonly && scopeConfirmed && (
        <Notice tone="warn" title="该库为只读">
          {scopeReadonlyNotice(scope, scopeReadonlyReason)}
        </Notice>
      )}

      {/*
        视图是只读聚合，写页没有落点（REQ-20261104-003 §3.4）。
        这里显式打断：否则用户填完表单点保存才看到后端 VIEW_NOT_WRITABLE，
        而顶栏还停在视图上，看不出该怎么改。
      */}
      {topbarIsView && (
        <Notice tone="warn" title="顶栏当前是知识视图">
          视图是只读聚合，不能作为写入目标。请在上方「目标 Scope」里选择一个具体知识库；
          把顶栏切回单个知识库后，本提示会自动消失。
        </Notice>
      )}

      {/*
        服务整体不可达（2026-12-11）：这时保存、Scope 列表与向量探测会一起失败，
        但用户看到的却是「请先确认目标 Scope」「无法确定向量可用性」两句像在挑他毛病的话。
        页级提示把原因摆在最前面，并给一次显式重探（health 60s staleTime、失败不自动重试）。
      */}
      {serviceUnreachable && (
        <Notice tone="warn" title="知识服务未连接">
          保存、Scope 列表与向量探测都会失败；本提示与所选 Scope 无关。
          <div style={{ marginTop: 8 }}>
            <button type="button" className="ki-btn ki-btn--secondary ki-btn--small" onClick={retryConnection}>
              重试连接
            </button>
          </div>
        </Notice>
      )}

      <div className="ki-write-split">
        {/* 左：元数据卡（Scope / Group / 文档名 / Tags / 向量化 / 操作） */}
        <div className="ki-card">
        <div className="ki-card__head">
          <span className="ki-panel-heading">
            <span className="ki-panel-kicker">DOCUMENT</span>
            <span className="ki-card__title">文档信息</span>
          </span>
        </div>
        <div className="ki-card__body">
          <div className="ki-form-group" style={{ marginBottom: 12 }}>
            <ScopePathSelect
              autoConfirmNew
              value={scope}
              confirmed={scopeConfirmed}
              currentScope={currentScope}
              onChange={(value, confirmed) => {
                if (value !== scope) {
                  setGroup('');
                  setAvailableTags([]);
                  setSelectedTags([]);
                }
                setResult(null);
                setSavedTarget(null);
                setError(null);
                setErrorField(null);
                setScope(value.trim());
                setScopeConfirmed(confirmed);
              }}
              placeholder="按名称筛选已有 Scope，如：kafka"
              onDraftChange={setScopeDraft}
              hint="每次保存前都要重新确认目标；切到「新建 Scope」直接输入名称即可，无需再点创建（首次保存成功后才会出现在 Scope 列表）。"
              error={scopeErr}
              disabled={submitting}
            />
          </div>
          <div className="ki-form-row">
            <div className="ki-form-group">
              <label className="ki-form-label">
                Group（文档分组）
                <span className="ki-form-label__opt">可留空</span>
              </label>
              <GroupPathSelect
                scope={scope || currentScope}
                value={group}
                onChange={setGroup}
                placeholder="留空 = 写入「根」目录，或输入路径如：告警系统/告警收敛"
                hint={
                  scopeConfirmed
                    ? `斜杠分隔层级，下拉选择已有 Group 或直接输入新建；留空则写入「根」目录。禁止包含 \\ 和 ..`
                    : '下拉来自当前 Scope；保存前需确认上方目标 Scope。'
                }
                error={groupErr}
              />
            </div>
            <div className="ki-form-group">
              <label className="ki-form-label">
                文档名称（Relation）
                <span className="ki-form-label__req" aria-hidden="true">*</span>
              </label>
              <input
                ref={relationRef}
                className={`ki-form-input${relationErr ? ' ki-form-input--error' : ''}`}
                placeholder="如：告警收敛策略（必填）"
                value={relation}
                onChange={(e) => setRelation(e.target.value)}
                aria-required="true"
                aria-invalid={relationErr ? true : undefined}
              />
              {relationErr ? (
                <div className="ki-form-error">{relationErr}</div>
              ) : (
                <div className="ki-form-hint">同 Group 内唯一；浏览页按此名显示文档。禁止包含 / / \ 和 ..</div>
              )}
            </div>
          </div>
          {/* 自定义标签（可选） */}
          <div className="ki-form-group">
            <label className="ki-form-label">Tags</label>
            {/* combobox：输入框 + 下拉 */}
            <div className="ki-combobox" ref={tagRef} style={{ width: '100%' }}>
              <div className="ki-combobox__input-wrap">
                <input
                  className={`ki-form-input${tagInputErr ? ' ki-form-input--error' : ''}`}
                  style={{ width: '100%', boxSizing: 'border-box' }}
                  placeholder="选择已有 tag 或输入新建，回车确认"
                  value={tagInput}
                  onChange={(e) => { setTagInput(e.target.value); if (tagInputErr) setTagInputErr(null); }}
                  onFocus={() => setTagOpen(true)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); addTagFromInput(); }
                  }}
                  autoComplete="off"
                  aria-invalid={tagInputErr ? true : undefined}
                />
                <button
                  type="button"
                  className={`ki-combobox__toggle${tagOpen ? ' ki-combobox__toggle--open' : ''}`}
                  tabIndex={-1}
                  onClick={(e) => { e.stopPropagation(); setTagOpen((v) => !v); }}
                >
                  {tagOpen ? '▴' : '▾'}
                </button>
              </div>
              {tagOpen && (
                <div className="ki-combobox__panel ki-combobox__panel--open">
                  <div className="ki-combobox__tree" style={{ padding: '6px 8px', maxHeight: 180, overflowY: 'auto' }}>
                    {availableTags.length === 0 && !tagInput ? (
                      <div className="ki-cell-sub" style={{ padding: 6 }}>暂无已有 tag</div>
                    ) : (
                      <>
                        {availableTags
                          .filter((t) => !tagInput || t.includes(tagInput.toLowerCase()))
                          .map((t) => (
                            <span
                              key={t}
                              className={`ki-tag-option${selectedTags.includes(t) ? ' ki-tag-option--selected' : ''}`}
                              onClick={() => toggleTag(t)}
                            >
                              {selectedTags.includes(t) ? '✓ ' : '+ '}{t}
                            </span>
                          ))
                        }
                        {tagInput && !availableTags.some((t) => t === tagInput.toLowerCase()) && !selectedTags.includes(tagInput.toLowerCase()) && (
                          <span className="ki-tag-option" onClick={addTagFromInput} style={{ color: 'var(--ki-color-primary)' }}>
                            ✚ 新建：{tagInput.trim()}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  <div className="ki-combobox__footer">
                    <span className="ki-cell-sub">输入后按回车确认；新建 tag 将自动加入</span>
                  </div>
                </div>
              )}
            </div>
            {/* 已选 tag pills（独立行） */}
            {selectedTags.length > 0 && (
              <div className="ki-tag-pills" style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {selectedTags.map((t) => (
                  <span key={t} className="ki-tag-pill">
                    {t}
                    <span className="ki-tag-pill__x" onClick={() => removeTag(t)}>✕</span>
                  </span>
                ))}
              </div>
            )}
            {tagInputErr ? (
              <div className="ki-form-error">{tagInputErr}</div>
            ) : (
              <div className="ki-form-hint">点击选择已有 tag，或输入新 tag 后回车创建。禁止包含 , / \ 和 ..</div>
            )}
          </div>

          {/* 是否向量化。★ 不可用时置灰并就地说明（windows 4e9d624 的能力，合并 66c3c19 时丢失，
              2026-10-29 接回）；提交值由 effectiveVector 钳制。 */}
          <div className="ki-vec-switch" style={{ marginTop: 12 }}>
            <div className="ki-vec-switch__label">
              <span className="ki-vec-switch__title">向量化</span>
              <span className="ki-vec-switch__desc">写入 dense 向量，可被语义搜索；关闭则写入 FTS-only 全文索引，不调用 embedding</span>
            </div>
            <div
              className={`ki-switch${effectiveVector ? ' ki-switch--on' : ''}${vectorAvailable ? '' : ' ki-switch--disabled'}`}
              role="switch"
              aria-checked={effectiveVector}
              aria-disabled={!vectorAvailable}
              title={vectorAvailable ? undefined : vectorAvailabilityHint(vectorAvailability)}
              onClick={() => {
                if (!vectorAvailable) return;
                setVector((v) => !v);
              }}
            >
              <div className="ki-switch__knob" />
            </div>
          </div>
          {!vectorAvailable && (
            <div className="ki-form-hint ki-vector-status-hint" role="status" aria-live="polite">
              {vectorAvailabilityHint(vectorAvailability)}（本次写入不生成向量）
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 20 }}>
            <button
              className="ki-btn ki-btn--primary"
              onClick={() => void submit()}
              disabled={submitting || scopeReadonly}
              aria-disabled={submitting || scopeReadonly}
              title={saveBlockedReason ?? undefined}
            >
              {submitting ? '保存中…' : '保存'}
            </button>
            <button className="ki-btn ki-btn--secondary" onClick={reset}>
              清空
            </button>
            {/* 成功回执与「请先确认目标」不同屏（2026-12-11）：成功后按设计会重置确认态，
                两条并排会被读成「写入成功但又没选目标」。此时按钮 title 仍带原因。 */}
            {!submitting && saveBlockedReason && !result && (
              <span className="ki-cell-sub" style={{ color: 'var(--ki-color-warning)' }}>
                {saveBlockedReason}
              </span>
            )}
            {result && (
              <span className="ki-cell-sub" style={{ color: 'var(--ki-color-success)' }}>
                ✅ {result}
              </span>
            )}
            {savedTarget && (
              <Link
                className="ki-btn ki-btn--secondary ki-btn--small"
                to={{ pathname: '/browse', search: `?scope=${encodeURIComponent(savedTarget.scope)}&group=${encodeURIComponent(savedTarget.group)}` }}
              >查看写入位置 →</Link>
            )}
          </div>

          {error && (
            <div className="ki-write-error" role="alert">
              <span className="ki-write-error__icon" aria-hidden="true">!</span>
              <div className="ki-write-error__body">
                <strong className="ki-write-error__title">写入失败</strong>
                <p className="ki-write-error__msg">{error}</p>
              </div>
              {errorField && (
                <button
                  type="button"
                  className="ki-btn ki-btn--secondary ki-btn--small"
                  onClick={() => focusField(errorField)}
                >
                  {errorField === 'body' ? '去填写正文' : '去填写文档名称'}
                </button>
              )}
            </div>
          )}
        </div>
        </div>

        {/* 右：正文编辑卡（编辑 / 预览双态）—— 高度跟随左卡（见 ki-write-split__editor） */}
        <div className="ki-card ki-write-split__editor">
          <div className="ki-card__head">
            <span className="ki-panel-heading">
              <span className="ki-panel-kicker">MARKDOWN</span>
              <span className="ki-card__title">
                正文
                <span className="ki-form-label__req" aria-hidden="true">*</span>
              </span>
            </span>
            <div className="ki-segmented" role="group" aria-label="正文视图">
              <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}>编辑</button>
              <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}>预览</button>
            </div>
          </div>
          <div className="ki-card__body">
            <div className="ki-md-editor">
              {preview ? (
                <div className="ki-md-preview ki-md-preview--tall">
                  <div className="ki-markdown">
                    <MarkdownPreview text={markdown || '（空）'} />
                  </div>
                </div>
              ) : (
                <textarea
                  ref={bodyRef}
                  className="ki-form-textarea ki-form-textarea--tall"
                  placeholder="必填：## 标题&#10;&#10;正文…"
                  value={markdown}
                  onChange={(e) => setMarkdown(e.target.value)}
                  aria-required="true"
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
