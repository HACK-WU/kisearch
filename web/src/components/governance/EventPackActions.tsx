/**
 * EventPackActions.tsx —— 事件页「导入事件」/「导出事件」弹窗（2026-12-28）。
 *
 * 视觉与结构与记忆页的导入导出弹窗对齐（MemoryPackModals）：
 *   · 导出：单选卡片（全部事件 / 当前事件）+ 说明块 + 右下主按钮；
 *   · 导入：虚线拖拽上传区 → 已选文件条 → 导入结果统计卡 / 冲突处理 / 错误列表。
 * 口径：视图 / 多库聚合下禁用（`scope=null`）；只读 / 无 knowledge.write 账号不提供导入确认。
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/icons';
import { Notice } from '@/components/Notice';
import { toast } from '@/components/Toast';
import {
  EVENT_PACK_MAX_BYTES,
  exportEventPack,
  importEventPack,
  type EventPackResult,
} from '@/api/governanceApi';
import { fileToBase64 } from '@/lib/fileBase64';
import '@/styles/governance.css';
import '@/styles/memory.css';

interface Props {
  scope: string | null;
  current: { id: string; title: string } | null;
  canWrite: boolean;
  refresh: () => void;
}

function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function EventPackActions({ scope, current, canWrite, refresh }: Props): JSX.Element {
  const [mode, setMode] = useState<'import' | 'export' | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [single, setSingle] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<EventPackResult | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  /** 「导入 / 导出」共用入口的下拉菜单（事件 #30：两个流程收进同一入口，流程本身不变） */
  const [menuOpen, setMenuOpen] = useState(false);
  const packTriggerRef = useRef<HTMLButtonElement | null>(null);
  const packMenuRef = useRef<HTMLSpanElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const hint = !scope ? '请先切换到单个知识库' : undefined;
  const conflicts = result?.conflicts ?? [];

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = (): void => setMenuOpen(false);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      setMenuOpen(false);
      /* Esc 关菜单把焦点还给触发按钮（键盘不至于掉到页面开头） */
      packTriggerRef.current?.focus();
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', onKey);
    /* 打开后焦点进第一项可用菜单项 */
    packMenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  function reset(): void {
    setMode(null);
    setResult(null);
    setFile(null);
    setError('');
    setChoices({});
    setSingle(false);
  }

  function close(): void {
    if (busy) return;
    reset();
  }

  useEffect(() => {
    if (!mode) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) reset();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mode, busy]);

  function pickFile(f: File | undefined): void {
    if (!f) return;
    setFile(f);
    setResult(null);
    setError('');
    setChoices({});
  }

  async function run(): Promise<void> {
    if (!scope || busy) return;
    setError('');
    setBusy(true);
    try {
      if (mode === 'export') {
        const { bytes } = await exportEventPack(scope, single && current ? current.id : undefined);
        const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/zip' }));
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = 'events-' + scope + (single && current ? '-' + current.id : '') + '.zip';
          link.rel = 'noopener';
          document.body.appendChild(link);
          link.click();
          link.remove();
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 30000);
        }
        toast.push({
          tone: 'success',
          text: single && current ? `已导出当前事件：${current.title}` : `已导出当前库全部事件`,
          autoDismiss: true,
        });
        // 导出成功时 busy 仍为 true（finally 才复位），close() 的忙态守卫会拦住，这里直接重置。
        reset();
      } else if (file) {
        if (file.size > EVENT_PACK_MAX_BYTES) {
          throw Error(`文件超过 ${Math.round(EVENT_PACK_MAX_BYTES / 1024 / 1024)} MB，请分事件导出`);
        }
        const contentBase64 = await fileToBase64(file);
        if (!contentBase64) throw Error('无法读取所选文件，请重试');
        const next = await importEventPack(scope, file.name, contentBase64, choices);
        // 冲突确认是第二次请求，只处理已选事件：把两轮计数合并，避免覆盖首轮统计。
        const merged: EventPackResult = result
          ? {
              created: result.created + next.created,
              updated: result.updated + next.updated,
              unchanged: result.unchanged + next.unchanged,
              conflicts: next.conflicts,
              errors: [...result.errors, ...next.errors],
            }
          : next;
        setResult(merged);
        setChoices({});
        if (merged.created || merged.updated) {
          refresh();
          toast.push({
            tone: merged.errors.length || merged.conflicts.length ? 'warn' : 'success',
            text: `导入完成：新增 ${merged.created}、更新 ${merged.updated}${merged.conflicts.length ? `、冲突 ${merged.conflicts.length}` : ''}${merged.errors.length ? `、失败 ${merged.errors.length}` : ''}`,
            autoDismiss: true,
          });
        }
      }
    } catch (e) {
      setError((e as Error).message || '操作失败');
    } finally {
      setBusy(false);
    }
  }

  function renderError(): JSX.Element | null {
    return error ? <p className="mem-map-form__err" role="alert">{error}</p> : null;
  }

  function renderExportModal(): JSX.Element {
    return (
      <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
        <div className="gov-modal mem-map-modal" role="dialog" aria-modal="true" aria-labelledby="eventPackTitle">
          <div className="gov-modal__head">
            <span id="eventPackTitle">导出事件 · {scope}</span>
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭导出" disabled={busy} onClick={close}>✕</button>
          </div>
          <div className="gov-modal__body">
            <div className="mem-map-form">
              <div className="gov-stage-picker">
                <button
                  type="button"
                  className="gov-stage-option"
                  aria-pressed={!single}
                  onClick={() => setSingle(false)}
                >
                  <span className="gov-stage-option__dot" />
                  <span>当前库全部事件（含已关闭事件）</span>
                  <span className="gov-stage-option__tag">{!single ? '已选' : ''}</span>
                </button>
                {current ? (
                  <button
                    type="button"
                    className="gov-stage-option"
                    aria-pressed={single}
                    onClick={() => setSingle(true)}
                  >
                    <span className="gov-stage-option__dot" />
                    <span>当前事件 · {current.title}</span>
                    <span className="gov-stage-option__tag">{single ? '已选' : ''}</span>
                  </button>
                ) : null}
              </div>
              <Notice tone="info" slim title="事件包里有什么">
                压缩包包含关联文档正文、隐藏内容、阶段记录和 AI 历史。参考文档仅保留引用。请确认接收方有权查看。
              </Notice>
              {renderError()}
            </div>
          </div>
          <div className="gov-modal__foot">
            <button type="button" className="gov-btn" disabled={busy} onClick={close}>取消</button>
            <button type="button" className="gov-btn gov-btn--primary" disabled={busy || !scope} onClick={() => void run()}>
              {busy ? '导出中…' : '下载事件包'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  function renderImportModal(): JSX.Element {
    return (
      <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
        <div className="gov-modal mem-map-modal" role="dialog" aria-modal="true" aria-labelledby="eventPackTitle">
          <div className="gov-modal__head">
            <span id="eventPackTitle">导入事件 · {scope}</span>
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭导入" disabled={busy} onClick={close}>✕</button>
          </div>
          <div className="gov-modal__body">
            <div className="mem-map-form">
              <p className="gov-hint" style={{ margin: 0 }}>
                导入到当前库 <code>{scope}</code>。按事件 id 幂等合并：同 id 按更新时间合并，本地与来源都改过时保留本地并等待你选择。
              </p>
              {!file ? (
                <div
                  className="mem-upload"
                  role="button"
                  tabIndex={0}
                  aria-label="选择事件包"
                  onClick={() => fileRef.current?.click()}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
                  onDragOver={(e) => { e.preventDefault(); }}
                  onDrop={(e) => {
                    e.preventDefault();
                    pickFile(e.dataTransfer.files?.[0]);
                  }}
                >
                  <div className="mem-upload__icon"><Icon name="file" /></div>
                  <span className="mem-upload__title">点击选择或拖入事件包</span>
                  <span className="mem-upload__desc">
                    支持 .zip / .tar.gz / .tgz / .json（_event-dir.json），最大 {Math.round(EVENT_PACK_MAX_BYTES / 1024 / 1024)} MB<br />
                    （由「导出事件」生成，或 Wiki 导出目录中的 events/_event-dir.json）。
                  </span>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".zip,.tar,.gz,.tgz,.tar.gz,application/zip,application/gzip,.json,application/json"
                    style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
                    onChange={(e) => {
                      pickFile(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                </div>
              ) : (
                <>
                  <div className="mem-file">
                    <span className="mem-file__name" title={file.name}>{file.name}</span>
                    <span className="mem-file__meta">{fmtSize(file.size)}</span>
                    <button
                      type="button"
                      className="mem-file__x"
                      disabled={busy}
                      onClick={() => { setFile(null); setResult(null); setError(''); setChoices({}); }}
                    >移除</button>
                  </div>
                  {result ? (
                    <>
                      <div className="mem-import-kv">
                        <div className="mem-import-kv__cell">
                          <div className="mem-import-kv__label">新增</div>
                          <div className="mem-import-kv__val">{result.created}</div>
                        </div>
                        <div className="mem-import-kv__cell">
                          <div className="mem-import-kv__label">更新</div>
                          <div className="mem-import-kv__val">{result.updated}</div>
                        </div>
                        <div className="mem-import-kv__cell">
                          <div className="mem-import-kv__label">未变 / 冲突 / 失败</div>
                          <div className="mem-import-kv__val">
                            {result.unchanged} / {conflicts.length} / {result.errors.length}
                          </div>
                        </div>
                      </div>
                      {conflicts.length > 0 ? (
                        <div className="event-pack-conflicts">
                          {conflicts.map((c) => (
                            <div className="event-pack-conflict" key={c.id}>
                              <div className="event-pack-conflict__head">
                                <strong>{c.localTitle === c.title ? c.title : `${c.localTitle} → ${c.title}`}</strong>
                                <span className="gov-hint">差异涉及 {c.differences.join('、')}</span>
                              </div>
                              <span className="gov-hint">
                                本地 {new Date(c.local).toLocaleString()} · 来源 {new Date(c.incoming).toLocaleString()}
                              </span>
                              <select
                                className="gov-select"
                                aria-label={`处理冲突：${c.title}`}
                                disabled={busy}
                                value={choices[c.id] ?? ''}
                                onChange={(e) => setChoices({ ...choices, [c.id]: e.target.value })}
                              >
                                <option value="">请选择处理方式</option>
                                <option value={'keep:' + c.token}>保留本地</option>
                                <option value={'replace:' + c.token}>使用来源覆盖本地</option>
                              </select>
                            </div>
                          ))}
                        </div>
                      ) : null}
                      {result.errors.length > 0 ? (
                        <ul className="mem-import-errors">
                          {result.errors.slice(0, 8).map((e, i) => (
                            <li key={`${e.path}-${i}`}><code>{e.path}</code>：{e.error}</li>
                          ))}
                          {result.errors.length > 8 ? <li>… 另有 {result.errors.length - 8} 条失败</li> : null}
                        </ul>
                      ) : null}
                    </>
                  ) : (
                    <p className="gov-hint" style={{ margin: 0 }}>
                      无冲突的事件直接导入。有冲突时保留本地，等待你选择。
                    </p>
                  )}
                </>
              )}
              <Notice tone="info" slim title="导入如何识别">
                解包识别到事件包（或 Wiki 中的 <code>events/_event-dir.json</code>）后，按事件 id 合并事件信息、关联文档、阶段历史与 AI 历史；
                参考文档仅保留引用，不会带入来源库的其他文档；不迁移运行任务或本机工作区。
              </Notice>
              {renderError()}
            </div>
          </div>
          <div className="gov-modal__foot">
            <button type="button" className="gov-btn" disabled={busy} onClick={close}>{result ? '关闭' : '取消'}</button>
            {(!result || conflicts.length > 0) && (
              <button
                type="button"
                className="gov-btn gov-btn--primary"
                disabled={busy || !file || conflicts.some((c) => !choices[c.id])}
                onClick={() => void run()}
              >
                {busy ? '处理中…' : conflicts.length ? '确认处理' : '导入事件'}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const modal = mode === 'export' ? renderExportModal() : mode === 'import' ? renderImportModal() : null;

  return (
    <>
      <span className="gov-dd gov-pack-dd">
        <button
          type="button"
          className="gov-btn gov-btn--sm"
          ref={packTriggerRef}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(e) => { e.stopPropagation(); setMenuOpen((v) => !v); }}
        >
          导入 / 导出 ▾
        </button>
        {menuOpen ? (
          <span className="gov-dd__menu" role="menu" ref={packMenuRef} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="gov-dd__item"
              role="menuitem"
              disabled={!scope || !canWrite}
              title={hint || (!canWrite ? '需要写权限' : '导入事件压缩包')}
              onClick={() => { setMenuOpen(false); setMode('import'); }}
            >
              导入事件
            </button>
            <button
              type="button"
              className="gov-dd__item"
              role="menuitem"
              disabled={!scope}
              title={hint ?? '导出当前库或当前事件的事件包'}
              onClick={() => { setMenuOpen(false); setMode('export'); }}
            >
              导出事件
            </button>
          </span>
        ) : null}
      </span>
      {modal ? createPortal(modal, document.body) : null}
    </>
  );
}
