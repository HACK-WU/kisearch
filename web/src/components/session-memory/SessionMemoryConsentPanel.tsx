/**
 * SessionMemoryConsentPanel.tsx —— 「当前库会话记忆」开关卡的容器（拉取 / 保存 / 二次确认）
 *
 * 后端（`src/lib/session-memory/http.ts`，已存在、本轮不改）：
 *   GET    /api/session-memory/consent?scope=  现值 + cwd
 *   PUT    /api/session-memory/consent         开启 / 调整（档位变化会清空会话记录）
 *   DELETE /api/session-memory/consent         关闭（立即停止注入 / 记录 / 整理并清空会话记录）
 *   GET    /api/session-memory?scope=          概览计数（会话 / 自动记忆 / 待确认 / 48h 到期 / 待处理）
 *
 * 口径：
 *   · 开关**按物理库**生效；视图下后端直接 403 VIEW_NOT_WRITABLE，所以前端判到视图就**不发请求**；
 *   · 未配置代码目录映射时 GET / PUT 都是 409 SESSION_CWD_UNMAPPED —— 读路径据此进入「未配置目录」态，
 *     写路径再兜一次（用户可能在别的页面刚把映射删掉）；
 *   · 保存成功后**无需重启**，下一次 Hook 生效；顺带刷新概览计数（保存会清空会话记录，计数必须跟上）。
 */

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';

import {
  SessionMemoryApiError,
  deleteSessionConsent,
  fetchSessionConsent,
  fetchSessionOverview,
  saveSessionConsent,
} from '@/api/sessionMemoryApi';
import { toast } from '@/components/Toast';
import { useAuth } from '@/lib/authContext';
import { useIsViewName, useScopeList } from '@/lib/hooks';
import { useScope, useScopeValue } from '@/lib/scopeContext';
import {
  applySavedConsent,
  consentReducer,
  consentSaveBlocker,
  createConsentState,
  flagsForMode,
  switchConfirmKind,
  projectEditable,
  type ConfirmKind,
  type ConsentMode,
  type ConsentState,
  type SessionCounts,
} from '@/lib/sessionConsent';

import { SessionMemoryConsentView, type ConsentStatus } from './SessionMemoryConsentView';

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function codeOf(err: unknown): string | undefined {
  return err instanceof SessionMemoryApiError ? err.code : undefined;
}

export interface SessionMemoryConsentPanelProps {
  /**
   * 已保存档位变化（含初次加载）：供「查看流程」读取当前生效档位（只读，不参与开关逻辑）。
   * 值不可信时传 `null`——加载中 / 读取失败（`state` 可能还是上一个库的）/ 视图 / 未配置目录。
   */
  onSavedModeChange?: (mode: ConsentMode | null) => void;
}

export function SessionMemoryConsentPanel({ onSavedModeChange }: SessionMemoryConsentPanelProps): JSX.Element {
  const scope = useScopeValue();
  const { setScope } = useScope();
  const isView = useIsViewName(scope);
  const scopeList = useScopeList();
  const { can, status: authStatus } = useAuth();
  /**
   * 视图判定依赖 `scopeList`：它没就绪时**一个请求都不发** ——
   * 否则会先拿视图名当库名查一次、吃一个 403 VIEW_NOT_WRITABLE，再闪一次「读取失败」。
   */
  const listReady = !scopeList.isPending;

  /** 鉴权未就绪时也先锁住控件：否则会在权限未知时发一个必然 403 的写请求 */
  const readOnly = authStatus === 'loading' || !can('knowledge.write');
  const writeDenied = authStatus !== 'loading' && !can('knowledge.write');

  const [state, setState] = useState<ConsentState>(() => createConsentState(null));
  const [status, setStatus] = useState<ConsentStatus>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cwd, setCwd] = useState<string | null>(null);
  const [counts, setCounts] = useState<SessionCounts | null>(null);
  const [unmapped, setUnmapped] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  /** 等待确认的目标档位：确认后才真正改草稿，取消则保持原档位 */
  const [pendingMode, setPendingMode] = useState<ConsentMode | null>(null);
  const seq = useRef(0);

  const viewMembers = (() => {
    const view = (scopeList.data?.views ?? []).find((v) => v.view === scope);
    if (!view) return [] as string[];
    const missing = new Set(view.missing ?? []);
    return (view.members ?? []).filter((name) => !missing.has(name));
  })();

  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current;
    setStatus('loading');
    setLoadError(null);
    setConfirm(null);
    setPendingMode(null);
    /* 切库 / 重试会让飞行中的写响应作废（submit 的 mine 护栏），保存态也必须一起收掉 */
    setSaving(false);
    if (!listReady) return; // 视图 / 库名还没判定出来：保持骨架，不发请求
    if (isView) {
      // 视图下后端必 403，前端一个请求都不发（否则控制台必出一条 403）
      setUnmapped(false);
      setCwd(null);
      setCounts(null);
      setState(createConsentState(null));
      setStatus('ready');
      return;
    }
    const [consentRes, overviewRes] = await Promise.allSettled([
      fetchSessionConsent(scope),
      fetchSessionOverview(scope),
    ]);
    if (mine !== seq.current) return;
    if (consentRes.status === 'rejected') {
      const err = consentRes.reason;
      if (codeOf(err) === 'SESSION_CWD_UNMAPPED') {
        // 未配置代码目录：没有 cwd 可绑，开关无从谈起 —— 卡顶给引导，不当成「读取失败」
        setUnmapped(true);
        setCwd(null);
        setCounts(null);
        setState(createConsentState(null));
        setStatus('ready');
        return;
      }
      setStatus('error');
      setLoadError(message(err));
      return;
    }
    setUnmapped(false);
    setCwd(consentRes.value.cwd || null);
    setState(createConsentState(consentRes.value.consent));
    setCounts(overviewRes.status === 'fulfilled' ? overviewRes.value.counts : null);
    setStatus('ready');
  }, [scope, isView, listReady]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    /* 只有「读取就绪 + 物理库 + 已映射目录」时 savedMode 才是可信的当前档位 */
    onSavedModeChange?.(status === 'ready' && !isView && !unmapped ? state.savedMode : null);
  }, [status, isView, unmapped, state.savedMode, onSavedModeChange]);

  const submit = useCallback(
    async (kind: 'save' | 'off'): Promise<void> => {
      const flags = kind === 'off' ? null : flagsForMode(state.mode);
      /* 兜底值曾会把 off 写成「只检索」：UI 不可达，但宁可早退也不写错档位 */
      if (kind === 'save' && !flags) return;
      /** 竞态护栏：切库会 bump seq，飞行中的写响应不得把旧库的档位盖到当前卡上 */
      const mine = seq.current;
      setSaving(true);
      try {
        const res =
          kind === 'off'
            ? await deleteSessionConsent(scope)
            : await saveSessionConsent(scope, flags!, projectEditable(state.mode) ? state.project : undefined);
        if (mine !== seq.current) return;
        setState((prev) => applySavedConsent(prev, res.consent));
        setCwd(res.cwd || null);
        setUnmapped(false);
        setConfirm(null);
        toast.push({ tone: 'success', text: '已保存，无需重启，下一次 Hook 生效', autoDismiss: true });
        try {
          // 保存会清空会话记录：计数必须重拉，否则卡片上仍显示旧的会话数
          const overview = await fetchSessionOverview(scope);
          if (mine !== seq.current) return;
          setCounts(overview.counts);
        } catch {
          /* 计数刷新失败不推翻「已保存」这一事实 */
        }
      } catch (err) {
        if (mine !== seq.current) return;
        const code = codeOf(err);
        if (code === 'SESSION_CWD_UNMAPPED') {
          setUnmapped(true);
          toast.push({
            tone: 'danger',
            text: '该知识库还没有配置代码目录映射，请先到「AI 资源 → 代码目录」配置',
            autoDismiss: false,
          });
        } else if (code === 'VIEW_NOT_WRITABLE') {
          toast.push({
            tone: 'danger',
            text: '会话记忆按物理库生效，视图下不可写，请先切回具体知识库',
            autoDismiss: false,
          });
        } else if (code === 'TOKEN_READONLY' || code === 'USER_READONLY') {
          toast.push({
            tone: 'danger',
            text: '需要写权限（knowledge.write）才能修改本库开关',
            autoDismiss: false,
          });
        } else {
          toast.push({ tone: 'danger', text: `保存失败：${message(err)}`, autoDismiss: false });
        }
      } finally {
        if (mine === seq.current) setSaving(false);
      }
    },
    [scope, state.mode, state.project],
  );

  /**
   * 切换档位：只要档位真的变了就先弹二次确认（用户 2026-12-29 要求），
   * 确认后才改草稿；点回当前档位不弹。保存 / 关闭不再重复确认。
   */
  const requestMode = useCallback(
    (next: ConsentMode): void => {
      if (readOnly || isView || unmapped || status !== 'ready' || saving) return;
      /* 确认未决时不允许再改待确认目标（键盘 Tab 能绕到遮罩后的单选） */
      if (confirm) return;
      const need = switchConfirmKind(state, next);
      if (!need) {
        setState((prev) => consentReducer(prev, { type: 'mode', mode: next }));
        return;
      }
      setPendingMode(next);
      setConfirm(need);
    },
    [readOnly, isView, unmapped, status, saving, confirm, state],
  );

  /** 保存 / 关闭的统一入口（切换时已确认过，这里不再重复弹） */
  const request = useCallback(
    (kind: 'save' | 'off'): void => {
      if (readOnly || isView || unmapped || status !== 'ready') return;
      if (confirm) return;
      if (kind === 'save' && consentSaveBlocker(state)) return;
      void submit(kind);
    },
    [readOnly, isView, unmapped, status, confirm, state, submit],
  );

  return (
    <SessionMemoryConsentView
      scope={scope}
      state={state}
      cwd={cwd}
      counts={counts}
      status={status}
      loadError={loadError}
      readOnly={readOnly}
      writeDenied={writeDenied}
      isView={isView}
      viewMembers={viewMembers}
      unmapped={unmapped}
      saving={saving}
      confirm={confirm}
      confirmMode={pendingMode}
      onMode={requestMode}
      onProject={(text) => setState((prev) => consentReducer(prev, { type: 'project', text }))}
      onReset={() => setState((prev) => consentReducer(prev, { type: 'reset' }))}
      onSave={() => request('save')}
      onTurnOff={() => request('off')}
      onConfirm={() => {
        const next = pendingMode;
        setConfirm(null);
        setPendingMode(null);
        if (next) setState((prev) => consentReducer(prev, { type: 'mode', mode: next }));
      }}
      onCancelConfirm={() => {
        setConfirm(null);
        setPendingMode(null);
      }}
      onSwitchScope={(name) => setScope(name)}
      onRetry={() => void load()}
    />
  );
}
