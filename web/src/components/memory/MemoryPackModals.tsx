/**
 * MemoryPackModals.tsx —— 记忆页「导出记忆」预览弹窗 与「导入记忆」上传弹窗（2026-12-25）。
 *
 * 导出：预览用同一序列化拼出文件清单，确认后调用后端 `GET /api/governance/memories/export`
 *       下载 zip（与 `ki export` 共用同一写出器；2026-12-25 起走真实导出接口）。
 * 导入：选文件后前端解包预览（`inspectMemoryArchive`），确认后把压缩包上传到
 *       `POST /api/governance/memories/import`，由后端 `importMemoryPack` 按稳定 id 幂等合并。
 *
 * 口径：视图下禁用导入 / 导出；只读 / 无 knowledge.write 账号不提供确认。
 */
import { useMemo, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';

import { Notice } from '@/components/Notice';
import { Icon } from '@/components/icons';
import { toast } from '@/components/Toast';
import {
  MEMORY_DIR_NAME,
  MEMORY_TAG,
  type MemoryListView,
} from '@/lib/memoryModel';
import {
  MEMORY_DIR_MARKER_FILE,
  buildMemoryPackPreview,
  inspectMemoryArchive,
} from '@/lib/memoryPack';
import { exportMemoryPack, importMemoryPack } from '@/api/memoryApi';

/* ══════════════════ 导出记忆 · 产物预览弹窗 ══════════════════ */

export interface MemoryExportModalProps {
  scope: string;
  memories: readonly MemoryListView[];
  onClose: () => void;
  /** 导出完成后（用于刷新页面或提示） */
  onExported?: (fileName: string, count: number) => void;
}

interface ExportFile {
  name: string;
  content: string;
  kind: 'marker' | 'md' | 'json';
}

export function MemoryExportModal({ scope, memories, onClose, onExported }: MemoryExportModalProps): JSX.Element {
  const files = useMemo<ExportFile[]>(() => buildMemoryPackPreview(memories), [memories]);

  const [selected, setSelected] = useState<string>(files[0]?.name ?? MEMORY_DIR_MARKER_FILE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sel = files.find((f) => f.name === selected) ?? files[0]!;

  const confirm = (): void => {
    setError('');
    setBusy(true);
    void exportMemoryPack(scope)
      .then(({ fileName, bytes }) => {
        const blob = new Blob([bytes as BlobPart], { type: 'application/zip' });
        const url = URL.createObjectURL(blob);
        try {
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          a.rel = 'noopener';
          document.body.appendChild(a);
          a.click();
          a.remove();
        } finally {
          window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        toast.push({ tone: 'success', text: `已导出 ${memories.length} 条记忆：${fileName}`, autoDismiss: true });
        onExported?.(fileName, memories.length);
        onClose();
      })
      .catch((err: unknown) => {
        setError((err as Error)?.message || '导出失败');
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return createPortal(
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="gov-modal mem-modal-lg" role="dialog" aria-modal="true" aria-label="导出记忆预览">
        <div className="gov-modal__head gov-modal__head--stack" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
          <div>
            <div>导出记忆 · 产物预览</div>
            <div className="gov-hint">导出为 memories/ 目录（.md + .json + _memory-dir.json），合并成压缩包后可在其他库「导入记忆」</div>
          </div>
          <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭导出预览" disabled={busy} onClick={onClose}>✕</button>
        </div>
        <div className="gov-modal__body">
          <div className="mem-export-grid">
            <div className="mem-tree">
              <div className="mem-tree__root">📁 {MEMORY_DIR_NAME}/</div>
              {files.map((f) => (
                <button
                  key={f.name}
                  type="button"
                  aria-pressed={f.name === sel.name}
                  title={f.name}
                  onClick={() => setSelected(f.name)}
                >{f.name.length > 28 ? `${f.name.slice(0, 25)}…` : f.name}</button>
              ))}
            </div>
            <div>
              <div className="mem-code-head">
                <span><code>{MEMORY_DIR_NAME}/{sel.name}</code></span>
                <span>{sel.kind === 'md' ? 'Markdown 正文' : 'JSON 元数据 / 关联'}</span>
              </div>
              <pre className="mem-code" style={{ minHeight: 360, maxHeight: 430 }} tabIndex={0}>{sel.content}</pre>
            </div>
          </div>
          <Notice tone="info" title="导入端如何识别而不当普通 wiki 导入">
            压缩包解压识别到 <code>memories/</code> 与 <code>_memory-dir.json</code> 后，该目录从普通 Markdown 扫描中分流：① 按稳定 <code>id</code> 幂等合并记忆（正文进 KB，tags 带内置标签 {MEMORY_TAG}）；② 同 id 覆盖更新、新 id 新增；③ 按 <code>group + relation</code> 解析 associations，未解析目标保留并告警；④ 不改变「分类」页计数与统计。
          </Notice>
          {error ? <p className="mem-map-form__err" role="alert">{error}</p> : null}
        </div>
        <div className="gov-modal__foot">
          <button type="button" className="gov-btn" disabled={busy} onClick={onClose}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" disabled={busy} onClick={confirm}>确认</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ══════════════════ 导入记忆弹窗 ══════════════════ */

export interface MemoryImportModalProps {
  scope: string;
  /** 当前库已有记忆（用于按稳定 id 判定覆盖 / 新增） */
  existing: readonly MemoryListView[];
  onClose: () => void;
  onImported: () => void;
}

interface ImportSummary {
  created: number;
  updated: number;
  failed: number;
  errors: { path: string; error: string }[];
  unresolved: number;
}

export function MemoryImportModal({ scope, existing, onClose, onImported }: MemoryImportModalProps): JSX.Element {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [preview, setPreview] = useState<{ items: number; errors: { path: string; error: string }[]; ids: string[] } | null>(null);
  const [result, setResult] = useState<ImportSummary | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const pickFile = async (f: File): Promise<void> => {
    setErr('');
    setResult(null);
    setPreview(null);
    setSelectedFile(f);
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const inspected = await inspectMemoryArchive(f.name, bytes);
      if (inspected.itemCount === 0 && inspected.errors.length === 0) {
        setErr('压缩包内未识别到记忆（请确认包含 memories/ 与 _memory-dir.json）');
        return;
      }
      setPreview({ items: inspected.itemCount, errors: inspected.errors, ids: inspected.ids });
      if (inspected.itemCount === 0 && inspected.errors.length > 0) {
        setErr(`压缩包内没有可导入的记忆：解包到 ${inspected.errors.length} 条错误，请查看下方明细`);
      }
    } catch (e) {
      setErr((e as Error)?.message || '压缩包解析失败');
    }
  };

  const confirm = async (): Promise<void> => {
    if (!selectedFile) return;
    setErr('');
    setBusy(true);
    try {
      const bytes = new Uint8Array(await selectedFile.arrayBuffer());
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const contentBase64 = btoa(binary);
      const res = await importMemoryPack(scope, { fileName: selectedFile.name, contentBase64, via: 'Web 记忆页导入' });
      const summary: ImportSummary = {
        created: res.created,
        updated: res.updated,
        failed: res.errors.length,
        errors: res.errors,
        unresolved: res.unresolvedAssociations.length,
      };
      setResult(summary);
      toast.push({
        tone: res.errors.length > 0 ? 'warn' : 'success',
        text: `导入完成：新增 ${res.created} 条、覆盖 ${res.updated} 条${res.unchanged ? `、未变 ${res.unchanged} 条` : ''}${res.errors.length > 0 ? `、异常 ${res.errors.length} 条` : ''}`,
        autoDismiss: true,
      });
      onImported();
    } catch (e) {
      setErr((e as Error)?.message || '导入失败');
    } finally {
      setBusy(false);
    }
  };

  const fmtSize = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);

  return createPortal(
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="gov-modal mem-map-modal" role="dialog" aria-modal="true" aria-labelledby="memImportTitle">
        <div className="gov-modal__head">
          <span id="memImportTitle">导入记忆</span>
          <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭导入" disabled={busy} onClick={onClose}>✕</button>
        </div>
        <div className="gov-modal__body">
          <div className="mem-map-form">
            <p className="ar-card__hint" style={{ margin: 0 }}>
              导入到当前库 <code>{scope}</code>。导入按记忆 <code>id</code> 幂等合并：同 id 覆盖、新 id 新增；只写记忆分组，不影响「分类」页统计。
            </p>
            {!selectedFile ? (
              <div
                className="mem-upload"
                role="button"
                tabIndex={0}
                aria-label="选择记忆压缩包"
                onClick={() => fileRef.current?.click()}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileRef.current?.click(); } }}
                onDragOver={(e) => { e.preventDefault(); }}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files?.[0];
                  if (f) void pickFile(f);
                }}
              >
                <div className="mem-upload__icon"><Icon name="file" /></div>
                <span className="mem-upload__title">点击选择或拖入压缩包</span>
                <span className="mem-upload__desc">支持 .zip / .tar.gz / .tgz，压缩包内需包含 memories/ 目录与 _memory-dir.json<br />（由「导出记忆」生成，或按同样的目录结构打包）。</span>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".zip,.tar,.gz,.tgz,.tar.gz,application/zip,application/gzip,application/x-tar"
                  style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void pickFile(f); }}
                />
              </div>
            ) : (
              <>
                <div className="mem-file">
                  <span className="mem-file__name" title={selectedFile.name}>{selectedFile.name}</span>
                  <span className="mem-file__meta">{fmtSize(selectedFile.size)}</span>
                  <button
                    type="button"
                    className="mem-file__x"
                    disabled={busy}
                    onClick={() => { setSelectedFile(null); setPreview(null); setResult(null); setErr(''); }}
                  >移除</button>
                </div>
                {preview ? (
                  <div className="mem-import-kv">
                    <div className="mem-import-kv__cell">
                      <div className="mem-import-kv__label">识别记忆</div>
                      <div className="mem-import-kv__val">{preview.items} 条</div>
                    </div>
                    <div className="mem-import-kv__cell">
                      <div className="mem-import-kv__label">新增 / 覆盖（预计）</div>
                      <div className="mem-import-kv__val">
                        {preview.ids.filter((id) => !existing.some((m) => m.id === id)).length} / {preview.ids.filter((id) => existing.some((m) => m.id === id)).length}
                      </div>
                    </div>
                    <div className="mem-import-kv__cell">
                      <div className="mem-import-kv__label">解析异常</div>
                      <div className="mem-import-kv__val" style={{ color: preview.errors.length ? 'var(--ki-color-warning)' : 'var(--ki-color-text)' }}>{preview.errors.length} 处</div>
                    </div>
                  </div>
                ) : null}
                {preview && preview.errors.length > 0 ? (
                  <ul className="mem-import-errors">
                    {preview.errors.slice(0, 6).map((e, i) => (
                      <li key={`${e.path}-${i}`}><code>{e.path}</code>：{e.error}</li>
                    ))}
                    {preview.errors.length > 6 ? <li>… 另有 {preview.errors.length - 6} 条异常</li> : null}
                  </ul>
                ) : null}
                {result ? (
                  <Notice tone={result.failed > 0 ? 'warn' : 'success'} title="导入结果">
                    新增 {result.created} 条、覆盖 {result.updated} 条、失败 {result.failed} 条；关联目标 {result.unresolved} 处（未解析目标保留并告警，可在记忆列表「关联待处理」中查看）。
                    {result.errors.length > 0 ? (
                      <ul className="mem-import-errors">
                        {result.errors.slice(0, 6).map((e, i) => (
                          <li key={`${e.path}-${i}`}><code>{e.path}</code>：{e.error}</li>
                        ))}
                      </ul>
                    ) : null}
                  </Notice>
                ) : null}
              </>
            )}
            <Notice tone="info" slim title="导入如何识别而不当普通 wiki 导入">
              压缩包解压识别到 <code>memories/</code> 与 <code>_memory-dir.json</code> 后，该目录从普通 Markdown 扫描中分流：① 按稳定 <code>id</code> 幂等合并记忆（正文进 KB，tags 带内置标签 {MEMORY_TAG}）；② 同 id 覆盖更新、新 id 新增；③ 按 <code>group + relation</code> 解析 associations，未解析目标保留并告警；④ 不改变「分类」页计数与统计。
            </Notice>
            {err ? <p className="mem-map-form__err" role="alert">{err}</p> : null}
          </div>
        </div>
        <div className="gov-modal__foot">
          <button type="button" className="gov-btn" disabled={busy} onClick={onClose}>{result ? '关闭' : '取消'}</button>
          {!result ? (
            <button
              type="button"
              className="gov-btn gov-btn--primary"
              disabled={busy || !selectedFile}
              onClick={() => { void confirm(); }}
            >{busy ? '导入中…' : '确认导入'}</button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );
}
