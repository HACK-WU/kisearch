/**
 * SessionMemoryConsentView.tsx —— 「当前库会话记忆」开关卡的**呈现层**（无数据请求）
 *
 * 容器 `SessionMemoryConsentPanel` 负责拉取 / 保存 / 二次确认；本组件只按 props 渲染，
 * 因此可以纯 SSR 做结构断言（四档齐全与顺序、只读真 disabled、视图态 / 未配置目录态文案、
 * 700 字计数与超限、确认弹窗文案）。
 *
 * 硬口径：
 *   · 只读（无 `knowledge.write` 或鉴权未就绪）：**不渲染**保存 / 关闭按钮，单选与 textarea 真 `disabled`；
 *   · 视图 scope：整卡禁用 + 「切回物理库」（视图只读，会话记忆按物理库生效）；
 *   · 未配置代码目录：卡顶告警条 + 去配置链接 + 保存禁用（运行时 409 由容器兜底）。
 */

import { useRef, useState, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import { Notice } from '@/components/Notice';
import { Icon } from '@/components/icons';
import { useDialogA11y } from '@/lib/useDialogA11y';
import { FLOW_PREVIEW } from '@/lib/sessionMemoryFlow';
import { SessionMemoryFlowCompareDialog, SessionMemoryFlowDialog } from './SessionMemoryFlowPreview';

import {
  CONSENT_MODES,
  COUNT_ITEMS,
  PROJECT_MAX,
  backendValueText,
  confirmCopy,
  consentSaveBlocker,
  isConsentDirty,
  modeLabel,
  projectEditable,
  projectLength,
  type ConfirmKind,
  type ConsentMode,
  type ConsentState,
  type SessionCounts,
} from '@/lib/sessionConsent';

export type ConsentStatus = 'loading' | 'ready' | 'error';

export interface SessionMemoryConsentViewProps {
  /** 当前顶栏选中的库名（视图时也是视图名） */
  scope: string;
  state: ConsentState;
  cwd: string | null;
  counts: SessionCounts | null;
  status: ConsentStatus;
  loadError: string | null;
  /** 无写权限或鉴权未就绪：只能看 */
  readOnly: boolean;
  /** 鉴权已就绪但确实没有 `knowledge.write`（与「鉴权中」区分文案） */
  writeDenied: boolean;
  isView: boolean;
  /** 视图成员（用于「切回物理库」；未知时为空数组） */
  viewMembers: readonly string[];
  /** 该库未配置代码目录映射（GET / PUT 都会 409 SESSION_CWD_UNMAPPED） */
  unmapped: boolean;
  saving: boolean;
  confirm: ConfirmKind | null;
  /** 正在等待确认的目标档位（切换确认的标题用） */
  confirmMode?: ConsentMode | null;
  onMode: (mode: ConsentMode) => void;
  onProject: (text: string) => void;
  onReset: () => void;
  onSave: () => void;
  onTurnOff: () => void;
  onConfirm: () => void;
  onCancelConfirm: () => void;
  onSwitchScope: (name: string) => void;
  onRetry: () => void;
}

function ConfirmDialog(props: {
  kind: ConfirmKind;
  mode?: ConsentMode | null;
  /** 当前项目简介草稿：目标档位会把它从后端下线时，确认文案必须先说清楚 */
  project: string;
  saving: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): JSX.Element {
  const { kind, mode, project, saving, onConfirm, onCancel } = props;
  const copy = confirmCopy(kind, mode, project);
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  /** 保存中不许用 Esc 取消（写请求已在飞） */
  useDialogA11y(dialogRef, { onClose: () => { if (!saving) onCancel(); }, initialFocusRef: cancelRef });
  const content = (
    <div className="smp-consent-confirm-root">
      <div className="smp-consent-confirm__scrim" onClick={onCancel} />
      <div ref={dialogRef} className="smp-consent-confirm" role="dialog" aria-modal="true" aria-label={copy.title}>
        <h4 className="smp-consent-confirm__title">
          <Icon name="warn" className="ki-icon ki-icon--sm" />
          {copy.title}
        </h4>
        <p className="smp-consent-confirm__text">{copy.text}</p>
        <div className="smp-consent-confirm__actions">
          <button ref={cancelRef} type="button" className="ki-btn ki-btn--secondary ki-btn--small" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="ki-btn ki-btn--danger ki-btn--small"
            disabled={saving}
            onClick={onConfirm}
          >
            {saving ? '处理中…' : copy.okLabel}
          </button>
        </div>
      </div>
    </div>
  );
  // SSR（结构断言）没有 document：直接内联渲染，浏览器里才挂到 body
  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}

export function SessionMemoryConsentView(props: SessionMemoryConsentViewProps): JSX.Element {
  const {
    scope,
    state,
    cwd,
    counts,
    status,
    loadError,
    readOnly,
    writeDenied,
    isView,
    viewMembers,
    unmapped,
    saving,
    confirm,
    confirmMode,
    onMode,
    onProject,
    onReset,
    onSave,
    onTurnOff,
    onConfirm,
    onCancelConfirm,
    onSwitchScope,
    onRetry,
  } = props;

  /** 流程预览浮层（只读演示）：null=关；flow=某档流程；compare=四档对比 */
  const [flowPreview, setFlowPreview] = useState<null | { kind: 'flow'; mode: ConsentMode } | { kind: 'compare' }>(null);

  const dirty = isConsentDirty(state);
  const blocker = consentSaveBlocker(state);
  const editable = projectEditable(state.mode);
  const projectLen = projectLength(state.project);
  const projectOver = editable && projectLen > PROJECT_MAX;

  /** 单选 / textarea 的总闸门：只读、视图、加载中、保存中都不能改 */
  const controlsDisabled = readOnly || isView || status !== 'ready' || saving;
  /** 保存 / 关闭的额外闸门：未配置目录、超限、无改动 */
  const saveDisabled = controlsDisabled || unmapped || !!blocker || !dirty;
  const canWrite = !readOnly && !isView;
  /** 预览浮层里的「当前」/高亮列只在读取就绪时可信（加载中 / 失败时 state 可能是旧值） */
  const knownSavedMode = status === 'ready' ? state.savedMode : null;

  const badges: ReactNode[] = [
    <span key="mode" className={`smp-badge${state.savedMode === 'off' ? '' : ' smp-badge--info'}`}>
      {isView ? '视图' : modeLabel(state.savedMode)}
    </span>,
  ];
  if (writeDenied) badges.push(<span key="ro" className="smp-badge smp-badge--warn">只读</span>);
  if (dirty && canWrite) badges.push(<span key="dirty" className="smp-badge smp-badge--warn">未保存</span>);

  return (
    <section className="smp-consent" aria-label="当前库会话记忆">
      <header className="smp-consent__head">
        <h3 className="smp-h3">
          <Icon name="brain" className="ki-icon" />
          当前库会话记忆
        </h3>
        <button
          type="button"
          className="ki-btn ki-btn--ghost ki-btn--small smp-consent__compare"
          onClick={() => setFlowPreview({ kind: 'compare' })}
        >
          <Icon name="compare" className="ki-icon ki-icon--sm" />
          {FLOW_PREVIEW.compareAction}
        </button>
        <span className="smp-chip">{scope}</span>
        <small className="smp-consent__note">仅对本库生效</small>
        <span className="smp-consent__badges smp-push">{badges}</span>
      </header>

      {isView ? (
        <Notice tone="info" title="会话记忆按物理库生效，视图下不可写" className="smp-consent__notice">
          当前选中的是视图「{scope}」。请切回具体知识库后再开关会话记忆。
          <div className="smp-consent__notice-actions">
            {viewMembers.length > 0 ? (
              viewMembers.slice(0, 3).map((name) => (
                <button
                  key={name}
                  type="button"
                  className="ki-btn ki-btn--secondary ki-btn--small"
                  onClick={() => onSwitchScope(name)}
                >
                  切回物理库「{name}」
                </button>
              ))
            ) : (
              <small className="smp-sub">视图成员未知，请在顶栏切换到具体知识库。</small>
            )}
          </div>
        </Notice>
      ) : null}

      {unmapped && !isView ? (
        <Notice tone="warn" title="该知识库还没有配置代码目录映射" className="smp-consent__notice">
          会话记忆要绑定工作目录才能开启。请先在「AI 资源 → 代码目录」里为「{scope}」配置目录。
          <div className="smp-consent__notice-actions">
            <Link className="ki-btn ki-btn--secondary ki-btn--small" to="/settings/ai?cap=shared">
              去 AI 资源配置
            </Link>
          </div>
        </Notice>
      ) : null}

      {readOnly ? (
        <p className="smp-consent__ro" role="status">
          {writeDenied
            ? '需要写权限（knowledge.write）才能修改本库开关。'
            : '正在确认权限，暂不可修改。'}
        </p>
      ) : null}

      {status === 'error' ? (
        <Notice tone="danger" title="读取本库会话记忆设置失败" className="smp-consent__notice">
          {loadError ?? '未知错误'}
          <div className="smp-consent__notice-actions">
            <button type="button" className="ki-btn ki-btn--secondary ki-btn--small" onClick={onRetry}>
              重试
            </button>
          </div>
        </Notice>
      ) : null}

      {status === 'loading' ? (
        <div className="smp-consent__skeleton" aria-hidden="true">
          <span className="smp-consent__skeleton-bar" />
          <span className="smp-consent__skeleton-bar" />
          <span className="smp-consent__skeleton-bar" />
        </div>
      ) : status === 'error' ? null : (
        <>
          <div className="smp-consent__modes" role="radiogroup" aria-label="会话记忆模式">
            {CONSENT_MODES.map((meta) => (
              <label
                key={meta.key}
                className={`smp-consent__mode${state.mode === meta.key ? ' is-selected' : ''}`}
              >
                <input
                  type="radio"
                  className="smp-consent__radio"
                  name="smp-consent-mode"
                  value={meta.key}
                  checked={state.mode === meta.key}
                  disabled={controlsDisabled}
                  onChange={() => onMode(meta.key)}
                />
                <span className="smp-consent__mode-body">
                  <b className="smp-consent__mode-title">{meta.title}</b>
                  <small className="smp-consent__mode-desc">{meta.desc}</small>
                </span>
              </label>
            ))}
          </div>

          <p className="smp-consent__backend" role="status">
            {backendValueText(state.mode)}
          </p>

          <div className="smp-consent__field">
            <label className="smp-consent__field-label" htmlFor="smp-consent-project">
              项目简介
              <small className="smp-consent__field-hint">（≤ {PROJECT_MAX} 字，注入场景判断提示词）</small>
            </label>
            <textarea
              id="smp-consent-project"
              className="smp-consent__textarea"
              spellCheck={false}
              value={state.project}
              disabled={controlsDisabled || !editable}
              aria-invalid={projectOver || undefined}
              onChange={(e) => onProject(e.target.value)}
            />
            <div className="smp-consent__meter">
              <span className={`smp-consent__count${projectOver ? ' is-error' : ''}`} role="status">
                {projectLen} / {PROJECT_MAX} 字
              </span>
              <small className="smp-sub">
                {editable ? (projectOver ? blocker : '保存后下一次场景判断使用') : '开启场景判断后才注入'}
              </small>
            </div>
          </div>

          <div className="smp-consent__cwd">
            <span className="smp-consent__cwd-label">代码目录</span>
            <code className="smp-consent__cwd-value">{cwd ?? '未配置'}</code>
            <Link className="smp-link smp-push" to="/settings/ai?cap=shared">
              去 AI 资源配置
            </Link>
          </div>

          <dl className="smp-consent__counts">
            {COUNT_ITEMS.map((item) => (
              <div key={item.key} className="smp-consent__count-item" title={item.hint}>
                <dt>{item.label}</dt>
                <dd>{counts ? counts[item.key] : '—'}</dd>
              </div>
            ))}
          </dl>

          {canWrite ? (
            <div className="smp-consent__actions">
              <button
                type="button"
                className="ki-btn ki-btn--ghost ki-btn--small"
                disabled={controlsDisabled || !dirty}
                onClick={onReset}
              >
                <Icon name="refresh" className="ki-icon ki-icon--sm" />
                撤销修改
              </button>
              {state.mode === 'off' ? (
                <button
                  type="button"
                  className={`ki-btn ki-btn--danger ki-btn--small smp-push${dirty ? ' smp-consent__action--dirty' : ''}`}
                  disabled={saveDisabled}
                  onClick={onTurnOff}
                >
                  <Icon name="trash" className="ki-icon ki-icon--sm" />
                  {saving ? '关闭中…' : '关闭会话记忆'}
                </button>
              ) : (
                <button
                  type="button"
                  className={`ki-btn ki-btn--primary ki-btn--small smp-push${dirty ? ' smp-consent__action--dirty' : ''}`}
                  disabled={saveDisabled}
                  onClick={onSave}
                >
                  <Icon name="check" className="ki-icon ki-icon--sm" />
                  {saving ? '保存中…' : '保存设置'}
                </button>
              )}
            </div>
          ) : null}
        </>
      )}

      {confirm ? (
        <ConfirmDialog kind={confirm} mode={confirmMode ?? null} project={state.project} saving={saving} onConfirm={onConfirm} onCancel={onCancelConfirm} />
      ) : null}

      {flowPreview?.kind === 'flow' ? (
        <SessionMemoryFlowDialog
          initialMode={flowPreview.mode}
          currentMode={knownSavedMode}
          onClose={() => setFlowPreview(null)}
        />
      ) : null}
      {flowPreview?.kind === 'compare' ? (
        <SessionMemoryFlowCompareDialog
          activeMode={knownSavedMode}
          onPickMode={(mode) => setFlowPreview({ kind: 'flow', mode })}
          onClose={() => setFlowPreview(null)}
        />
      ) : null}
    </section>
  );
}
