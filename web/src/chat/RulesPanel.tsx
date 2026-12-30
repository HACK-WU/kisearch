/**
 * RulesPanel —— AI 设置 ·「AI 规则」分区（S-03）
 *
 * 设计锚点：`.requirements/ai-rules/AI_RULES_S03_MANAGE_DESIGN.md` §5（界面已在阶段 2.4 确认）
 * 交互基线：`demo/scope-rules/index.html`（同布局 / 同状态 / 同文案）
 *
 * 边界：本组件只做展示与调用 API；字数、配额、视图只读等判定以服务端为准，
 * 前端预校验仅用于即时反馈。导入导出按钮保留位置，S-05 上线后接线。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  ChatApiError,
  createRule,
  deleteRule,
  exportRules,
  getRules,
  getRulesMeta,
  importRules,
  promoteRule,
  resetRule,
  setRuleEnabled,
  updateRule,
} from '@/api/chatApi';
import type {
  RuleView,
  RulesImportResult,
  RulesListView,
  RulesMetaView,
} from '@/api/chatContract';
import type { ScopeInfo } from '@/api/mcpClient';
import { ScopeMultiPicker } from '@/components/ScopeMultiPicker';
import { useScopeValue } from '@/lib/scopeContext';

import '@/styles/ai-rules.css';

type ExpiryChoice = 'permanent' | '1' | '7' | '30' | 'custom';

type ScopeKind = 'kb' | 'view' | 'orphan';

/**
 * 规则页的候选有三种来源：物理库、视图、已删除库（只剩孤儿规则）。
 * ScopeMultiPicker 只消费 `scope` 与调用方注入的徽标；其余字段是共享 ScopeInfo
 * 的类型要求，不参与规则页判断（可写性由服务端门禁与 canWrite 决定）。
 */
function ruleScopeEntry(scope: string, kind: ScopeKind): ScopeInfo {
  return {
    scope,
    kb: kind === 'kb',
    vector: false,
    registered: kind !== 'orphan',
    wikiCount: 0,
    ftsOnlyDocCount: 0,
  };
}

/** 该名字是否在本页候选内（物理库 / 视图 / 孤儿库）；顶栏值可能不可见或已删除 */
function isVisibleRuleScope(meta: RulesMetaView, name: string): boolean {
  if (!name) return false;
  return meta.scopes.includes(name)
    || Object.prototype.hasOwnProperty.call(meta.views, name)
    || meta.orphans.some((o) => o.scope === name);
}

interface FormState {
  id?: string;
  scope: string;
  text: string;
  expiry: ExpiryChoice;
  date: string;
}

type ModalState =
  | { kind: 'form'; form: FormState }
  | { kind: 'delete'; rule: RuleView }
  | { kind: 'import' }
  | { kind: 'export' };

interface ImportState {
  fileName: string;
  pkg: unknown | null;
  preview: RulesImportResult | null;
  mode: 'merge' | 'replace';
  error: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RULE_MAX = 200;

function errText(err: unknown): string {
  if (err instanceof ChatApiError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function relTime(iso: string): string {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (mins < 60) return `${Math.max(1, mins)} 分钟前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function daysLeft(iso: string): number {
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / DAY_MS));
}

function toExpiresAt(form: FormState): string | null {
  if (form.expiry === 'permanent') return null;
  if (form.expiry === 'custom') {
    if (!form.date) throw new Error('请选择到期日期');
    const at = new Date(`${form.date}T23:59:59`);
    if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) {
      throw new Error('到期日期必须晚于今天');
    }
    return at.toISOString();
  }
  return new Date(Date.now() + Number(form.expiry) * DAY_MS).toISOString();
}

/**
 * 内置条目的文案状态三态：
 *   edited === false → 默认（跟随代码升级）
 *   edited === true  → 已修改
 *   edited 缺省      → 自定义（历史/手改数据，服务端保守保留了用户文案但未标记）
 * 不能把缺省显示成「默认」：那会让用户以为注入的是内置文案，且无法从 UI 恢复。
 */
function builtinTextState(rule: RuleView): string {
  if (rule.edited === true) return '已修改';
  if (rule.edited === false) return '默认';
  return '自定义';
}

function metaText(rule: RuleView): string {
  if (rule.builtin === true) {
    return `${rule.enabled === false ? '已禁用' : '已启用'} · ${builtinTextState(rule)}`;
  }
  if (rule.source === 'ai') return `${relTime(rule.createdAt)} · AI 写入`;
  if (rule.expired) return `${fmtDate(rule.createdAt)} 创建`;
  if (rule.expiresAt) return `剩余 ${daysLeft(rule.expiresAt)} 天 · ${fmtDate(rule.expiresAt)} 到期`;
  return `永久 · ${fmtDate(rule.createdAt)} 创建`;
}

export function RulesPanel({ readOnly, locked }: { readOnly: boolean; locked: boolean }): JSX.Element {
  const [meta, setMeta] = useState<RulesMetaView | null>(null);
  const [scope, setScope] = useState('');
  /** 全局规则哨兵值：由 meta 下发，未就绪时为 ''（此时不渲染全局卡） */
  const globalScope = meta?.globalScope ?? '';
  /** 顶栏当前 scope/视图：进入时优先对齐；之后顶栏切换也跟随 */
  const topScope = useScopeValue();
  /** 供异步 meta 回调读取最新值；在 effect 中同步，不在渲染期写 ref */
  const topScopeRef = useRef(topScope);
  const lastTopScope = useRef(topScope);
  useEffect(() => { topScopeRef.current = topScope; }, [topScope]);
  const [list, setList] = useState<RulesListView | null>(null);
  /**
   * 全局规则的独立列表状态。
   *
   * 为什么不复用 `list`：全局卡与按库卡同屏并存，两者是两份独立数据；
   * 共用一个状态会让其中一张卡在另一张加载时闪空。
   */
  const [globalList, setGlobalList] = useState<RulesListView | null>(null);
  /**
   * 全局卡的加载态与错误态必须与 `globalList` 分开。
   *
   * `globalList === null` 单独不能区分「没开始 / 加载中 / 失败」：
   * 若只按 null 渲染「读取全局规则…」，一旦拉取失败（403、网络断、后端 500）
   * 这张卡会**永久**停在加载中——用户看不到错，也没有重试入口。
   */
  const [globalLoading, setGlobalLoading] = useState(false);
  const [globalError, setGlobalError] = useState('');
  /**
   * 内置规则分区默认折叠：内置条目条数随版本增长，全展开会把用户自己的「全局规则」挤出首屏，
   * 用户日常要看/改的是自己写的那几条。折叠只是隐藏列表，不影响注入与启停状态。
   */
  const [builtinExpanded, setBuiltinExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modal, setModal] = useState<ModalState | null>(null);
  const [busy, setBusy] = useState(false);
  const [importState, setImportState] = useState<ImportState>({
    fileName: '',
    pkg: null,
    preview: null,
    mode: 'merge',
    error: '',
  });
  const [exportState, setExportState] = useState<{ target: 'current' | 'all'; includeAi: boolean }>({
    target: 'current',
    includeAi: false,
  });
  const [ioBusy, setIoBusy] = useState(false);

  /** scope 候选：物理库 → 视图 → 孤儿规则所属库；同名以先出现者为准 */
  const ruleScopeKinds = useMemo(() => {
    const kinds = new Map<string, ScopeKind>();
    for (const s of meta?.scopes ?? []) kinds.set(s, 'kb');
    for (const v of Object.keys(meta?.views ?? {})) {
      if (!kinds.has(v)) kinds.set(v, 'view');
    }
    for (const o of meta?.orphans ?? []) {
      if (!kinds.has(o.scope)) kinds.set(o.scope, 'orphan');
    }
    return kinds;
  }, [meta]);

  const ruleScopeOptions = useMemo<ScopeInfo[]>(
    () => [...ruleScopeKinds].map(([name, kind]) => ruleScopeEntry(name, kind)),
    [ruleScopeKinds],
  );

  const flash = useCallback((msg: string): void => {
    setNotice(msg);
    window.setTimeout(() => setNotice(''), 2200);
  }, []);

  const loadRules = useCallback(async (target: string): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      setList(await getRules(target));
    } catch (err) {
      setList(null);
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  /**
   * 全局规则的加载与库规则分开：它不随顶栏 scope 变化，
   * 且失败不能把库规则的错误横幅顶掉（反之亦然）。
   */
  const loadGlobalRules = useCallback(async (target: string): Promise<void> => {
    if (!target) return;
    setGlobalLoading(true);
    setGlobalError('');
    try {
      setGlobalList(await getRules(target));
    } catch (err) {
      /*
       * 不清空已有数据：`null` 在渲染层表示「没有可用数据」，
       * 首次失败时它配合 globalError 出错误卡 + 重试入口（而不是把 null 当加载中永久转圈）；
       * 刷新失败时保留旧列表——屏幕上那几条规则确实仍然存在，只是这次没取到最新值。
       */
      setGlobalError(errText(err));
    } finally {
      setGlobalLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const m = await getRulesMeta();
        if (!alive) return;
        setMeta(m);
        // 优先顶栏当前 scope/视图（用户口径）；不可见（无权限/已删除）时维持原回退
        const preferred = topScopeRef.current;
        const initial = isVisibleRuleScope(m, preferred)
          ? preferred
          : (m.scopes[0] ?? Object.keys(m.views)[0] ?? m.orphans[0]?.scope ?? '');
        setScope(initial);
        if (!initial) setLoading(false);
        // 全局规则与库规则并行拉取：任一失败都不阻塞另一张卡
        if (m.globalScope) void loadGlobalRules(m.globalScope);
      } catch (err) {
        if (!alive) return;
        setError(errText(err));
        setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [loadGlobalRules]);

  /**
   * 顶栏切换时跟随。用 ref 判断「顶栏真的变了」：导入规则后 `setMeta` 会重建
   * `meta`，此时不得把用户在面板内手动选的作用域顶回顶栏值。
   */
  useEffect(() => {
    if (!meta || lastTopScope.current === topScope) return;
    lastTopScope.current = topScope;
    if (isVisibleRuleScope(meta, topScope)) setScope(topScope);
  }, [topScope, meta]);

  useEffect(() => {
    if (scope) void loadRules(scope);
  }, [scope, loadRules]);

  const isView = list?.isView ?? (!!meta && Object.prototype.hasOwnProperty.call(meta.views, scope));
  const isOrphan = !!meta && meta.orphans.some((o) => o.scope === scope);
  const rules = list?.rules ?? [];
  const human = rules.filter((r) => r.source === 'human');
  const ai = rules.filter((r) => r.source === 'ai');
  const usage = list?.usage ?? null;
  const humanChars = usage?.humanChars ?? human.reduce((n, r) => n + r.text.length, 0);
  const aiLimit = usage?.aiLimit ?? 20;
  const over = ai.length > aiLimit;
  const canWrite = !locked && !isView && !isOrphan;

  /* 全局卡：内置规则 + 用户手写全局规则（无 AI 段，Q1 拍板：全局规则只由人维护） */
  const globalRules = globalList?.rules ?? [];
  const builtinRules = globalRules.filter((r) => r.builtin === true);
  const globalHuman = globalRules.filter((r) => r.builtin !== true && r.source === 'human');
  const globalUsage = globalList?.usage ?? null;
  const globalLimit = globalUsage?.humanLimit ?? 2000;
  const globalChars = globalUsage?.humanChars
    ?? globalHuman.reduce((n, r) => n + r.text.length, 0);
  const canWriteGlobal = !locked && !!globalScope;
  const builtinEnabledCount = builtinRules.filter((r) => r.enabled !== false).length;

  /**
   * 全局规则文本集合（含**启用中的**内置规则）：给同文本的库规则打「已被全局覆盖」徽标。
   * 必须排除已禁用的内置条目 —— 后端 loadRulesForScopes 先过滤禁用再去重，
   * 禁用后同文本库规则会重新参与注入，此时仍标「已被覆盖」会误导用户。
   * 归一化后比对，与后端去重（`text.trim()`）同口径；换行已由写入侧归一，这里只 trim。
   */
  const globalTexts = useMemo(
    () => new Set(
      globalRules
        .filter((r) => r.builtin !== true || r.enabled !== false)
        .map((r) => r.text.trim()),
    ),
    [globalRules],
  );

  const updateForm = (patch: Partial<FormState>): void => {
    setModal((prev) => (prev && prev.kind === 'form'
      ? { ...prev, form: { ...prev.form, ...patch } }
      : prev));
  };

  /**
   * 打开表单。
   * `global=true` 表示从全局卡发起：落点固定为全局哨兵，与当前顶栏 scope 无关。
   */
  const openForm = (rule?: RuleView, global = false): void => {
    if (global ? !canWriteGlobal : !canWrite) return;
    const future = new Date(Date.now() + 7 * DAY_MS).toISOString().slice(0, 10);
    const exp = rule?.expiresAt ? new Date(rule.expiresAt) : null;
    const form: FormState = rule
      ? {
        id: rule.id,
        scope: rule.scope,
        text: rule.text,
        expiry: rule.expiresAt ? 'custom' : 'permanent',
        date: exp && exp.getTime() > Date.now() ? fmtDate(rule.expiresAt!) : future,
      }
      : { scope: global ? globalScope : scope, text: '', expiry: 'permanent', date: future };
    setError('');
    setModal({ kind: 'form', form });
  };

  /**
   * 一次写入后按落点刷新对应卡片：全局卡与按库卡各自独立。
   *
   * 落点只可能是两者之一（表单里的 scope 由 `openForm` 决定：全局卡固定传哨兵，
   * 按库卡固定传当前 scope），所以这里不需要第三个分支。
   */
  const refreshAfterWrite = async (targetScope: string): Promise<void> => {
    if (targetScope === globalScope) await loadGlobalRules(globalScope);
    else await loadRules(scope);
  };

  const save = async (): Promise<void> => {
    if (!modal || modal.kind !== 'form') return;
    const form = modal.form;
    const text = form.text.trim();
    if (!text) { setError('规则内容不能为空。'); return; }
    if (text.length > RULE_MAX) { setError(`规则 ${text.length} 字，超过 ${RULE_MAX} 字上限。`); return; }

    let expiresAt: string | null;
    try {
      // 全局规则固定永久（表单里没有有效期项）：不给它算出到期时间，避免到期后所有库一起失效
      expiresAt = form.scope === globalScope ? null : toExpiresAt(form);
    } catch (err) {
      setError(errText(err));
      return;
    }

    setBusy(true);
    setError('');
    try {
      if (form.id) await updateRule(form.id, { text, expiresAt });
      else await createRule({ scope: form.scope, text, expiresAt });
      const targetScope = form.scope || scope;
      setModal(null);
      await refreshAfterWrite(targetScope);
      flash(form.id ? '规则已更新' : '规则已新增');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (rule: RuleView): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await deleteRule(rule.id);
      setModal(null);
      await refreshAfterWrite(rule.scope === globalScope ? globalScope : scope);
      flash('已删除规则');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const promote = async (rule: RuleView): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await promoteRule(rule.id);
      await loadRules(scope);
      flash('已转为人工规则（永久）');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  /** 内置规则启停：禁用只不参与注入与 MCP rules，记录保留 */
  const toggleBuiltin = async (rule: RuleView): Promise<void> => {
    const next = rule.enabled === false;
    setBusy(true);
    setError('');
    try {
      await setRuleEnabled(rule.id, next);
      await loadGlobalRules(globalScope);
      flash(next ? '已启用内置规则' : '已禁用内置规则');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  /** 内置规则恢复默认文案（不改启停） */
  const resetBuiltin = async (rule: RuleView): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await resetRule(rule.id);
      await loadGlobalRules(globalScope);
      flash('已恢复默认内容');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const runImportPreview = async (pkg: unknown, mode: 'merge' | 'replace'): Promise<void> => {
    setIoBusy(true);
    try {
      const preview = await importRules(pkg, mode, true);
      setImportState((prev) => ({ ...prev, preview, error: '' }));
    } catch (err) {
      setImportState((prev) => ({ ...prev, preview: null, error: errText(err) }));
    } finally {
      setIoBusy(false);
    }
  };

  const openImport = (): void => {
    setError('');
    setImportState({ fileName: '', pkg: null, preview: null, mode: 'merge', error: '' });
    setModal({ kind: 'import' });
  };

  const openExport = (): void => {
    setError('');
    setExportState({ target: 'current', includeAi: false });
    setModal({ kind: 'export' });
  };

  const onImportFile = async (file: File | null): Promise<void> => {
    if (!file) return;
    if (file.size > 1024 * 1024) {
      setImportState((prev) => ({
        ...prev, fileName: file.name, pkg: null, preview: null, error: '文件超过 1MB，整单拒绝。',
      }));
      return;
    }
    try {
      const pkg = JSON.parse(await file.text()) as unknown;
      setImportState((prev) => ({ ...prev, fileName: file.name, pkg, preview: null, error: '' }));
      await runImportPreview(pkg, importState.mode);
    } catch (err) {
      setImportState((prev) => ({
        ...prev, fileName: file.name, pkg: null, preview: null, error: errText(err),
      }));
    }
  };

  const changeImportMode = (mode: 'merge' | 'replace'): void => {
    setImportState((prev) => ({ ...prev, mode, preview: null }));
    if (importState.pkg) void runImportPreview(importState.pkg, mode);
  };

  const applyImport = async (): Promise<void> => {
    if (!importState.pkg) return;
    setIoBusy(true);
    setError('');
    try {
      const res = await importRules(importState.pkg, importState.mode, false);
      setModal(null);
      try {
        const m = await getRulesMeta();
        setMeta(m);
      } catch {
        /* meta 刷新是尽力而为：失败不能让「导入已成功」变成一条不可见错误 */
      }
      await loadRules(scope);
      flash(`已导入 ${res.imported} 条规则`);
    } catch (err) {
      setImportState((prev) => ({ ...prev, error: errText(err) }));
    } finally {
      setIoBusy(false);
    }
  };

  const doExport = async (): Promise<void> => {
    setIoBusy(true);
    setError('');
    try {
      const label = exportState.target === 'current' ? scope : 'all';
      const blob = await exportRules(label, exportState.includeAi);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safe = label.replace(/[^a-zA-Z0-9_-]/g, '_') || 'all';
      a.href = url;
      a.download = `ai-rules-${safe}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setModal(null);
      flash('已导出规则');
    } catch (err) {
      setError(errText(err));
    } finally {
      setIoBusy(false);
    }
  };


  /**
   * 作用域选择器与「AI 分析 → 按 scope 映射」共用 ScopeMultiPicker 单选模式：
   * 原生 select 的宽度由最长 option 撑开、容器窄时不收缩（长库名会溢出/截断），
   * 也没有搜索与视图 / 孤儿库状态。这里用徽标补回原先 optgroup 表达的状态。
   */
  const scopeOptionMeta = (info: ScopeInfo): JSX.Element | null => {
    const kind = ruleScopeKinds.get(info.scope);
    if (kind === 'view') return <span className="sp-tag">视图</span>;
    if (kind === 'orphan') return <span className="sp-tag sp-tag--dim-mismatch">库不存在</span>;
    return null;
  };

  const scopeOptionTitle = (info: ScopeInfo): string | undefined => {
    const kind = ruleScopeKinds.get(info.scope);
    if (kind === 'view') {
      const members = meta?.views[info.scope] ?? [];
      return `视图（只读聚合）：${members.join(' + ') || '无成员'}；规则取成员并集，不能直接写入`;
    }
    if (kind === 'orphan') return '知识库已删除：规则保留但不再生效，可删除';
    return undefined;
  };

  const scopePicker = (
    <ScopeMultiPicker
      single
      scopes={ruleScopeOptions}
      value={scope ? [scope] : []}
      onChange={(next) => setScope(next[0] ?? '')}
      ariaLabel="规则所属知识库"
      placeholder="搜索并选择知识库或视图…"
      emptyHint="未选择作用域"
      maxWidth="min(320px, 100%)"
      optionMeta={scopeOptionMeta}
      optionTitle={scopeOptionTitle}
    />
  );

  const counter = isView
    ? `人工 ${human.length} 条 · AI ${ai.length} 条 · 只读`
    : `人工 ${humanChars} / ${usage?.humanLimit ?? 2000} 字 · AI ${ai.length} / ${aiLimit} 条`;

  /**
   * 规则行。
   * `ctx.global` 表示这一行属于全局卡：写入门禁走 `canWriteGlobal`，编辑/删除落点固定在全局哨兵。
   * 内置条目（`rule.builtin`）无删除按钮，改为启停开关 + 编辑 + 恢复默认。
   */
  const row = (rule: RuleView, ctx: { global?: boolean } = {}): JSX.Element => {
    const isGlobalRow = ctx.global === true;
    const writable = isGlobalRow ? canWriteGlobal : canWrite;
    const isBuiltin = rule.builtin === true;
    const builtinEnabled = rule.enabled !== false;
    // 只有库规则会被全局同文本规则覆盖；全局行自身不可能被覆盖
    const shadowed = !isGlobalRow && globalTexts.has(rule.text.trim());
    return (
      <div
        key={rule.id}
        className={`ai-rules__rule${rule.expired ? ' is-expired' : ''}${isBuiltin && !builtinEnabled ? ' is-disabled' : ''}`}
      >
        <div className="ai-rules__rule-main">
          <div className="ai-rules__text">
            {isBuiltin && rule.name ? <><b>{rule.name}</b> · </> : null}
            {rule.text}
          </div>
          <div className="ai-rules__meta">
            <span>{metaText(rule)}</span>
            {isBuiltin && <span className="ai-rules__tag is-global">内置</span>}
            {rule.source === 'ai' && <span className="ai-rules__tag is-ai">AI</span>}
            {isOrphan && !isGlobalRow && <span className="ai-rules__tag is-danger">库不存在</span>}
            {rule.expired && <span className="ai-rules__tag is-warn">已过期</span>}
            {shadowed && <span className="ai-rules__tag is-muted">已被全局覆盖</span>}
          </div>
        </div>
        <div className="ai-rules__rule-acts">
          {isBuiltin ? (
            <>
              <button
                type="button"
                className={`ai-rules__btn is-sm${builtinEnabled ? '' : ' is-primary'}`}
                disabled={!canWriteGlobal || busy}
                aria-pressed={builtinEnabled}
                title={builtinEnabled ? '点击禁用：不参与注入与 MCP rules' : '点击启用'}
                onClick={() => void toggleBuiltin(rule)}
              >
                {builtinEnabled ? '禁用' : '启用'}
              </button>
              <button type="button" className="ai-rules__btn is-sm" disabled={!canWriteGlobal || busy} onClick={() => openForm(rule, true)}>编辑</button>
              {/* edited 缺省（历史/手改数据）也要能恢复默认，否则自定义文案永远回不去 */}
              <button type="button" className="ai-rules__btn is-sm" disabled={!canWriteGlobal || busy || rule.edited === false} onClick={() => void resetBuiltin(rule)}>恢复默认</button>
            </>
          ) : rule.source === 'ai' ? (
            <>
              <button type="button" className="ai-rules__btn is-sm" disabled={!writable || busy} onClick={() => void promote(rule)}>转永久</button>
              <button type="button" className="ai-rules__btn is-sm is-danger" disabled={!writable || busy} onClick={() => { setError(''); setModal({ kind: 'delete', rule }); }}>删除</button>
            </>
          ) : (
            <>
              <button type="button" className="ai-rules__btn is-sm" disabled={!writable || busy} onClick={() => openForm(rule, isGlobalRow)}>{rule.expired ? '编辑并续期' : '编辑'}</button>
              <button type="button" className="ai-rules__btn is-sm is-danger" disabled={!writable || busy} onClick={() => { setError(''); setModal({ kind: 'delete', rule }); }}>删除</button>
            </>
          )}
        </div>
      </div>
    );
  };

  const empty = (title: string, hint: string): JSX.Element => (
    <div className="ai-rules__empty">
      <div className="ai-rules__empty-title">{title}</div>
      <div className="ai-rules__empty-hint">{hint}</div>
    </div>
  );

  return (
    <div className="ai-rules">
      {readOnly && (
        <div className="ai-rules__banner is-warn">
          当前账号为只读：可以查看规则，修改需要管理员写权限（ops.write）。
        </div>
      )}
      {isView && meta && (
        <div className="ai-rules__banner is-info">
          视图「{scope}」= {meta.views[scope]?.join(' + ')}。规则取成员并集，只读；要编辑请切到具体知识库。
        </div>
      )}
      {isOrphan && (
        <div className="ai-rules__banner is-warn">
          这个知识库已被删除。规则保留但不会生效，也不会再被 AI 读取；可以删除。
        </div>
      )}
      {over && (
        <div className="ai-rules__banner is-warn">
          AI 添加 {ai.length}/{aiLimit}，超出 {ai.length - aiLimit} 条：满 1 天的规则会在下次读取时按最早优先淘汰，不满 1 天的保留。
        </div>
      )}
      {error && !modal && <div className="ai-rules__banner is-danger">{error}</div>}

      {/*
        全局规则卡：置于按库卡之上，无作用域下拉、无 AI 段（Q1：只由人维护）。
        meta 未就绪（globalScope 为空）时不渲染，避免出现一张写不进去的空卡。
      */}
      {globalScope && (
        <div className="ai-rules__card">
          <div className="ai-rules__head">
            <div className="ai-rules__title">
              全局规则 <span className="ai-rules__muted">({globalHuman.length})</span>
              <span className="ai-rules__tag is-global">所有知识库</span>
            </div>
            <div className="ai-rules__acts">
              <span className="ai-rules__counter">人工 {globalChars} / {globalLimit} 字</span>
              <button type="button" className="ai-rules__btn is-sm is-primary" disabled={!canWriteGlobal} onClick={() => openForm(undefined, true)}>+ 新增全局规则</button>
            </div>
          </div>
          <div className="ai-rules__subtle">
            对所有知识库生效；与库内规则同文本时以全局为准。Agent 不能写入，只能在此维护。
          </div>
          {globalLoading
            ? empty('读取全局规则…', '正在加载全局规则。')
            : globalError
              ? (
                <div className="ai-rules__empty">
                  <div className="ai-rules__empty-title">读取全局规则失败</div>
                  <div className="ai-rules__empty-hint">{globalError}</div>
                  <div className="ai-rules__empty-hint">
                    <button
                      type="button"
                      className="ai-rules__btn is-sm"
                      onClick={() => void loadGlobalRules(globalScope)}
                    >
                      重试
                    </button>
                  </div>
                </div>
              )
              : (
                <>
                  <div className="ai-rules__section-head">
                    <button
                      type="button"
                      className="ai-rules__section-toggle"
                      aria-expanded={builtinExpanded}
                      aria-controls="ai-rules-builtin-list"
                      onClick={() => setBuiltinExpanded((v) => !v)}
                    >
                      <span className="ai-rules__caret" aria-hidden="true">{builtinExpanded ? '▾' : '▸'}</span>
                      <span className="ai-rules__title">
                        内置规则 <span className="ai-rules__muted">({builtinRules.length} · 启用 {builtinEnabledCount})</span>
                        <span className="ai-rules__tag is-muted">随产品发布 · 不可删除</span>
                      </span>
                    </button>
                    <span className="ai-rules__hint">不占人工配额；可禁用、改内容、恢复默认</span>
                  </div>
                  {builtinExpanded && (
                    <div id="ai-rules-builtin-list">
                      {builtinRules.length === 0
                        ? empty('没有内置规则', '当前版本未提供内置规则。')
                        : <div className="ai-rules__list">{builtinRules.map((r) => row(r, { global: true }))}</div>}
                    </div>
                  )}

                  <div className="ai-rules__section-head">
                    {/* 空 caret 占位：与可折叠分区共用同一左偏移，两个标题左对齐 */}
                    <div className="ai-rules__section-label">
                      <span className="ai-rules__caret" aria-hidden="true" />
                      <span className="ai-rules__title">
                        全局规则 <span className="ai-rules__muted">({globalHuman.length})</span>
                      </span>
                    </div>
                  </div>
                  {globalHuman.length === 0
                    ? empty('还没有全局规则', '写一条所有知识库都该遵守的约定，例如「交付前先跑测试」。')
                    : <div className="ai-rules__list">{globalHuman.map((r) => row(r, { global: true }))}</div>}
                </>
              )}
        </div>
      )}

      <div className="ai-rules__card">
        <div className="ai-rules__scope-row">
          <span className="ai-rules__scope-label">作用域</span>
          {scopePicker}
          <span className="ai-rules__counter">{counter}</span>
        </div>
      </div>

      {loading ? (
        <div className="ai-rules__card">{empty('读取规则…', '正在加载当前知识库的规则。')}</div>
      ) : !scope ? (
        <div className="ai-rules__card">{empty('还没有知识库', '先导入一个知识库，再为它配置规则。')}</div>
      ) : (
        <>
          <div className="ai-rules__card">
            <div className="ai-rules__head">
              <div className="ai-rules__title">
                规则 <span className="ai-rules__muted">({human.length})</span>
                {isOrphan && <span className="ai-rules__tag is-danger">库不存在</span>}
              </div>
              <div className="ai-rules__acts">
                <button type="button" className="ai-rules__btn is-sm" disabled={!canWrite} onClick={openImport}>导入</button>
                <button type="button" className="ai-rules__btn is-sm" onClick={openExport}>导出</button>
                <button type="button" className="ai-rules__btn is-sm is-primary" disabled={!canWrite} onClick={() => openForm()}>+ 新增规则</button>
              </div>
            </div>
            {human.length === 0
              ? empty('还没有人工规则', '人工规则默认永久，可设置有效期。')
              : <div className="ai-rules__list">{human.map((r) => row(r))}</div>}
          </div>

          <div className="ai-rules__card">
            <div className="ai-rules__head">
              <div className="ai-rules__title">
                AI 添加 <span className="ai-rules__muted">({ai.length}{isView ? '' : `/${aiLimit}`})</span>
              </div>
              <span className="ai-rules__hint">临时 · 超 {aiLimit} 条才淘汰；满 1 天后才可被淘汰</span>
            </div>
            {ai.length === 0
              ? empty('还没有 AI 规则', 'agent 通过 MCP 写工具沉淀；默认临时，每库上限 20 条。')
              : <div className="ai-rules__list">{ai.map((r) => row(r))}</div>}
          </div>
        </>
      )}

      {modal?.kind === 'form' && (() => {
        /*
         * 全局规则固定永久：它是跨库约定，给单库那样的 1/7/30 天有效期没有语义
         * （到期后所有库一起失效，没人会预期）。因此这里不渲染有效期控件，
         * 保存时也强制 expiresAt=null。
         */
        const isGlobalForm = modal.form.scope === globalScope;
        return (
        <div className="ai-rules__mask" onClick={() => setModal(null)}>
          <div className="ai-rules__modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="ai-rules__modal-head">
              <b>{modal.form.id ? '编辑规则' : '新增规则'}</b>
              <span className="ai-rules__muted">
                {isGlobalForm ? '全局规则（所有知识库）' : modal.form.scope}
              </span>
            </div>
            <div className="ai-rules__modal-body">
              <label className="ai-rules__field">
                <span>规则内容</span>
                <textarea
                  className="ai-rules__textarea"
                  maxLength={RULE_MAX}
                  placeholder={isGlobalForm
                    ? '例如：交付前先跑测试，不要只跑改动文件。'
                    : '例如：查部署问题优先「部署运维」组。'}
                  value={modal.form.text}
                  onChange={(e) => updateForm({ text: e.target.value })}
                />
                <small className="ai-rules__hint">{modal.form.text.trim().length}/{RULE_MAX} 字 · 中文按 1 字计</small>
              </label>
              {isGlobalForm ? (
                <div className="ai-rules__field">
                  <span>生效范围</span>
                  <div className="ai-rules__subtle">对所有知识库生效，永久有效，只由人维护。</div>
                </div>
              ) : (
                <>
                  <label className="ai-rules__field">
                    <span>有效期</span>
                    <select
                      className="ai-rules__select is-full"
                      value={modal.form.expiry}
                      onChange={(e) => updateForm({ expiry: e.target.value as ExpiryChoice })}
                    >
                      <option value="permanent">永久</option>
                      <option value="1">1 天</option>
                      <option value="7">7 天</option>
                      <option value="30">30 天</option>
                      <option value="custom">自定义日期</option>
                    </select>
                  </label>
                </>
              )}
              {error && <div className="ai-rules__err">{error}</div>}
            </div>
            <div className="ai-rules__modal-foot">
              <button type="button" className="ai-rules__btn" onClick={() => setModal(null)}>取消</button>
              <button type="button" className="ai-rules__btn is-primary" disabled={busy} onClick={() => void save()}>保存</button>
            </div>
          </div>
        </div>
        );
      })()}

      {modal?.kind === 'delete' && (
        <div className="ai-rules__mask" onClick={() => setModal(null)}>
          <div className="ai-rules__modal is-sm" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="ai-rules__modal-head"><b>删除规则</b></div>
            <div className="ai-rules__modal-body">
              <div className="ai-rules__text">{modal.rule.text}</div>
              <div className="ai-rules__hint">删除后不可恢复；AI 规则删除后，下次同类任务需要重新沉淀。</div>
              {error && <div className="ai-rules__err">{error}</div>}
            </div>
            <div className="ai-rules__modal-foot">
              <button type="button" className="ai-rules__btn" onClick={() => setModal(null)}>取消</button>
              <button type="button" className="ai-rules__btn is-danger" disabled={busy} onClick={() => void remove(modal.rule)}>删除</button>
            </div>
          </div>
        </div>
      )}

      {modal?.kind === 'import' && (
        <div className="ai-rules__mask" onClick={() => setModal(null)}>
          <div className="ai-rules__modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="ai-rules__modal-head">
              <b>导入规则</b>
              <span className="ai-rules__muted">JSON · 整单事务</span>
            </div>
            <div className="ai-rules__modal-body">
              <div className="ai-rules__field">
                <span>选择文件</span>
                <input
                  type="file"
                  accept="application/json,.json"
                  onChange={(e) => void onImportFile(e.target.files?.[0] ?? null)}
                />
                <div className="ai-rules__hint">
                  {importState.fileName || '未选择文件'} · 文件 ≤1MB、≤5000 条、单条 ≤200 字、每库 ≤2000 字
                </div>
              </div>

              {importState.preview && (
                <div className="ai-rules__counts">
                  <div><b>{importState.preview.scopes}</b> 个库</div>
                  <div>新增 <b>{importState.preview.imported}</b> 条</div>
                  <div>跳过 <b>{importState.preview.skippedDuplicate}</b> 条（同库同文本已存在）</div>
                  <div>跳过 AI 规则 <b>{importState.preview.skippedAi}</b> 条（不导入）</div>
                  <div>已过期 <b>{importState.preview.expired}</b> 条（保留并标注）</div>
                  {importState.preview.orphanScopes.length > 0 && (
                    <div>
                      库不存在 <b>{importState.preview.orphanScopes.reduce((n, o) => n + o.count, 0)}</b> 条（含在新增内）
                    </div>
                  )}
                </div>
              )}

              <div className="ai-rules__field">
                <span>导入方式</span>
                <label className="ai-rules__radio">
                  <input
                    type="radio"
                    checked={importState.mode === 'merge'}
                    onChange={() => changeImportMode('merge')}
                  />
                  合并（推荐）
                </label>
                <label className="ai-rules__radio">
                  <input
                    type="radio"
                    checked={importState.mode === 'replace'}
                    onChange={() => changeImportMode('replace')}
                  />
                  覆盖目标库人工规则
                </label>
                <div className="ai-rules__hint">覆盖只清包内出现的库的人工规则，AI 规则不动。</div>
              </div>

              {importState.error && <div className="ai-rules__err">{importState.error}</div>}
            </div>
            <div className="ai-rules__modal-foot">
              <button type="button" className="ai-rules__btn" onClick={() => setModal(null)}>取消</button>
              <button
                type="button"
                className="ai-rules__btn is-primary"
                disabled={!importState.preview || ioBusy}
                onClick={() => void applyImport()}
              >
                确认导入{importState.preview ? ` ${importState.preview.imported} 条` : ''}
              </button>
            </div>
          </div>
        </div>
      )}

      {modal?.kind === 'export' && (
        <div className="ai-rules__mask" onClick={() => setModal(null)}>
          <div className="ai-rules__modal is-sm" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="ai-rules__modal-head">
              <b>导出规则</b>
              <span className="ai-rules__muted">JSON</span>
            </div>
            <div className="ai-rules__modal-body">
              <div className="ai-rules__field">
                <span>范围</span>
                <label className="ai-rules__radio">
                  <input
                    type="radio"
                    checked={exportState.target === 'current'}
                    onChange={() => setExportState((prev) => ({ ...prev, target: 'current' }))}
                  />
                  当前库 {scope}
                </label>
                <label className="ai-rules__radio">
                  <input
                    type="radio"
                    checked={exportState.target === 'all'}
                    onChange={() => setExportState((prev) => ({ ...prev, target: 'all' }))}
                  />
                  全部库
                </label>
              </div>
              <div className="ai-rules__field">
                <span>内容</span>
                <label className="ai-rules__radio">
                  <input
                    type="checkbox"
                    checked={exportState.includeAi}
                    onChange={(e) => setExportState((prev) => ({ ...prev, includeAi: e.target.checked }))}
                  />
                  包含 AI 临时规则
                </label>
              </div>
              <div className="ai-rules__hint">
                {exportState.target === 'current'
                  ? `预计 ${(list?.rules ?? []).filter((r) => r.builtin !== true && (exportState.includeAi || r.source === 'human')).length} 条`
                  : '全部库'}
                {' · '}单包 ≤5000 条 / 1MB，超出请按库导出
              </div>
              {error && <div className="ai-rules__err">{error}</div>}
            </div>
            <div className="ai-rules__modal-foot">
              <button type="button" className="ai-rules__btn" onClick={() => setModal(null)}>取消</button>
              <button type="button" className="ai-rules__btn is-primary" disabled={ioBusy} onClick={() => void doExport()}>
                导出 JSON
              </button>
            </div>
          </div>
        </div>
      )}

      {notice && <div className="ai-rules__toast">{notice}</div>}
    </div>
  );
}
