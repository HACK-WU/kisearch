/**
 * AnchorManagementPanel.tsx —— 记忆管理「锚点管理」页签（事件 #28 · T06）
 *
 * 视觉真源 = 已确认 Demo（`.requirements/.../demo/ui/anchor-management/index.html`）：
 *  · 三视图：普通锚点 / 事件锚点 / 待归类；左列表 + 右详情（≤960px 详情走弹层；≤640px 隐藏最近使用列）；
 *  · 操作：注册 / 编辑策略（改期预演 → 确认 → 提交 → 变更记录可撤销）、停用 / 启用、
 *    合并普通锚点、待归类归类、确认 / 驳回待确认记忆、查看关联记忆与记忆详情；
 *  · 数据全部来自真实接口（anchorAdminApi）；写操作 disabled 与请求中防双击；切库清空选择与草稿；
 *  · 反序响应丢弃（请求序号）、只读身份全部写按钮真 disabled。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import '@/styles/anchor-admin.css';
import { Icon } from '@/components/icons';
import { toast } from '@/components/Toast';
import { useDialogA11y } from '@/lib/useDialogA11y';
import {
  AnchorAdminError,
  applyAnchorChange,
  editAnchor,
  getAnchorDefaults,
  listAnchorChanges,
  listAnchorMemories,
  listAnchors,
  previewAnchorChange,
  registerAnchor,
  reviewAnchorMemory,
  saveAnchorDefaults,
  undoAnchorChange,
  type AnchorChangeRecordApi,
  type AnchorDefaultsApi,
  type AnchorMemoryItemApi,
  type AnchorPreviewResult,
  type AnchorViewApi,
} from '@/api/anchorAdminApi';
import {
  AI_MODE_LABELS,
  ANCHOR_SUBTABS,
  anchorPolicyBadge,
  anchorPolicyLabel,
  anchorStatusLabel,
  anchorSubtitle,
  buildPolicyInput,
  changeOperationLabel,
  conflictsText,
  filterAnchorMemories,
  filterAnchors,
  memoryRemainingLabel,
  memoryStateLabel,
  memorySubLabel,
  parseAliases,
  periodOptions,
  previewSummary,
  relTime,
  validateAnchorForm,
  type AnchorFormInput,
  type AnchorSubTab,
} from '@/lib/anchorAdminModel';

export interface AnchorManagementPanelProps {
  scope: string;
  readOnly?: boolean;
  initialSubTab?: AnchorSubTab;
  initialSelectedId?: string | null;
  initialQuery?: string;
  initialStatus?: 'loading' | 'ready' | 'error';
  initialData?: {
    anchors?: AnchorViewApi[];
    counts?: { normal: number; event: number; unclassified: number };
    defaults?: AnchorDefaultsApi;
    changes?: AnchorChangeRecordApi[];
    unclassified?: AnchorMemoryItemApi[];
    memories?: AnchorMemoryItemApi[];
  };
  /** 写权限是否可判定（鉴权未就绪时锁定写控件） */
  authReady?: boolean;
  /** 锚点结构写权限（管理员 + ops.write）；不传时默认允许（仍受 readOnly 约束） */
  canManageAnchors?: boolean;
  /** 记忆确认/驳回权限（knowledge.write）；不传时默认允许（仍受 readOnly 约束） */
  canReviewMemories?: boolean;
  /** 视图判定：true=视图（不支持锚点管理，不发请求）；'pending'=判定中；false/未传=物理库 */
  viewFlag?: boolean | 'pending';
  /** SSR / 截图用：初始弹层（生产路由不传） */
  initialDialog?: AnchorDialogState | null;
}

export type AnchorDialogState =
  | { kind: 'edit'; anchorId: string | null }
  | { kind: 'defaults' }
  | { kind: 'changes' }
  | { kind: 'memories'; anchorId: string; filter: MemoryFilter }
  | { kind: 'memory'; memory: AnchorMemoryItemApi; anchorId: string | null; fromFilter?: MemoryFilter }
  | { kind: 'merge'; ids: string[] }
  | { kind: 'classify'; memoryIds: string[] }
  | { kind: 'toggle'; anchor: AnchorViewApi }
  | { kind: 'detail'; id: string }
  | null;

export type MemoryFilter = 'all' | 'active' | 'review' | 'expired' | 'unclassified';

const MEMORY_FILTERS: Array<{ key: MemoryFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '有效' },
  { key: 'review', label: '待确认' },
  { key: 'expired', label: '已过期' },
];

type PageItemOf<R> = R extends { items: Array<infer U> } ? U : never;

async function fetchAllPages<R extends { items: unknown[]; nextCursor: string | null }>(
  page: (cursor?: string) => Promise<R>,
  maxPages = 25,
): Promise<{ items: Array<PageItemOf<R>>; truncated: boolean; first: R }> {
  const first = await page(undefined);
  const items: Array<PageItemOf<R>> = [...(first.items as Array<PageItemOf<R>>)];
  let cursor = first.nextCursor;
  let pages = 1;
  while (cursor && pages < maxPages) {
    const res = await page(cursor);
    items.push(...(res.items as Array<PageItemOf<R>>));
    cursor = res.nextCursor;
    pages += 1;
  }
  return { items, truncated: Boolean(cursor), first };
}

function Modal({
  title,
  onClose,
  children,
  footer,
  wide,
  closeDisabled,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  closeDisabled?: boolean;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const tryClose = (): void => { if (!closeDisabled) onClose(); };
  useDialogA11y(ref, { onClose: tryClose });
  return (
    <div className="gov-modal-mask anchor-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) tryClose(); }}>
      <div
        ref={ref}
        className={`gov-modal anchor-modal${wide ? ' anchor-modal--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="gov-modal__head anchor-modal__head">
          <h2>{title}</h2>
          <button type="button" className="gov-btn gov-btn--sm" aria-label="关闭" disabled={closeDisabled} onClick={tryClose}><Icon name="x" /></button>
        </div>
        <div className="anchor-modal__body">{children}</div>
        {footer ? <div className="anchor-modal__foot">{footer}</div> : null}
      </div>
    </div>
  );
}

function policyOptionsForKind(isEvent: boolean): Array<{ value: string; label: string }> {
  return [
    { value: 'inherit', label: isEvent ? '继承库默认（跟随事件）' : '继承库默认' },
    ...(isEvent ? [{ value: 'follow_event', label: '跟随事件' }] : []),
    { value: 'days:7', label: '7 天' },
    { value: 'days:30', label: '30 天' },
    { value: 'days:90', label: '90 天' },
    { value: 'permanent', label: '永久' },
  ];
}

export function AnchorManagementPanel(props: AnchorManagementPanelProps): JSX.Element {
  const { scope } = props;
  const readOnly = props.readOnly === true || props.authReady === false;
  const manageDisabled = readOnly || props.canManageAnchors === false;
  const reviewDisabled = readOnly || props.canReviewMemories === false;
  const viewState: boolean | 'pending' = props.viewFlag ?? false;
  const isBrowser = typeof window !== 'undefined';

  const [anchors, setAnchors] = useState<AnchorViewApi[]>(props.initialData?.anchors ?? []);
  const [counts, setCounts] = useState(props.initialData?.counts ?? { normal: 0, event: 0, unclassified: 0 });
  const [defaults, setDefaults] = useState<AnchorDefaultsApi | null>(props.initialData?.defaults ?? null);
  const [changes, setChanges] = useState<AnchorChangeRecordApi[]>(props.initialData?.changes ?? []);
  const [unclassified, setUnclassified] = useState<AnchorMemoryItemApi[]>(props.initialData?.unclassified ?? []);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    viewState !== false ? (viewState === 'pending' ? 'loading' : 'ready') : (props.initialStatus ?? (props.initialData ? 'ready' : 'loading')),
  );
  const [errorMsg, setErrorMsg] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [subTab, setSubTab] = useState<AnchorSubTab>(props.initialSubTab ?? 0);
  const [q, setQ] = useState(props.initialQuery ?? '');
  const [period, setPeriod] = useState('');
  const [stateFilter, setStateFilter] = useState((props.initialSubTab ?? 0) === 1 ? 'recent' : '');
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (props.initialSelectedId !== undefined) return props.initialSelectedId;
    const tab = props.initialSubTab ?? 0;
    const data = props.initialData;
    if (tab === 2) return data?.unclassified?.[0]?.id ?? null;
    if (tab === 1) return filterAnchors((data?.anchors ?? []).filter((a) => a.kind === 'event'), { state: 'recent' })[0]?.id ?? null;
    return data?.anchors?.find((a) => a.kind === 'normal' && a.status !== 'merged')?.id ?? null;
  });
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<AnchorDialogState>(props.initialDialog ?? null);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState('');
  const [memories, setMemories] = useState<AnchorMemoryItemApi[]>(props.initialData?.memories ?? []);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [preview, setPreview] = useState<AnchorPreviewResult | null>(null);
  const seqRef = useRef(0);
  const memSeqRef = useRef(0);
  const busyRef = useRef(false);
  const firstRenderRef = useRef(true);
  const subTabRef = useRef(subTab);
  subTabRef.current = subTab;

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!isBrowser || !scope || viewState !== false) return;
    const seq = ++seqRef.current;
    if (!silent) setStatus('loading');
    const [listR, defR, chR, unR] = await Promise.allSettled([
      fetchAllPages((cursor) => listAnchors(scope, { limit: 200, cursor })),
      getAnchorDefaults(scope),
      listAnchorChanges(scope, { limit: 50 }),
      fetchAllPages((cursor) => listAnchorMemories(scope, { bucket: 'unclassified', limit: 200, cursor })),
    ]);
    if (seq !== seqRef.current) return; // 反序响应丢弃
    if (listR.status === 'rejected') {
      if (!silent) {
        setErrorMsg((listR.reason as Error)?.message || '加载失败');
        setStatus('error');
      }
      return;
    }
    setAnchors(listR.value.items);
    setCounts(listR.value.first.counts);
    setTruncated(listR.value.truncated);
    if (defR.status === 'fulfilled') setDefaults(defR.value.defaults);
    if (chR.status === 'fulfilled') setChanges(chR.value.items);
    if (unR.status === 'fulfilled') setUnclassified(unR.value.items);
    setStatus('ready');
    setErrorMsg('');
  }, [scope, isBrowser, viewState]);

  // 首次挂载 + 切库 / 视图判定变化：清空旧库数据、选择、草稿与弹层；切库时不在新库下展示旧数据
  useEffect(() => {
    if (!isBrowser) return;
    if (firstRenderRef.current) {
      firstRenderRef.current = false;
      if (viewState === false) void load(Boolean(props.initialData));
      return;
    }
    seqRef.current += 1;
    memSeqRef.current += 1;
    setAnchors([]);
    setUnclassified([]);
    setChanges([]);
    setMemories([]);
    setDefaults(null);
    setCounts({ normal: 0, event: 0, unclassified: 0 });
    setTruncated(false);
    setSelectedId(null);
    setChecked(new Set());
    setDialog(null);
    setFormErr('');
    setPreview(null);
    setErrorMsg('');
    setQ('');
    setPeriod('');
    setStateFilter(subTabRef.current === 1 ? 'recent' : '');
    if (viewState === false) void load();
    else setStatus(viewState === 'pending' ? 'loading' : 'ready');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, viewState, isBrowser, load]);

  const normalAnchors = useMemo(() => anchors.filter((a) => a.kind === 'normal' && a.status !== 'merged'), [anchors]);
  const eventAnchors = useMemo(() => anchors.filter((a) => a.kind === 'event'), [anchors]);

  const visibleAnchors = useMemo(() => {
    const base = subTab === 1 ? eventAnchors : normalAnchors;
    return filterAnchors(base, { q, period, state: subTab === 2 ? '' : stateFilter });
  }, [subTab, normalAnchors, eventAnchors, q, period, stateFilter]);

  const visibleUnclassified = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return unclassified;
    return unclassified.filter((m) => `${m.title} ${m.anchorName}`.toLowerCase().includes(term));
  }, [unclassified, q]);

  const selectedAnchor = useMemo(
    () => (subTab === 2 ? null : anchors.find((a) => a.id === selectedId) ?? null),
    [anchors, selectedId, subTab],
  );
  const selectedMemory = useMemo(
    () => (subTab === 2 ? unclassified.find((m) => m.id === selectedId) ?? null : null),
    [unclassified, selectedId, subTab],
  );

  useEffect(() => {
    // 选中项失效时回落到第一条可见记录
    if (subTab === 2) {
      if (!selectedId || !visibleUnclassified.some((m) => m.id === selectedId)) {
        setSelectedId(visibleUnclassified[0]?.id ?? null);
      }
    } else if (!selectedId || !visibleAnchors.some((a) => a.id === selectedId)) {
      setSelectedId(visibleAnchors[0]?.id ?? null);
    }
  }, [subTab, visibleAnchors, visibleUnclassified, selectedId]);

  useEffect(() => {
    // 筛选后取消不可见勾选
    const allowed = new Set([
      ...visibleAnchors.map((a) => a.id),
      ...visibleUnclassified.map((m) => m.id),
    ]);
    setChecked((prev) => {
      const next = new Set([...prev].filter((id) => allowed.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [visibleAnchors, visibleUnclassified]);

  const openEdit = (anchorId: string | null): void => {
    setFormErr('');
    setPreview(null);
    setDialog({ kind: 'edit', anchorId });
  };

  const openMemories = async (anchorId: string, filter: MemoryFilter = 'all'): Promise<void> => {
    const seq = ++memSeqRef.current;
    setFormErr('');
    setDialog({ kind: 'memories', anchorId, filter });
    setMemories([]);
    setMemoriesLoading(true);
    try {
      const res = await fetchAllPages((cursor) => listAnchorMemories(scope, { anchorId, limit: 200, cursor }));
      if (seq !== memSeqRef.current) return;
      setMemories(res.items);
      setTruncated(res.truncated);
    } catch (err) {
      if (seq !== memSeqRef.current) return;
      setFormErr((err as Error).message || '读取关联记忆失败');
    } finally {
      if (seq === memSeqRef.current) setMemoriesLoading(false);
    }
  };

  const refreshMemories = async (anchorId: string): Promise<void> => {
    const seq = ++memSeqRef.current;
    try {
      const res = await fetchAllPages((cursor) => listAnchorMemories(scope, { anchorId, limit: 200, cursor }));
      if (seq !== memSeqRef.current) return;
      setMemories(res.items);
    } catch { /* 列表刷新失败保留旧数据，下次打开重读 */ }
  };

  const closeDialog = (): void => {
    memSeqRef.current += 1;
    setDialog(null);
    setFormErr('');
    setPreview(null);
  };

  const guard = async (fn: () => Promise<void>): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setFormErr('');
    try {
      await fn();
      return true;
    } catch (err) {
      const msg = err instanceof AnchorAdminError ? `${err.message}${err.code ? `（${err.code}）` : ''}` : (err as Error).message;
      setFormErr(msg || '操作失败');
      // 写失败（含超时/409/部分成功）后刷新列表与版本号，但保留弹层草稿供用户重试
      void load(true);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const submitToggle = (anchor: AnchorViewApi): void => {
    void guard(async () => {
      const next = anchor.status === 'active' ? 'disabled' : 'active';
      await editAnchor(scope, anchor.id, { expectedRevision: anchor.revision, status: next });
      closeDialog();
      toast.push({ tone: 'success', text: next === 'disabled' ? '锚点已停用' : '锚点已启用', autoDismiss: true });
      await load(true);
    });
  };

  const submitReviewMemory = (memory: AnchorMemoryItemApi, decision: 'confirm' | 'reject'): void => {
    void guard(async () => {
      await reviewAnchorMemory(scope, {
        targetType: 'memory', targetId: memory.id, decision, expectedVersion: memory.version,
      });
      toast.push({ tone: 'success', text: decision === 'confirm' ? '记忆已确认' : '记忆已驳回', autoDismiss: true });
      if (dialog?.kind === 'memories') await refreshMemories(dialog.anchorId);
      if (dialog?.kind === 'memory') closeDialog();
      await load(true);
    });
  };

  const renderAnchorFormDialog = (anchorId: string | null): JSX.Element => {
    const anchor = anchorId ? anchors.find((a) => a.id === anchorId) ?? null : null;
    const isEdit = !!anchor;
    return (
      <AnchorFormDialog
        key={anchorId ? `edit-${anchorId}` : 'new-anchor'}
        scope={scope}
        anchor={anchor}
        readOnly={manageDisabled}
        busy={busy}
        formErr={formErr}
        preview={preview}
        setPreview={setPreview}
        onClose={closeDialog}
        onSubmit={(form, applyTo, confirmExpireNow) => {
          void guard(async () => {
            const err = anchor?.kind === 'event' ? null : validateAnchorForm(form);
            if (err) {
              setFormErr(err);
              return;
            }
            const policy = buildPolicyInput(form);
            const wantGrant = form.policyKind === 'permanent' ? form.permanentGrant : false;
            if (form.policyKind === 'permanent' && form.aiMode === 'direct' && !wantGrant) {
              setFormErr('永久锚点直接写入需要逐锚点授权：请勾选授权或改为需人工批准');
              return;
            }
            const aliases = parseAliases(form.aliases);
            if (!isEdit || !anchor) {
              const created = await registerAnchor(scope, {
                name: form.name.trim(),
                description: form.description.trim(),
                aliases,
                policy,
                aiMode: form.aiMode,
              });
              if (wantGrant) {
                try {
                  await editAnchor(scope, created.anchor.id, {
                    expectedRevision: created.anchor.revision, permanentGrant: true,
                  });
                } catch (grantErr) {
                  await load(true);
                  setDialog({ kind: 'edit', anchorId: created.anchor.id });
                  const detail = grantErr instanceof AnchorAdminError ? `${grantErr.message}${grantErr.code ? `（${grantErr.code}）` : ''}` : (grantErr as Error).message;
                  throw new Error(`锚点已创建，但永久授权保存失败：${detail}。请勾选下方授权后点击「保存修改」重试（不会重复创建）`);
                }
              }
              closeDialog();
              toast.push({ tone: 'success', text: '锚点已注册', autoDismiss: true });
              setSubTab(0);
              setStateFilter('');
              setSelectedId(created.anchor.id);
              await load(true);
              return;
            }
            const policyChanged = form.policyKind !== anchor.policy.kind
              || (form.policyKind === 'days' && form.policyDays !== (anchor.policy.days ?? anchor.policy.resolvedDays));
            const nonPolicyBase = anchor.kind === 'event'
              ? { aiMode: form.aiMode }
              : { name: form.name.trim(), description: form.description.trim(), aliases, aiMode: form.aiMode };
            const nonPolicyDirty = anchor.kind === 'event'
              ? form.aiMode !== anchor.aiMode
              : nonPolicyBase.name !== anchor.name
                || nonPolicyBase.description !== (anchor.description ?? '')
                || JSON.stringify(nonPolicyBase.aliases) !== JSON.stringify(anchor.aliases ?? [])
                || nonPolicyBase.aiMode !== anchor.aiMode;

            if (!policyChanged || applyTo === 'future') {
              const patch: Parameters<typeof editAnchor>[2] = {
                expectedRevision: anchor.revision,
                ...nonPolicyBase,
                ...(policyChanged ? { policy } : {}),
              };
              const policyAllowsGrant = policyChanged ? policy.kind === 'permanent' : anchor.policy.kind === 'permanent';
              if (policyAllowsGrant) {
                if (wantGrant !== !!anchor.permanentGrant) patch.permanentGrant = wantGrant ? true : null;
              } else if (!policyChanged && anchor.permanentGrant) {
                patch.permanentGrant = null;
              }
              await editAnchor(scope, anchor.id, patch);
              closeDialog();
              toast.push({ tone: 'success', text: policyChanged ? '锚点策略已更新（仅新增记忆生效）' : '锚点已更新', autoDismiss: true });
              await load(true);
              return;
            }

            // 应用范围含存量：每次提交现取最新预演（不复用跨渲染 previewId，防止误写旧策略）；
            // 立即过期确认在任何业务写入之前完成，未确认时零提交。
            const p = await previewAnchorChange(scope, {
              operation: 'policy',
              targetIds: [anchor.id],
              expectedVersions: { [anchor.id]: anchor.revision },
              payload: { policy, applyTo: 'future_and_existing' },
            });
            if (p.expireNow > 0 && confirmExpireNow !== p.expireNow) {
              setPreview(p);
              setFormErr(`请先确认立即过期的记忆范围（本次预演立即过期 ${p.expireNow} 条）`);
              return;
            }
            const applied = await applyAnchorChange(scope, {
              previewId: p.previewId,
              requestId: 'ui-apply-' + p.previewId,
              ...(p.expireNow > 0 ? { confirmExpireNow: p.expireNow } : {}),
            });
            const grantAfterApply = policy.kind === 'permanent' ? anchor.permanentGrant : null;
            const grantDirty = wantGrant !== !!grantAfterApply;
            if (nonPolicyDirty || grantDirty) {
              await editAnchor(scope, anchor.id, {
                expectedRevision: applied.revisions[anchor.id] ?? anchor.revision + 1,
                ...nonPolicyBase,
                ...(grantDirty ? { permanentGrant: wantGrant ? true : null } : {}),
              });
            }
            closeDialog();
            toast.push({ tone: 'success', text: '策略已更新，可在变更记录撤销', autoDismiss: true });
            await load(true);
          });
        }}
      />
    );
  };

  const renderDefaultsDialog = (): JSX.Element | null => {
    if (!defaults) return null;
    return (
      <DefaultsDialog
        scope={scope}
        defaults={defaults}
        readOnly={manageDisabled}
        busy={busy}
        formErr={formErr}
        onClose={closeDialog}
        onSave={(normal, event) => {
          void guard(async () => {
            await saveAnchorDefaults(scope, {
              expectedRevision: defaults.revision, normal, event,
            });
            closeDialog();
            toast.push({ tone: 'success', text: '默认策略已更新', autoDismiss: true });
            await load(true);
          });
        }}
      />
    );
  };

  const renderChangesDialog = (): JSX.Element => (
    <Modal
      key="changes"
      title="变更记录"
      onClose={closeDialog}
      wide
      footer={<button type="button" className="gov-btn" onClick={closeDialog}>关闭</button>}
    >
      {changes.length === 0 ? <p className="anchor-empty-note">本次还没有变更</p> : null}
      <ul className="anchor-changes">
        {changes.map((c) => (
          <li key={c.changeId} className="anchor-changes__row">
            <div>
              <b>{changeOperationLabel(c.operation)}</b>
              <span className="anchor-muted">{relTime(c.at)} · {c.actor} · 影响 {c.affectedCount} 项{c.undoneBy ? ' · 已撤销' : ''}</span>
            </div>
            {c.undoable && !c.undoneBy ? (
              <button
                type="button"
                className="gov-btn gov-btn--sm"
                disabled={manageDisabled || busy}
                onClick={() => {
                  void guard(async () => {
                    await undoAnchorChange(scope, c.changeId, 'ui-undo-' + c.changeId);
                    toast.push({ tone: 'success', text: '已撤销', autoDismiss: true });
                    await load(true);
                  });
                }}
              >撤销</button>
            ) : (
              <span className="anchor-muted">{c.undoReason ?? '已完成'}</span>
            )}
          </li>
        ))}
      </ul>
      {formErr ? <div className="anchor-err" role="alert">{formErr}</div> : null}
    </Modal>
  );

  const renderMemoriesDialog = (anchorId: string, filter: MemoryFilter): JSX.Element => {
    const anchor = anchors.find((a) => a.id === anchorId);
    const rows = filterAnchorMemories(memories, filter);
    return (
      <Modal
        key="memories"
        title="关联记忆"
        onClose={closeDialog}
        wide
        footer={<button type="button" className="gov-btn" onClick={closeDialog}>关闭</button>}
      >
        <div className="anchor-mem-head">
          <h3>{anchor?.name ?? anchorId}</h3>
          <p className="anchor-note">按锚点直接列出，不需要检索词。</p>
        </div>
        <div className="anchor-filter-row" role="group" aria-label="记忆状态筛选">
          {MEMORY_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              className={`gov-btn gov-btn--sm${filter === f.key ? ' gov-btn--primary' : ''}`}
              aria-pressed={filter === f.key}
              onClick={() => { if (dialog?.kind === 'memories') setDialog({ ...dialog, filter: f.key }); }}
            >{f.label}</button>
          ))}
        </div>
        {memoriesLoading ? <p className="anchor-muted">正在加载…</p> : null}
        {!memoriesLoading && rows.length === 0 ? <p className="anchor-empty-note">暂无记忆</p> : null}
        <ul className="anchor-mem-list">
          {rows.map((m) => (
            <li key={m.id} className="anchor-mem-row">
              <button
                type="button"
                className="anchor-mem-main"
                onClick={() => setDialog({ kind: 'memory', memory: m, anchorId, fromFilter: filter })}
              >
                <Icon name="file" />
                <span>
                  <b>{m.title}</b>
                  <small>{memorySubLabel(m)}</small>
                </span>
              </button>
              {m.state === 'review' ? (
                <span className="anchor-mem-actions">
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm gov-btn--primary"
                    disabled={reviewDisabled || busy}
                    onClick={() => submitReviewMemory(m, 'confirm')}
                  >确认</button>
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm"
                    disabled={reviewDisabled || busy}
                    onClick={() => submitReviewMemory(m, 'reject')}
                  >驳回</button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
        {formErr ? <div className="anchor-err" role="alert">{formErr}</div> : null}
      </Modal>
    );
  };

  const renderMemoryDialog = (memory: AnchorMemoryItemApi, anchorId: string | null, fromFilter: MemoryFilter = 'all'): JSX.Element => (
    <Modal
      key="memory"
      title="记忆详情"
      onClose={closeDialog}
      footer={(
        <>
          <button type="button" className="gov-btn" onClick={closeDialog}>关闭</button>
          {memory.state === 'review' ? (
            <button
              type="button"
              className="gov-btn gov-btn--primary"
              disabled={reviewDisabled || busy}
              onClick={() => submitReviewMemory(memory, 'confirm')}
            >确认并生效</button>
          ) : null}
        </>
      )}
    >
      {anchorId ? (
        <button type="button" className="anchor-link-btn" onClick={() => { setFormErr(''); setDialog({ kind: 'memories', anchorId, filter: fromFilter }); }}>‹ 关联记忆</button>
      ) : null}
      <h2>{memory.title}</h2>
      <p className="anchor-muted">{memory.anchorName}</p>
      <dl className="anchor-kv">
        <div><dt>状态</dt><dd>{memoryStateLabel(memory.state)}</dd></div>
        <div><dt>有效期</dt><dd>{memorySubLabel(memory)}</dd></div>
        <div><dt>记录时间</dt><dd>{relTime(memory.createdAt)}</dd></div>
        <div><dt>来源</dt><dd>{memory.source === 'manual' ? '手动记忆' : '自动整理'}</dd></div>
      </dl>
      <p className="anchor-note">
        {memory.state === 'review'
          ? '仅内部 AI 整理或检索显式传入匹配的事件 ID 时可语义召回。不会自动注入。'
          : memory.state === 'unclassified'
            ? '仅在管理页可见，归类前不参与检索和推送；归类后沿用原到期日。'
            : '来源会话不回推。改名或迁移不会触发重复推送。'}
      </p>
      {formErr ? <div className="anchor-err" role="alert">{formErr}</div> : null}
    </Modal>
  );

  const renderMergeDialog = (ids: string[]): JSX.Element | null => {
    const candidates = normalAnchors.filter((a) => a.status === 'active' && ids.includes(a.id));
    if (candidates.length < 2) {
      return (
        <Modal key="merge" title="合并锚点" onClose={closeDialog} footer={<button type="button" className="gov-btn" onClick={closeDialog}>关闭</button>}>
          <p className="anchor-empty-note">请至少选择两个启用的普通锚点。</p>
        </Modal>
      );
    }
    const targetIds = candidates.map((c) => c.id);
    return (
      <MergeClassifyDialog
        key="merge-dialog"
        scope={scope}
        mode="merge"
        ids={targetIds}
        itemsMeta={candidates.map((c) => ({ id: c.id, title: c.name }))}
        targets={candidates}
        expectedVersions={Object.fromEntries(candidates.map((c) => [c.id, c.revision]))}
        readOnly={manageDisabled}
        onClose={closeDialog}
        onMergeDone={async (targetId) => {
          closeDialog();
          setChecked(new Set());
          setSubTab(0);
          setStateFilter('');
          setSelectedId(targetId);
          toast.push({ tone: 'success', text: '锚点已合并', autoDismiss: true });
          await load(true);
        }}
        onClassifyDone={async () => { await load(true); }}
      />
    );
  };

  const renderClassifyDialog = (memoryIds: string[]): JSX.Element => (
    <MergeClassifyDialog
      key="classify-dialog"
      scope={scope}
      mode="classify"
      ids={memoryIds}
      itemsMeta={memoryIds.map((id) => ({ id, title: unclassified.find((m) => m.id === id)?.title ?? id }))}
      targets={normalAnchors.filter((a) => a.status === 'active')}
      readOnly={manageDisabled}
      onClose={closeDialog}
      onMergeDone={async () => { await load(true); }}
      onClassifyDone={async (res) => {
        await load(true);
        if (res.failCount === 0) {
          setChecked(new Set());
          closeDialog();
          if (res.totalCount === 1) {
            setSubTab(0);
            setStateFilter('');
            setSelectedId(res.targetId);
          }
          toast.push({ tone: 'success', text: `已归类 ${res.okCount} 条记忆`, autoDismiss: true });
        } else {
          setChecked(new Set(res.failedIds));
          setFormErr('');
          toast.push({ tone: 'danger', text: `已归类 ${res.okCount} 条，${res.failCount} 条未完成；失败项已保留勾选，可在弹层查看原因并重试`, autoDismiss: false });
        }
      }}
    />
  );

  const renderDialog = (): JSX.Element | null => {
    if (!dialog) return null;
    if (dialog.kind === 'edit') return renderAnchorFormDialog(dialog.anchorId);
    if (dialog.kind === 'defaults') return renderDefaultsDialog();
    if (dialog.kind === 'changes') return renderChangesDialog();
    if (dialog.kind === 'memories') return renderMemoriesDialog(dialog.anchorId, dialog.filter);
    if (dialog.kind === 'memory') return renderMemoryDialog(dialog.memory, dialog.anchorId, dialog.fromFilter ?? 'all');
    if (dialog.kind === 'merge') return renderMergeDialog(dialog.ids);
    if (dialog.kind === 'classify') return renderClassifyDialog(dialog.memoryIds);
    if (dialog.kind === 'toggle') {
      const a = dialog.anchor;
      return (
        <Modal
          key="toggle"
          title={a.status === 'active' ? '停用锚点' : '启用锚点'}
          onClose={closeDialog}
          footer={(
            <>
              <button type="button" className="gov-btn" onClick={closeDialog} disabled={busy}>取消</button>
              <button type="button" className="gov-btn gov-btn--primary" disabled={manageDisabled || busy} onClick={() => submitToggle(a)}>确定</button>
            </>
          )}
        >
          <h2>{a.name}</h2>
          <p className="anchor-note">{a.status === 'active'
            ? '停止新记忆归类，已有记录和有效期保持不变。'
            : '恢复新记忆归类，不改变已有记忆的有效期。'}</p>
          {formErr ? <div className="anchor-err" role="alert">{formErr}</div> : null}
        </Modal>
      );
    }
    if (dialog.kind === 'detail') {
      const a = anchors.find((x) => x.id === dialog.id);
      const m = a ? null : unclassified.find((x) => x.id === dialog.id) ?? null;
      const title = a ? (a.kind === 'event' ? '事件锚点详情' : '锚点详情') : m ? '待归类详情' : '记录详情';
      return (
        <Modal
          key="detail"
          title={title}
          onClose={closeDialog}
          wide={a !== null}
          footer={<button type="button" className="gov-btn" onClick={closeDialog}>关闭</button>}
        >
          {a ? renderAnchorDetailBody(a) : m ? renderUnclassifiedDetailBody(m) : (
            <p className="anchor-empty-note">该记录已不在当前列表中（可能已被处理），请关闭后查看更新后的列表。</p>
          )}
        </Modal>
      );
    }
    return null;
  };

  const renderUnclassifiedDetailBody = (selectedMemory: AnchorMemoryItemApi): JSX.Element => (
    <div className="anchor-detail">
      <div className="anchor-detail__hero">
        <span className="mem2-tag"><Icon name="tag" /></span>
        <h2>{selectedMemory.title}</h2>
        <p className="anchor-muted">{selectedMemory.anchorName}</p>
      </div>
      <div className="anchor-detail__section">
        <h3>待归类</h3>
        <p className="anchor-note">仅在管理页可见，归类前不参与检索和推送。</p>
        <button
          type="button"
          className="gov-btn gov-btn--primary"
          disabled={manageDisabled || busy}
          onClick={() => setDialog({ kind: 'classify', memoryIds: [selectedMemory.id] })}
        >选择目标锚点</button>
      </div>
      <div className="anchor-detail__section">
        <h3>记忆</h3>
        <dl className="anchor-kv">
          <div><dt>剩余时间</dt><dd>{memoryRemainingLabel(selectedMemory)}（{memorySubLabel(selectedMemory)}）</dd></div>
          <div><dt>记录时间</dt><dd>{relTime(selectedMemory.createdAt)}</dd></div>
        </dl>
      </div>
    </div>
  );

  const renderAnchorDetailBody = (a: AnchorViewApi): JSX.Element => (
    <div className="anchor-detail">
      <div className="anchor-detail__hero">
        <div className="anchor-detail__hero-top">
          <span className="mem2-tag"><Icon name={a.kind === 'event' ? 'hash' : 'tag'} /></span>
          {a.status !== 'merged' && !(a.kind === 'event' && a.status === 'disabled') ? (
            <button type="button" className="gov-btn gov-btn--sm" disabled={manageDisabled || busy} onClick={() => openEdit(a.id)}>
              <Icon name="edit" />编辑策略
            </button>
          ) : null}
        </div>
        <h2>{a.name}</h2>
        <p className="anchor-muted">{anchorSubtitle(a)}</p>
      </div>
      <div className="anchor-detail__section">
        <div className="anchor-detail__section-head">
          <h3>记忆策略</h3>
          <span className={`anchor-pill${a.status === 'disabled' || a.status === 'merged' ? ' anchor-pill--off' : ''}`}>{anchorStatusLabel(a)}</span>
        </div>
        <dl className="anchor-kv">
          <div><dt>默认有效期</dt><dd>{anchorPolicyLabel(a)}</dd></div>
          <div><dt>AI 写入</dt><dd>{a.status === 'disabled' ? '暂停' : AI_MODE_LABELS[a.aiMode]}</dd></div>
          <div><dt>别名</dt><dd>{a.aliases?.length ? a.aliases.join('、') : '—'}</dd></div>
          {a.kind === 'event' ? <div><dt>待确认</dt><dd>{a.counts.review} 条</dd></div> : null}
        </dl>
      </div>
      <div className="anchor-detail__section">
        <div className="anchor-detail__section-head">
          <h3>关联记忆 · {a.counts.active + a.counts.review}</h3>
          <button type="button" className="anchor-link-btn" onClick={() => { void openMemories(a.id, 'all'); }}>查看全部 ›</button>
        </div>
        <p className="anchor-note">有效 {a.counts.active} · 待确认 {a.counts.review} · 过期 {a.counts.expired} · 停用 {a.counts.disabled}</p>
      </div>
      {a.kind === 'normal' && a.status !== 'merged' ? (
        <div className="anchor-detail__foot">
          <button type="button" className="gov-btn gov-btn--sm" disabled={manageDisabled || busy} onClick={() => setDialog({ kind: 'toggle', anchor: a })}>
            {a.status === 'active' ? '停用锚点' : '启用锚点'}
          </button>
        </div>
      ) : null}
    </div>
  );

  const detailPanel = (): JSX.Element => {
    if (subTab === 2) {
      if (!selectedMemory) return <div className="anchor-empty-note">暂无详情</div>;
      return renderUnclassifiedDetailBody(selectedMemory);
    }
    if (!selectedAnchor) return <div className="anchor-empty-note">暂无详情</div>;
    return renderAnchorDetailBody(selectedAnchor);
  };

  const activateRow = (id: string, openDetailOnNarrow: boolean): void => {
    setSelectedId(id);
    if (openDetailOnNarrow && isBrowser && window.innerWidth <= 960) setDialog({ kind: 'detail', id });
  };

  const listRows = (): JSX.Element[] => {
    if (subTab === 2) {
      return visibleUnclassified.map((m) => (
        <div
          key={m.id}
          className={`anchor-row${m.id === selectedId ? ' anchor-row--on' : ''}`}
          role="button"
          tabIndex={0}
          onClick={() => activateRow(m.id, true)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateRow(m.id, true); }
          }}
        >
          <span className="anchor-row__check">
            <input
              type="checkbox"
              aria-label={`选择${m.title}`}
              disabled={manageDisabled}
              checked={checked.has(m.id)}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                setChecked((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(m.id); else next.delete(m.id);
                  return next;
                });
              }}
            />
          </span>
          <div className="anchor-row__name">
            <span className="mem2-tag"><Icon name="file" /></span>
            <div><b>{m.title}</b><small>{memorySubLabel(m)}</small></div>
          </div>
          <span className="anchor-row__policy">{memoryRemainingLabel(m)}</span>
          <button
            type="button"
            className="anchor-link-btn anchor-row__count"
            disabled={manageDisabled || busy}
            onClick={(e) => { e.stopPropagation(); setSelectedId(m.id); setDialog({ kind: 'classify', memoryIds: [m.id] }); }}
          >归类</button>
          <span className="anchor-row__used anchor-muted">{relTime(m.createdAt)}</span>
        </div>
      ));
    }
    return visibleAnchors.map((a) => (
      <div
        key={a.id}
        className={`anchor-row${a.id === selectedId ? ' anchor-row--on' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => activateRow(a.id, true)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateRow(a.id, true); }
        }}
      >
        <span className="anchor-row__check">
          {subTab === 0 && a.status === 'active' ? (
            <input
              type="checkbox"
              aria-label={`选择${a.name}`}
              disabled={manageDisabled}
              checked={checked.has(a.id)}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                setChecked((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(a.id); else next.delete(a.id);
                  return next;
                });
              }}
            />
          ) : null}
        </span>
        <div className="anchor-row__name">
          <span className="mem2-tag"><Icon name={a.kind === 'event' ? 'hash' : 'tag'} /></span>
          <div>
            <b>{a.name}{a.status === 'disabled' || a.status === 'merged' ? <em className="anchor-off">{anchorStatusLabel(a)}</em> : null}</b>
            <small>{anchorSubtitle(a)}{a.counts.review > 0 ? ` · ${a.counts.review} 条待确认` : ''}</small>
          </div>
        </div>
        <span className="anchor-row__policy">{anchorPolicyBadge(a)}</span>
        <button
          type="button"
          className="anchor-link-btn anchor-row__count"
          onClick={(e) => { e.stopPropagation(); setSelectedId(a.id); void openMemories(a.id, 'all'); }}
        >{a.counts.active + a.counts.review}</button>
        <span className="anchor-row__used anchor-muted">{relTime(a.lastUsedAt)}</span>
      </div>
    ));
  };

  const visibleCount = subTab === 2 ? visibleUnclassified.length : visibleAnchors.length;
  const subtabCounts = [counts.normal, counts.event, counts.unclassified];

  return (
    <div className="anchor-admin" aria-label="锚点管理">
      <div className="anchor-admin__head">
        <div>
          <h2 className="anchor-admin__title">锚点管理</h2>
          <p className="anchor-muted">同一事件复用事件锚点；普通锚点受控注册；待归类仅在管理页可见。</p>
        </div>
        <div className="anchor-admin__actions">
          {viewState !== false ? null : (
          <>
          <button
            type="button"
            className="gov-btn"
            disabled={manageDisabled || !defaults}
            onClick={() => { setFormErr(''); setDialog({ kind: 'defaults' }); }}
          ><Icon name="sliders" />默认策略</button>
          <button
            type="button"
            className="gov-btn"
            disabled={busy}
            onClick={() => { setFormErr(''); setDialog({ kind: 'changes' }); }}
          ><Icon name="history" />变更记录</button>
          <button
            type="button"
            className="gov-btn gov-btn--primary"
            disabled={manageDisabled || busy}
            onClick={() => openEdit(null)}
          ><Icon name="plus" />注册锚点</button>
          </>
          )}
        </div>
      </div>

      {status === 'error' ? (
        <div className="anchor-err anchor-err--block" role="alert">
          锚点数据加载失败：{errorMsg}
          {' '}
          <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => { void load(); }}>重试加载</button>
        </div>
      ) : null}

      <div className="anchor-tabs" role="tablist" aria-label="锚点视图">
        {ANCHOR_SUBTABS.map((label, i) => (
          <button
            key={label}
            type="button"
            role="tab"
            aria-selected={subTab === i}
            className={`anchor-tab${subTab === i ? ' anchor-tab--on' : ''}`}
            onClick={() => { setSubTab(i as AnchorSubTab); setChecked(new Set()); setQ(''); setPeriod(''); setStateFilter(i === 1 ? 'recent' : ''); }}
          >
            {label}<em>{subtabCounts[i]}</em>
          </button>
        ))}
      </div>

      <div className="anchor-tools">
        <div className="anchor-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="搜索"
            placeholder={subTab === 2 ? '搜索待归类记忆' : '搜索锚点名称、描述或别名'}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {subTab !== 2 ? (
          <>
            <select className="gov-select" aria-label="有效期" value={period} onChange={(e) => setPeriod(e.target.value)}>
              {periodOptions(subTab === 1 ? 1 : 0).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <select className="gov-select" aria-label="状态" value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
              {subTab === 1 ? <option value="recent">最近使用</option> : null}
              <option value="">全部状态</option>
              <option value="active">{subTab === 1 ? '进行中' : '已启用'}</option>
              <option value="disabled">{subTab === 1 ? '已归档' : '已停用'}</option>
            </select>
          </>
        ) : null}
      </div>

      {checked.size > 0 && viewState === false ? (
        <div className="anchor-bulk">
          <span>已选择 {checked.size} 项</span>
          <button type="button" className="anchor-link-btn" onClick={() => setChecked(new Set())}>取消选择</button>
          <button
            type="button"
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={manageDisabled || busy || subTab === 1 || (subTab === 0 && checked.size < 2)}
            onClick={() => {
              const ids = [...checked];
              if (subTab === 2) setDialog({ kind: 'classify', memoryIds: ids });
              else if (subTab === 0) setDialog({ kind: 'merge', ids });
            }}
          ><Icon name="compare" />{subTab === 2 ? '批量归类' : '合并锚点'}</button>
        </div>
      ) : null}

      {viewState === true ? (
        <div className="anchor-empty-note" role="status">当前为知识视图（只读聚合），锚点管理请切换到具体知识库。</div>
      ) : (
      <div className="anchor-grid">
        <section className="anchor-list" aria-label="锚点列表">
          <div className="anchor-list__head">
            <span>
              {subTab === 0 ? (
                <input
                  type="checkbox"
                  aria-label="全选"
                  disabled={manageDisabled}
                  checked={visibleAnchors.filter((a) => a.status === 'active').length > 0 && visibleAnchors.filter((a) => a.status === 'active').every((a) => checked.has(a.id))}
                  onChange={(e) => {
                    setChecked(e.target.checked ? new Set(visibleAnchors.filter((a) => a.status === 'active').map((a) => a.id)) : new Set());
                  }}
                />
              ) : null}
            </span>
            <span>{subTab === 2 ? '记忆标题' : '锚点名称'}</span>
            <span>{subTab === 2 ? '剩余时间' : '默认有效期'}</span>
            <span>{subTab === 2 ? '操作' : '记忆'}</span>
            <span className="anchor-row__used">{subTab === 2 ? '记录时间' : '最近使用'}</span>
          </div>
          {status === 'loading' && visibleCount === 0 ? <p className="anchor-empty-note">{viewState === 'pending' ? '正在确认知识库类型…' : '正在加载锚点…'}</p> : null}
          {status !== 'loading' && visibleCount === 0 ? (
            <p className="anchor-empty-note">
              没有匹配的记录
              <button type="button" className="anchor-link-btn" onClick={() => { setQ(''); setPeriod(''); setStateFilter(subTab === 1 ? 'recent' : ''); }}>清空筛选</button>
            </p>
          ) : null}
          {listRows()}
          <div className="anchor-list__foot">
            <span>共 {visibleCount} 项{truncated ? '（数据量较大，仅显示前一部分）' : ''}</span>
            <span>{['选择多个锚点可合并', '事件关闭后停止自动推送', '仅管理可见，7 天后过期'][subTab]}</span>
          </div>
        </section>
        <aside className="anchor-side" aria-label="锚点详情">{detailPanel()}</aside>
      </div>
      )}

      {renderDialog()}
    </div>
  );
}

/* ─── 注册 / 编辑锚点弹层（含改期预演） ─── */
function AnchorFormDialog({
  scope,
  anchor,
  readOnly,
  busy,
  formErr,
  preview,
  setPreview,
  onClose,
  onSubmit,
}: {
  scope: string;
  anchor: AnchorViewApi | null;
  readOnly: boolean;
  busy: boolean;
  formErr: string;
  preview: AnchorPreviewResult | null;
  setPreview: (p: AnchorPreviewResult | null) => void;
  onClose: () => void;
  onSubmit: (form: AnchorFormInput, applyTo: 'future' | 'future_and_existing', confirmExpireNow?: number) => void;
}): JSX.Element {
  const isEdit = !!anchor;
  const [form, setForm] = useState<AnchorFormInput>(() => ({
    name: anchor?.name ?? '',
    description: anchor?.description ?? '',
    aliases: (anchor?.aliases ?? []).join('、'),
    policyKind: anchor?.policy.kind === 'days' || anchor?.policy.kind === 'permanent' || anchor?.policy.kind === 'follow_event' ? anchor.policy.kind : 'inherit',
    policyDays: anchor?.policy.kind === 'days' ? (anchor.policy.days ?? 7) : 7,
    aiMode: anchor?.aiMode ?? (anchor?.kind === 'event' ? 'direct' : 'approve'),
    permanentGrant: !!anchor?.permanentGrant,
  }));
  const [applyTo, setApplyTo] = useState<'future' | 'future_and_existing'>('future');
  const [ack, setAck] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewErr, setPreviewErr] = useState('');
  const previewSeqRef = useRef(0);
  const isEvent = anchor?.kind === 'event';

  const runPreview = async (nextForm: AnchorFormInput, nextApplyTo: 'future' | 'future_and_existing'): Promise<void> => {
    const seq = ++previewSeqRef.current;
    setAck(false);
    setPreviewErr('');
    if (readOnly || !anchor || !isEdit || nextApplyTo !== 'future_and_existing') {
      setPreview(null);
      return;
    }
    const policy = buildPolicyInput(nextForm);
    const changed = policy.kind !== anchor.policy.kind
      || (policy.kind === 'days' && policy.days !== (anchor.policy.days ?? anchor.policy.resolvedDays));
    if (!changed) {
      setPreview(null);
      return;
    }
    setPreview(null);
    setPreviewBusy(true);
    try {
      const p = await previewAnchorChange(scope, {
        operation: 'policy',
        targetIds: [anchor.id],
        expectedVersions: { [anchor.id]: anchor.revision },
        payload: { policy, applyTo: 'future_and_existing' },
      });
      if (seq !== previewSeqRef.current) return;
      setPreview(p);
    } catch (err) {
      if (seq !== previewSeqRef.current) return;
      setPreview(null);
      const msg = err instanceof AnchorAdminError ? `${err.message}${err.code ? `（${err.code}）` : ''}` : (err as Error).message;
      setPreviewErr(msg || '预演失败');
    } finally {
      if (seq === previewSeqRef.current) setPreviewBusy(false);
    }
  };
  const summary = preview ? previewSummary(preview) : null;

  return (
    <Modal
      key="anchor-form"
      title={isEdit ? '编辑锚点策略' : '注册普通锚点'}
      onClose={onClose}
      closeDisabled={busy}
      footer={(
        <>
          <button type="button" className="gov-btn" onClick={onClose} disabled={busy}>取消</button>
          <button
            type="button"
            className="gov-btn gov-btn--primary"
            disabled={readOnly || busy || previewBusy}
            onClick={() => {
              onSubmit(form, applyTo, ack && preview && preview.expireNow > 0 ? preview.expireNow : undefined);
            }}
          >{isEdit ? '保存修改' : '注册锚点'}</button>
        </>
      )}
    >
      {isEvent ? (
        <>
          <h2>{anchor?.name}</h2>
          <p className="anchor-muted">名称与来源事件同步，不能手工修改；固定有效期为最长存活期，事件关闭仍会归档。可调整有效期策略与 AI 写入模式。</p>
        </>
      ) : (
        <>
          <label className="anchor-field">
            <span>锚点名称</span>
            <input
              className="gov-input"
              aria-label="锚点名称"
              maxLength={50}
              placeholder="例如：数据库规范"
              disabled={readOnly || busy}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </label>
          <label className="anchor-field">
            <span>适用范围</span>
            <textarea
              className="gov-input"
              aria-label="适用范围"
              maxLength={500}
              rows={2}
              placeholder="哪些内容适合归到这个锚点？"
              disabled={readOnly || busy}
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
            />
          </label>
          <label className="anchor-field">
            <span>别名（选填）</span>
            <input
              className="gov-input"
              aria-label="别名"
              maxLength={200}
              placeholder="多个别名用顿号分隔"
              disabled={readOnly || busy}
              value={form.aliases}
              onChange={(e) => setForm({ ...form, aliases: e.target.value })}
            />
          </label>
        </>
      )}

      <>
          <label className="anchor-field">
            <span>默认有效期</span>
            <select
              className="gov-select"
              aria-label="默认有效期"
              disabled={readOnly || busy}
              value={form.policyKind === 'days' ? `days:${form.policyDays}` : form.policyKind}
              onChange={(e) => {
                const v = e.target.value;
                let next: AnchorFormInput;
                if (v === 'inherit' || v === 'permanent' || v === 'follow_event') next = { ...form, policyKind: v };
                else next = { ...form, policyKind: 'days', policyDays: Number(v.split(':')[1] ?? 7) };
                setForm(next);
                void runPreview(next, applyTo);
              }}
            >
              <option value="inherit">{isEvent ? '继承库默认（跟随事件）' : `继承库默认${anchor?.policy.resolvedDays != null ? ` · ${anchor.policy.resolvedDays} 天` : ''}`}</option>
              {policyOptionsForKind(!!isEvent).filter((o) => o.value !== 'inherit').map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>

          {isEdit ? (
            <div className="anchor-apply" role="group" aria-label="应用范围">
              <label className="anchor-choice">
                <input
                  type="radio"
                  name="apply-range"
                  disabled={readOnly || busy}
                  checked={applyTo === 'future'}
                  onChange={() => { setApplyTo('future'); setAck(false); setPreviewErr(''); setPreview(null); }}
                />仅应用于新增记忆
              </label>
              <label className="anchor-choice">
                <input
                  type="radio"
                  name="apply-range"
                  disabled={readOnly || busy}
                  checked={applyTo === 'future_and_existing'}
                  onChange={() => {
                    setApplyTo('future_and_existing');
                    void runPreview(form, 'future_and_existing');
                  }}
                />同时应用于已有记忆
              </label>
            </div>
          ) : null}

          {previewBusy ? <p className="anchor-muted">正在计算影响范围…</p> : null}
          {previewErr ? <div className="anchor-err" role="alert">{previewErr}</div> : null}
          {summary ? (
            <div className="anchor-impact" role="status">
              <b>变更预览</b>
              {summary.lines.map((l) => <div key={l}>{l}</div>)}
              {preview?.expireNow ? (
                <label className="anchor-choice">
                  <input type="checkbox" checked={ack} disabled={readOnly || busy} onChange={(e) => setAck(e.target.checked)} />我已确认立即过期的范围
                </label>
              ) : null}
            </div>
          ) : isEdit && applyTo === 'future' ? (
            <p className="anchor-note">新增记忆默认{form.policyKind === 'permanent' ? '永久' : form.policyKind === 'inherit' ? '继承库默认' : form.policyKind === 'follow_event' ? '跟随事件' : `${form.policyDays} 天`}，已有记忆保留原期限。</p>
          ) : null}

          <label className="anchor-field">
            <span>AI 自动写入</span>
            <select
              className="gov-select"
              aria-label="AI 自动写入"
              disabled={readOnly || busy}
              value={form.aiMode}
              onChange={(e) => setForm({ ...form, aiMode: e.target.value as AnchorFormInput['aiMode'] })}
            >
              {Object.entries(AI_MODE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          {form.policyKind === 'permanent' && form.aiMode === 'direct' ? (
            <label className="anchor-choice">
              <input
                type="checkbox"
                disabled={readOnly || busy}
                checked={form.permanentGrant}
                onChange={(e) => setForm({ ...form, permanentGrant: e.target.checked })}
              />授权 AI 直接写入永久记忆（逐锚点显式授权）
            </label>
          ) : null}
          <p className="anchor-note">待批准、待确认与合并 / 失效建议均需人工确认；AI 不能物理删除记忆。</p>
      </>
      {formErr ? <div className="anchor-err" role="alert">{formErr}</div> : null}
    </Modal>
  );
}

/* ─── 知识库默认策略弹层（受控表单，失败重试不丢已选项） ─── */
function DefaultsDialog({
  scope,
  defaults,
  readOnly,
  busy,
  formErr,
  onClose,
  onSave,
}: {
  scope: string;
  defaults: AnchorDefaultsApi;
  readOnly: boolean;
  busy: boolean;
  formErr: string;
  onClose: () => void;
  onSave: (normal: AnchorDefaultsApi['normal'], event: AnchorDefaultsApi['event']) => void;
}): JSX.Element {
  const [normalValue, setNormalValue] = useState<string>(
    defaults.normal.kind === 'days' ? String(defaults.normal.days) : 'permanent',
  );
  const [eventValue, setEventValue] = useState<string>(
    defaults.event.kind === 'days' ? String(defaults.event.days) : defaults.event.kind,
  );
  return (
    <Modal
      key="defaults-dialog"
      title="知识库默认策略"
      onClose={onClose}
      closeDisabled={busy}
      footer={(
        <>
          <button type="button" className="gov-btn" onClick={onClose} disabled={busy}>取消</button>
          <button
            type="button"
            className="gov-btn gov-btn--primary"
            disabled={readOnly || busy}
            onClick={() => {
              const normal = normalValue === 'permanent'
                ? { kind: 'permanent' as const }
                : { kind: 'days' as const, days: Number(normalValue) };
              const event: AnchorDefaultsApi['event'] = eventValue === 'follow_event'
                ? { kind: 'follow_event' }
                : eventValue === 'permanent'
                  ? { kind: 'permanent' }
                  : { kind: 'days', days: Number(eventValue) };
              onSave(normal, event);
            }}
          >保存修改</button>
        </>
      )}
    >
      <p className="anchor-note">{scope} · 仅影响继承默认值的锚点与之后生效的记忆。已有记忆、锁定期限与明确截止条件保持不变。</p>
      <label className="anchor-field">
        <span>普通锚点默认</span>
        <select
          className="gov-select"
          aria-label="普通锚点默认"
          value={normalValue}
          disabled={readOnly || busy}
          onChange={(e) => setNormalValue(e.target.value)}
        >
          <option value="7">7 天</option>
          <option value="30">30 天</option>
          <option value="90">90 天</option>
          <option value="permanent">永久</option>
        </select>
      </label>
      <label className="anchor-field">
        <span>事件锚点默认</span>
        <select
          className="gov-select"
          aria-label="事件锚点默认"
          value={eventValue}
          disabled={readOnly || busy}
          onChange={(e) => setEventValue(e.target.value)}
        >
          <option value="follow_event">跟随事件</option>
          <option value="7">7 天（事件关闭仍归档）</option>
          <option value="30">30 天（事件关闭仍归档）</option>
          <option value="90">90 天（事件关闭仍归档）</option>
          <option value="permanent">永久（事件关闭仍归档）</option>
        </select>
      </label>
      {formErr ? <div className="anchor-err" role="alert">{formErr}</div> : null}
    </Modal>
  );
}

/* ─── 合并 / 归类弹层（目标选择 + 预演 + 确认提交 + 失败可重试） ─── */
const MAX_CLASSIFY_BATCH = 100;

function dialogErrText(err: unknown, fallback: string): string {
  if (err instanceof AnchorAdminError) return `${err.message}${err.code ? `（${err.code}）` : ''}`;
  return (err as Error)?.message || fallback;
}

async function previewClassifyWithRetry(scope: string, memoryId: string, targetId: string): Promise<AnchorPreviewResult> {
  try {
    return await previewAnchorChange(scope, { operation: 'classify', targetIds: [memoryId], payload: { anchorId: targetId } });
  } catch (err) {
    if (err instanceof AnchorAdminError && err.code === 'SCOPE_OPERATION_BUSY') {
      await new Promise((r) => setTimeout(r, 400));
      return previewAnchorChange(scope, { operation: 'classify', targetIds: [memoryId], payload: { anchorId: targetId } });
    }
    throw err;
  }
}

function MergeClassifyDialog({
  scope,
  mode,
  ids,
  itemsMeta,
  targets,
  expectedVersions,
  readOnly,
  onClose,
  onMergeDone,
  onClassifyDone,
}: {
  scope: string;
  mode: 'merge' | 'classify';
  ids: string[];
  itemsMeta: Array<{ id: string; title: string }>;
  targets: AnchorViewApi[];
  expectedVersions?: Record<string, number>;
  readOnly: boolean;
  onClose: () => void;
  onMergeDone: (targetId: string) => Promise<void>;
  onClassifyDone: (res: { okCount: number; failCount: number; failedIds: string[]; totalCount: number; targetId: string }) => Promise<void>;
}): JSX.Element {
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '');
  const [previews, setPreviews] = useState<Record<string, AnchorPreviewResult>>({});
  const [previewErrors, setPreviewErrors] = useState<Array<{ id: string; title: string; reason: string }>>([]);
  const [lastFailures, setLastFailures] = useState<Array<{ id: string; title: string; reason: string }> | null>(null);
  const [lastOkCount, setLastOkCount] = useState(0);
  const [phase, setPhase] = useState<'previewing' | 'ready' | 'submitting'>('previewing');
  const [progressText, setProgressText] = useState('');
  const [err, setErr] = useState('');
  const runSeqRef = useRef(0);
  const applyingRef = useRef(false);
  const mountedRef = useRef(true);
  const propsRef = useRef({ ids, itemsMeta, expectedVersions, onMergeDone, onClassifyDone });
  propsRef.current = { ids, itemsMeta, expectedVersions, onMergeDone, onClassifyDone };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runSeqRef.current += 1;
    };
  }, []);

  const titleOf = (id: string): string => propsRef.current.itemsMeta.find((m) => m.id === id)?.title ?? id;

  const runPreview = useCallback(async (onlyIds?: string[]): Promise<void> => {
    const seq = ++runSeqRef.current;
    setPhase('previewing');
    setErr('');
    setLastFailures(null);
    setLastOkCount(0);
    setPreviews({});
    setPreviewErrors([]);
    setProgressText('');
    if (!targetId || readOnly) {
      setPhase('ready');
      return;
    }
    if (mode === 'merge') {
      setProgressText('正在计算影响范围…');
      try {
        const p = await previewAnchorChange(scope, {
          operation: 'merge',
          targetIds: propsRef.current.ids,
          ...(propsRef.current.expectedVersions ? { expectedVersions: propsRef.current.expectedVersions } : {}),
          payload: { targetAnchorId: targetId },
        });
        if (seq !== runSeqRef.current || !mountedRef.current) return;
        setPreviews({ merge: p });
        setPhase('ready');
        setProgressText('');
      } catch (e) {
        if (seq !== runSeqRef.current || !mountedRef.current) return;
        setErr(dialogErrText(e, '预演失败'));
        setPhase('ready');
        setProgressText('');
      }
      return;
    }
    // 后端单次 classify 只收一条记忆：逐条预演，先把不可归类的挡在写入之前
    const list = (onlyIds ?? propsRef.current.ids).slice(0, MAX_CLASSIFY_BATCH);
    const nextPreviews: Record<string, AnchorPreviewResult> = {};
    const nextErrors: Array<{ id: string; title: string; reason: string }> = [];
    for (let i = 0; i < list.length; i++) {
      if (seq !== runSeqRef.current || !mountedRef.current) return;
      setProgressText(`正在预演 ${i + 1}/${list.length}…`);
      try {
        nextPreviews[list[i]] = await previewClassifyWithRetry(scope, list[i], targetId);
      } catch (e) {
        nextErrors.push({ id: list[i], title: titleOf(list[i]), reason: dialogErrText(e, '预演失败') });
      }
    }
    if (seq !== runSeqRef.current || !mountedRef.current) return;
    setPreviews(nextPreviews);
    setPreviewErrors(nextErrors);
    setProgressText('');
    setPhase('ready');
  }, [mode, scope, targetId, readOnly]);

  useEffect(() => {
    void runPreview();
  }, [runPreview]);

  const mergePreview = mode === 'merge' ? previews.merge ?? null : null;
  const classifyIds = Object.keys(previews).filter((k) => k !== 'merge');
  const hasConflict = Boolean(mergePreview?.conflicts?.length);
  const canSubmit = !readOnly && phase === 'ready' && !hasConflict && (mode === 'merge' ? Boolean(mergePreview) : classifyIds.length > 0);

  const submit = (): void => {
    if (!canSubmit || applyingRef.current) return;
    applyingRef.current = true;
    setPhase('submitting');
    setErr('');
    setProgressText('');
    if (mode === 'merge' && mergePreview) {
      void applyAnchorChange(scope, {
        previewId: mergePreview.previewId,
        requestId: 'ui-apply-' + mergePreview.previewId,
      })
        .then(() => propsRef.current.onMergeDone(targetId))
        .catch((e: unknown) => {
          if (!mountedRef.current) return;
          setErr(`${dialogErrText(e, '提交失败')}；如预演已过期或内容变化，请点击「重新预演」后再确认`);
          setPhase('ready');
        })
        .finally(() => {
          applyingRef.current = false;
          if (mountedRef.current) setProgressText('');
        });
      return;
    }
    void (async () => {
      const okIds: string[] = [];
      const failures: Array<{ id: string; title: string; reason: string }> = [];
      for (let i = 0; i < classifyIds.length; i++) {
        const id = classifyIds[i];
        const p = previews[id];
        setProgressText(`正在归类 ${i + 1}/${classifyIds.length}…`);
        if (p.expiresAt && Date.parse(p.expiresAt) <= Date.now()) {
          failures.push({ id, title: titleOf(id), reason: '预演已过期，请重新预演' });
          continue;
        }
        try {
          await applyAnchorChange(scope, { previewId: p.previewId, requestId: 'ui-apply-' + p.previewId });
          okIds.push(id);
        } catch (e) {
          failures.push({ id, title: titleOf(id), reason: dialogErrText(e, '归类失败') });
        }
      }
      if (!mountedRef.current) return;
      setLastFailures(failures);
      setLastOkCount(okIds.length);
      if (failures.length > 0) {
        const keep: Record<string, AnchorPreviewResult> = {};
        for (const f of failures) if (previews[f.id]) keep[f.id] = previews[f.id];
        setPreviews(keep);
      }
      setPhase('ready');
      setProgressText('');
      applyingRef.current = false;
      try {
        await propsRef.current.onClassifyDone({
          okCount: okIds.length,
          failCount: failures.length,
          failedIds: failures.map((f) => f.id),
          totalCount: okIds.length + failures.length,
          targetId,
        });
      } catch { /* 父层刷新异常不影响弹层内结果展示 */ }
    })();
  };

  const sources = mode === 'merge' ? targets.filter((t) => t.id !== targetId) : [];
  const summary = mergePreview ? previewSummary(mergePreview) : null;
  const conflictText = conflictsText(mergePreview?.conflicts);
  const submitting = phase === 'submitting';

  return (
    <Modal
      title={mode === 'merge' ? '合并锚点' : '归类记忆'}
      onClose={onClose}
      closeDisabled={submitting}
      footer={(
        <>
          <button type="button" className="gov-btn" onClick={onClose} disabled={submitting}>取消</button>
          <button
            type="button"
            className="gov-btn"
            disabled={readOnly || submitting || !targetId}
            onClick={() => { void runPreview(lastFailures?.map((f) => f.id)); }}
          >重新预演</button>
          <button
            type="button"
            className="gov-btn gov-btn--primary"
            disabled={!canSubmit}
            onClick={submit}
          >{mode === 'merge' ? '确认合并' : lastFailures?.length ? '重试未完成项' : '确认归类'}</button>
        </>
      )}
    >
      <p className="anchor-muted">{mode === 'merge' ? '合并只合并分类，不覆盖记忆正文；旧名称保留为别名。' : '归类后沿用剩余期限，不重新计时。'}</p>
      <label className="anchor-field">
        <span>{mode === 'merge' ? '保留的目标锚点' : '目标锚点'}</span>
        <select
          className="gov-select"
          aria-label={mode === 'merge' ? '保留的目标锚点' : '目标锚点'}
          value={targetId}
          disabled={submitting || targets.length === 0}
          onChange={(e) => setTargetId(e.target.value)}
        >
          {targets.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      {targets.length === 0 ? <p className="anchor-empty-note">暂无启用的普通锚点，请先在普通锚点页签注册或启用锚点。</p> : null}
      {mode === 'classify' && ids.length > MAX_CLASSIFY_BATCH ? (
        <p className="anchor-note">单次批量归类最多处理 {MAX_CLASSIFY_BATCH} 条（当前选择 {ids.length} 条），本次处理前 {MAX_CLASSIFY_BATCH} 条，其余请分批操作。</p>
      ) : null}
      {(phase === 'previewing' || progressText) ? <p className="anchor-muted">{progressText || '正在计算影响范围…'}</p> : null}
      {mode === 'merge' ? (
        <div className="anchor-impact">
          {sources.map((s) => (
            <div key={s.id}>{s.name}：{s.counts.active + s.counts.review} 条</div>
          ))}
          <div className="anchor-note">
            目标锚点将有 {targets.reduce((n, t) => n + t.counts.active + t.counts.review, 0)} 条记忆。旧名称保留为别名；已有来源、期限和推送记录保持不变。
          </div>
        </div>
      ) : null}
      {summary ? (
        <div className="anchor-impact" role="status">
          {summary.lines.map((l) => <div key={l}>{l}</div>)}
        </div>
      ) : null}
      {mode === 'classify' && phase !== 'previewing' && (classifyIds.length > 0 || previewErrors.length > 0 || ids.length > 0) ? (
        <div className="anchor-impact" role="status">
          将归类 {classifyIds.length} 条 · 预演不可归类 {previewErrors.length} 条
        </div>
      ) : null}
      {previewErrors.length > 0 ? (
        <ul className="anchor-result-list" aria-label="不可归类明细">
          {previewErrors.slice(0, 10).map((f) => <li key={f.id}>{f.title}：{f.reason}</li>)}
          {previewErrors.length > 10 ? <li>…另有 {previewErrors.length - 10} 条不可归类</li> : null}
        </ul>
      ) : null}
      {lastFailures && lastFailures.length > 0 ? (
        <>
          <div className="anchor-impact" role="status">
            本轮结果：已归类 {lastOkCount} 条，未完成 {lastFailures.length} 条（可点「重试未完成项」或先点「重新预演」刷新剩余项）
          </div>
          <ul className="anchor-result-list" aria-label="未完成明细">
            {lastFailures.map((f) => <li key={f.id}>{f.title}：{f.reason}</li>)}
          </ul>
        </>
      ) : null}
      {conflictText ? <div className="anchor-err" role="alert">{conflictText}</div> : null}
      {err ? <div className="anchor-err" role="alert">{err}</div> : null}
    </Modal>
  );
}
