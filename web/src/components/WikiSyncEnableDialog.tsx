/**
 * WikiSyncEnableDialog.tsx —— 「一键开启 Wiki 回写」二次确认弹窗（REQ-20261223-001）
 *
 * 与 `WikiWritebackDialog` / `DocMoveDialog` 同构的三条约束：
 *   - **打开即预检**：自动生成的目标路径、是否已开启、数据源冲突、是否只读，必须在用户点
 *     「确认开启」之前拿到（由后端 `GET /api/wiki-sync/preview?scope=` 算，不前端猜路径）；
 *   - **副作用写在弹窗里**：写出到哪个目录、写入哪段配置、首次全量导出（同名文件不覆盖）、
 *     只读库将自动解除只读；
 *   - **Esc 捕获阶段**：阅读器/其它弹窗的 Esc 链在冒泡阶段，这里 capture + stopPropagation。
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { enableWikiSync, previewWikiSyncEnable, type WikiSyncEnablePreviewResponse, type WikiSyncEnableResponse } from '@/api/httpApi';

export interface WikiSyncEnableDialogProps {
  scope: string;
  onClose: () => void;
  onEnabled: (result: WikiSyncEnableResponse) => void;
}

/** 后端错误 code → 用户能照着做的文案 */
function describeEnableError(error: unknown): string {
  const status = (error as { status?: number }).status;
  const body = (error as { body?: { code?: string; error?: string } }).body;
  const fallback = body?.error ?? (error as Error)?.message ?? '开启失败';
  switch (body?.code) {
    case 'ADMIN_ONLY':
      return '仅管理员账号或本机登录可执行此操作';
    case 'WIKI_SYNC_DATASOURCE_CONFLICT':
      return '该知识库已配置数据源，与 Wiki 回写互斥：请先删除数据源后再开启';
    case 'WIKI_SYNC_CANNOT_ENABLE':
      return fallback;
    case 'VIEW_NOT_WRITABLE':
      return '视图是聚合、不是知识库：请切换到单个知识库后再开启';
    case 'WIKI_ROOT_CREATE_FAILED':
      return `创建目标目录失败：${fallback}`;
    case 'WIKI_SYNC_WRITE_FAILED':
    case 'NO_CONFIG_FILE':
      return `写入配置失败：${fallback}`;
    case 'BAD_SCOPE':
      return fallback;
    default:
      if (status === 403) return fallback;
      return fallback;
  }
}

export function WikiSyncEnableDialog({ scope, onClose, onEnabled }: WikiSyncEnableDialogProps): JSX.Element {
  const [preview, setPreview] = useState<WikiSyncEnablePreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    previewWikiSyncEnable(scope)
      .then((res) => { if (alive) { setPreview(res); setPreviewError(null); } })
      .catch((err) => { if (alive) setPreviewError(describeEnableError(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [scope]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onClose]);

  const blocked = busy || loading || Boolean(previewError) || !preview || !preview.canEnable;

  const submit = useCallback(async (): Promise<void> => {
    if (blocked) return;
    setBusy(true);
    setError(null);
    let ok = false;
    try {
      const result = await enableWikiSync({ scope });
      ok = true;
      try {
        onEnabled(result);
        onClose();
      } catch (callbackError) {
        console.error('[wiki-sync-enable] 成功回执渲染失败（配置已写入）', callbackError);
      }
    } catch (err) {
      setError(describeEnableError(err));
    } finally {
      if (!ok) setBusy(false);
    }
  }, [blocked, onClose, onEnabled, scope]);

  return createPortal(
    <div
      className="ki-overlay ki-overlay--show ki-overlay--front"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="ki-dialog ki-dialog--form ki-doc-del"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ki-wiki-enable-title"
        tabIndex={-1}
      >
        <header className="ki-dialog__head">
          <div>
            <h3 className="ki-dialog__title" id="ki-wiki-enable-title">开启「{scope}」的 Wiki 回写？</h3>
            <p className="ki-doc-del__sub">开启后会写入配置并首次将本库文档全量导出到目标目录</p>
          </div>
          <button type="button" className="ki-dialog__close" aria-label="关闭开启弹窗" disabled={busy} onClick={onClose}>✕</button>
        </header>

        <div className="ki-dialog__body ki-doc-del__body">
          {loading ? (
            <p className="ki-doc-del__hint">正在计算目标路径并检查冲突…</p>
          ) : previewError ? (
            <p className="ki-write-error" role="alert">{previewError}</p>
          ) : null}

          {preview && !loading ? (
            <>
              <div className="ki-doc-del__ident">
                <span className="ki-doc-del__ident-label">目标目录</span>
                <span className="ki-doc-del__ident-path" title={preview.wikiRoot}>{preview.wikiRoot}</span>
              </div>
              <ul className="ki-doc-del__notes">
                <li>将写入配置 <code>scopes.{scope}.wikiSync</code>（<code>enabled: true</code>、<code>sourceDir</code>、<code>autoBackfill: true</code>）。</li>
                <li>首次导出：该库全部文档会写入上述目录；<strong>已存在的同名文件不会覆盖</strong>。</li>
                <li>开启后之后的写入 / 编辑 / 删除会按现有 Wiki 回写链路同步该目录。</li>
                {preview.readonly && preview.readonlyReason === 'manual' ? (
                  <li className="ki-doc-del__warn" role="alert">
                    该库当前为只读：开启后会自动解除该库的只读状态（移除只读名单中的「{scope}」）。
                  </li>
                ) : null}
                {preview.hasDatasource ? (
                  <li className="ki-doc-del__warn" role="alert">
                    该库已配置数据源，与 Wiki 回写互斥：需先删除数据源后才可开启。
                  </li>
                ) : null}
                {preview.alreadyEnabled ? (
                  <li>该库已开启 Wiki 回写（当前目录：{preview.writableDir ?? '—'}），无需重复开启。</li>
                ) : null}
                {!preview.canEnable && preview.reason && !preview.hasDatasource && !preview.alreadyEnabled ? (
                  <li className="ki-doc-del__warn" role="alert">{preview.reason}</li>
                ) : null}
              </ul>
            </>
          ) : null}

          {error ? <p className="ki-write-error" role="alert">{error}</p> : null}
        </div>

        <footer className="ki-dialog__foot">
          <button type="button" className="ki-btn ki-btn--secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="ki-btn ki-btn--primary" disabled={blocked} onClick={() => void submit()}>
            {busy ? '开启中…' : '确认开启'}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
