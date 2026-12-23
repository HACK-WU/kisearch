/**
 * WikiWritebackDialog.tsx —— 「回写 Wiki」的二次确认（2026-12-07）
 *
 * 三个刻意的设计（与 `DocDeleteDialog` 同构，别各写一套）：
 * - **打开即预检**：覆盖会丢弃 wiki 侧手写内容，弹窗必须在用户按下「覆盖」**之前**说清
 *   「写到哪个文件」「现在一致不一致」——后者决定这次点击到底有没有内容损失。
 * - **一致时也说清楚**：文件已与 KB 一致时不是「没必要写」，而是「写了也不丢东西」，
 *   文案要把这两种情况分开，否则用户会以为弹窗在骗他确认一次无意义的操作。
 * - **草稿闸门放行解释**：有未收口草稿时确认键置灰并给出原因。此刻 KB 正文不是编辑器里那份，
 *   回写等于"把旧内容刷进 wiki，还告诉用户已同步"。
 *
 * ⚠️ Esc 必须在**捕获阶段**接住：阅读器的 Esc 链在 window 冒泡阶段，弹窗不自带 Esc 的话，
 * 按 Esc 会「毫无反应」——弹窗不动、阅读器也不退（同 DocDeleteDialog / DocMoveDialog 的坑）。
 */
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import {
  precheckWikiWriteback,
  writebackWiki,
  type WikiWritebackPrecheckResponse,
  type WikiWritebackResponse,
} from '@/api/httpApi';
import { groupPathSegment } from '@/lib/groupTree';

export interface WikiWritebackDialogProps {
  /** 文档**真实所属库**（视图模式下必须是成员库，视图名会被后端 400 拒绝） */
  scope: string;
  group: string;
  relation: string;
  onClose: () => void;
  /** 成功回执交给页面（阅读器只回传结果，不替页面决定怎么提示） */
  onWritten: (result: WikiWritebackResponse) => void;
}

/** 把后端的 code 翻成用户能照着做的动作，服务端文案只作兜底 */
function describeWritebackError(error: unknown): string {
  const status = (error as { status?: number }).status;
  const body = (error as { body?: { code?: string; error?: string } }).body;
  const fallback = body?.error ?? (error as Error)?.message ?? '回写失败';
  switch (body?.code) {
    case 'WIKI_NOT_CONFIGURED':
      return '该知识库未开启 wiki 回写：请到「资源 › Wiki 回写」配置 wikiSync.sourceDir 后再试';
    case 'DOC_EDIT_IN_PROGRESS':
      return '该文档有未结束的编辑草稿，请先在编辑器里保存或取消后再回写';
    case 'DOC_NOT_FOUND':
      return '这篇文档已经不存在了（可能已被其他窗口删掉），关闭后刷新目录即可';
    case 'SCOPE_READONLY': {
      const reason = (body as { reason?: 'datasource' | 'manual' } | undefined)?.reason;
      return reason === 'datasource'
        ? '当前知识库配置了数据源，数据源存在期间为只读，无法回写 wiki；需先移除数据源'
        : '当前知识库为只读，无法回写 wiki';
    }
    /*
     * 兜底（正常不会命中）：视图是聚合、不是库，回写只能落到成员库。
     * 阅读器已用文档真实所属库打开本弹窗，走到这里说明来源库没拿到（如深链缺 member）。
     */
    case 'VIEW_NOT_WRITABLE':
      return '这篇文档在聚合视图里，无法直接回写：请切换到它所属的知识库后再回写';
    default:
      // 403 不等于只读：Token 无写权限、账号角色不足同样落到这里。
      // 把服务端原因原样给出，比统一写成「知识库为只读」诚实（那会把人引去解除只读）。
      if (status === 403) return fallback;
      if (status === 404) return '这篇文档已经不存在了（可能已被其他窗口删掉），关闭后刷新目录即可';
      return fallback;
  }
}

/** 目标文件体积 → 一句人话（只用于展示，不做判断） */
function sizeLabel(bytes: number | undefined): string {
  if (bytes === undefined) return '未知';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function WikiWritebackDialog({
  scope, group, relation, onClose, onWritten,
}: WikiWritebackDialogProps): JSX.Element {
  const [precheck, setPrecheck] = useState<WikiWritebackPrecheckResponse | null>(null);
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLElement>(null);

  const docPath = [groupPathSegment(group), relation].filter(Boolean).join(' / ');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    precheckWikiWriteback({ scope, group, relation })
      .then((res) => { if (alive) { setPrecheck(res); setPrecheckError(null); } })
      .catch((err) => { if (alive) setPrecheckError(describeWritebackError(err)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [group, relation, scope]);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      // 捕获阶段接住并 stopPropagation：否则阅读器的 Esc 链会同时把文档关掉
      event.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, onClose]);

  /** 预检没跑通 / 有草稿时一律不许提交：宁可少一个可点按钮，也不要写出不该写的东西 */
  const blocked = busy || loading || Boolean(precheckError) || !precheck || precheck.pendingDrafts > 0;

  const submit = useCallback(async (): Promise<void> => {
    if (blocked) return;
    setBusy(true);
    setError(null);
    let written = false;
    try {
      const result = await writebackWiki({ scope, group, relation });
      written = true;
      /*
       * ★ `onWritten` 与 `onClose` 单独包 try：它们抛错时**文件已经写成功了**，
       *   若和外层 catch 共用，会被描述成「回写失败」—— 用户看到的是"没成功"，
       *   实际 wiki 已被覆盖，重试还会再覆盖一次。回调失败不该改写已发生的事实。
       */
      try {
        onWritten(result);
        onClose();
      } catch (callbackError) {
        // 回调异常不吞掉：如实上报，但不影响"已写入"这一既成事实
        console.error('[wiki-writeback] 成功回执渲染失败（文件已写入）', callbackError);
      }
    } catch (err) {
      setError(describeWritebackError(err));
    } finally {
      // 已关闭则无需再重置状态（避免对已卸载组件 setState）
      if (!written) setBusy(false);
    }
  }, [blocked, group, onClose, onWritten, relation, scope]);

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
        aria-labelledby="ki-wiki-wb-title"
        tabIndex={-1}
      >
        <header className="ki-dialog__head">
          <div>
            <h3 className="ki-dialog__title" id="ki-wiki-wb-title">用 KB 正文覆盖 wiki 文档？</h3>
            <p className="ki-doc-del__sub">覆盖后 wiki 侧的手写内容会丢失，且无法撤销</p>
          </div>
          <button type="button" className="ki-dialog__close" aria-label="关闭回写弹窗" disabled={busy} onClick={onClose}>✕</button>
        </header>

        <div className="ki-dialog__body ki-doc-del__body">
          <div className="ki-doc-del__ident">
            <span className="ki-doc-del__ident-label">文档</span>
            <span className="ki-doc-del__ident-path" title={`${scope} / ${docPath}`}>{docPath}</span>
          </div>

          {loading ? (
            <p className="ki-doc-del__hint">正在检查这篇文档的 wiki 落点…</p>
          ) : precheckError ? (
            <p className="ki-write-error" role="alert">{precheckError}</p>
          ) : null}

          {precheck && !loading ? (
            <>
              <div className="ki-doc-del__ident">
                <span className="ki-doc-del__ident-label">目标文件</span>
                <span className="ki-doc-del__ident-path" title={precheck.file}>{precheck.file}</span>
              </div>
              <ul className="ki-doc-del__notes">
                {/* 三种状态必须分开说：新建 / 已一致 / 有差异。混成一句会让用户在真正该犹豫时
                    以为"只是同步一下" */}
                {!precheck.exists ? (
                  <li>
                    wiki 里还没有这个文件，本次会<strong>新建</strong>它（{sizeLabel(precheck.kbBytes)}）。
                  </li>
                ) : precheck.diverged === null ? (
                  /* 读不动（权限 / 竞态删除）：不能承诺"一致"，也不能谎报"有差异" —— 如实说不知道 */
                  <li>
                    目标文件存在，但<strong>无法读取比对</strong>（权限或文件刚被其他程序改动）。
                    覆盖会整篇写入知识库这份内容（{sizeLabel(precheck.kbBytes)}），请自行确认是否继续。
                  </li>
                ) : precheck.diverged ? (
                  <li>
                    文件已存在且与 KB 正文<strong>不一致</strong>：覆盖后 wiki 侧的内容会被丢弃，
                    只保留知识库这份（{sizeLabel(precheck.kbBytes)}，当前文件 {sizeLabel(precheck.fileBytes)}）。
                  </li>
                ) : (
                  <li>
                    文件已存在且与 KB 正文<strong>一致</strong>：本次回写不会改变内容，只刷新文件本身（{sizeLabel(precheck.kbBytes)}）。
                  </li>
                )}
                <li>只写这一个文件，不会顺带补齐同库的其他文档。</li>
              </ul>

              {precheck.pendingDrafts > 0 ? (
                <p className="ki-doc-del__warn" role="alert">
                  该文档有 {precheck.pendingDrafts} 条未结束的编辑草稿，请先在编辑器里保存或取消后再回写。
                </p>
              ) : null}
            </>
          ) : null}

          {error ? <p className="ki-write-error" role="alert">{error}</p> : null}
        </div>

        <footer className="ki-dialog__foot">
          <button type="button" className="ki-btn ki-btn--secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="ki-btn ki-btn--primary" disabled={blocked} onClick={() => void submit()}>
            {busy ? '写入中…' : '覆盖'}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
