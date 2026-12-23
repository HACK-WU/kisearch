/**
 * 模型可用性检测弹窗（AI 资源 → ⑤ 模型配置 →「检测」）。
 *
 * 交互：下拉选择一个模型 → 「开始检测」（行内「检测」按钮带 `autoStart` 进来会直接开测）。
 * 密钥由服务端按 `entryId` / 部署配置读取，前端只送 `baseURL` / `model` / `entryId`。
 *
 * 为什么 `createPortal` 到 `document.body`：
 * 本组件也可能在对话面板的配置层里打开（`.ki-chat-cfg` 带 `z-index:20` 层叠上下文），
 * 就地渲染会被 `.ki-drawer`（z-index 1000）盖住（见 `.debug/chat-cfg-danger-confirm-blank-20261111`）。
 */

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { checkModelConfig } from '@/api/aiResourcesApi';
import { Icon } from '@/components/icons';
import {
  buildModelProbePayload,
  summarizeModelProbeError,
  summarizeModelProbeResult,
  type ModelProbeOption,
  type ModelProbeSummary,
} from './modelProbe';

export interface ModelProbeDialogProps {
  options: ModelProbeOption[];
  /** 打开时选中的选项 key */
  initialKey: string;
  /** true = 打开即对 `initialKey` 开始检测（行内「检测」入口）；false = 等用户点「开始检测」 */
  autoStart: boolean;
  onClose: () => void;
  /** 一次探测结束（无论成败）回写列表行状态小标签 */
  onChecked?: (key: string, summary: ModelProbeSummary) => void;
}

export function ModelProbeDialog({ options, initialKey, autoStart, onClose, onChecked }: ModelProbeDialogProps) {
  const [selectedKey, setSelectedKey] = useState<string>(() => (
    options.some((o) => o.key === initialKey) ? initialKey : (options[0]?.key ?? '')
  ));
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ key: string; summary: ModelProbeSummary } | null>(null);

  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  const selectRef = useRef<HTMLSelectElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  /** 打开弹窗前的焦点元素，关闭后归还（StrictMode 模拟卸载时保留不覆盖） */
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // 最新回调与最新选中项放 ref：异步探测返回时读 ref，不依赖闭包里已过期的渲染快照
  const onCloseRef = useRef(onClose);
  const onCheckedRef = useRef(onChecked);
  onCloseRef.current = onClose;
  onCheckedRef.current = onChecked;

  const selected = options.find((o) => o.key === selectedKey);

  useEffect(() => {
    // StrictMode 首挂载会 setup → cleanup → setup：cleanup 把 aliveRef 置 false 后，setup 必须复位（同 usePromptConfig）
    aliveRef.current = true;
    if (!restoreFocusRef.current) restoreFocusRef.current = document.activeElement as HTMLElement | null;
    selectRef.current?.focus();
    return () => {
      aliveRef.current = false;
      const prev = restoreFocusRef.current;
      if (prev && prev.isConnected) prev.focus();
    };
  }, []);

  // Esc 关闭弹窗（拦掉冒泡，避免触发外层配置层 Esc 关整层）+ Tab 焦点圈定（防键盘穿透遮罩误触背景开关）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const root = dialogRef.current;
      if (!root) return;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'),
      );
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !root.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !root.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  const runCheck = async (targetKey: string): Promise<void> => {
    const opt = options.find((o) => o.key === targetKey);
    if (!opt) return;
    const seq = ++seqRef.current;
    setChecking(true);
    setResult(null);
    try {
      const res = await checkModelConfig(buildModelProbePayload(opt));
      const summary = summarizeModelProbeResult(res);
      // 行内标签也只由「当前仍存活弹窗的最新一次检测」写入：弹窗关掉后的迟到响应不再覆盖列表状态
      if (aliveRef.current && seq === seqRef.current) {
        setResult({ key: opt.key, summary });
        onCheckedRef.current?.(opt.key, summary);
      }
    } catch (err) {
      const summary = summarizeModelProbeError(err);
      if (aliveRef.current && seq === seqRef.current) {
        setResult({ key: opt.key, summary });
        onCheckedRef.current?.(opt.key, summary);
      }
    } finally {
      if (aliveRef.current && seq === seqRef.current) setChecking(false);
    }
  };

  // 行内「检测」入口：挂载即测一次（StrictMode 下用 ref 防重复触发消耗节流名额）
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void runCheck(selectedKey);
    // 只在挂载时跑一次；selectedKey 初值由 initialKey / options 定好
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const visibleResult = result && result.key === selectedKey ? result.summary : null;

  return createPortal(
    <div
      className="ar-model-check-mask"
      onMouseDown={(e) => { if (e.button === 0 && e.target === e.currentTarget) onClose(); }}
    >
      <div ref={dialogRef} className="ar-modal ar-model-check-modal" role="dialog" aria-modal="true" aria-labelledby="arModelProbeTitle">
        <div className="ar-modal__head">
          <span className="ar-modal__title" id="arModelProbeTitle">模型可用性检测</span>
          <span className="ar-drawer__sp" />
          <button type="button" className="ar-iconbtn" aria-label="关闭" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>

        <div className="ar-modal__body">
          <p className="ar-field__hint">
            向所选模型的上游发送 1 条极小测试请求（ping），检查地址、密钥与模型是否可用；不会修改任何配置或启用状态。
          </p>

          <div className="ar-field">
            <label htmlFor="arModelProbeSelect">选择模型</label>
            <select
              id="arModelProbeSelect"
              ref={selectRef}
              className="ar-input ar-model-check__select"
              value={selectedKey}
              disabled={checking}
              onChange={(e) => setSelectedKey(e.target.value)}
            >
              {options.map((o) => (
                <option key={o.key} value={o.key}>{o.label}</option>
              ))}
            </select>
          </div>

          {selected ? (
            <div className="ar-model-check__meta">
              <div>上游地址：<span className="ar-model-check__url">{selected.baseURL || '未填写'}</span></div>
              <div>密钥来源：{selected.keySourceHint}</div>
            </div>
          ) : null}

          {checking ? (
            <div className="ar-model-check__busy" role="status">
              <span className="ar-spinner" />
              <span>正在检测{selected ? `「${selected.model}」` : ''}，最长约 10 秒…</span>
            </div>
          ) : null}

          {visibleResult ? (
            <div
              className={`ar-model-check__result ${visibleResult.ok ? 'ar-model-check__result--ok' : 'ar-model-check__result--err'}`}
              role={visibleResult.ok ? 'status' : 'alert'}
            >
              <span className="ar-model-check__result-title">
                {visibleResult.ok ? '✓' : '✕'} {visibleResult.title}
              </span>
              <span className="ar-model-check__result-detail">{visibleResult.detail}</span>
            </div>
          ) : null}
        </div>

        <div className="ar-modal__foot">
          <button type="button" className="ar-btn ar-btn--ghost" onClick={onClose}>关闭</button>
          <span className="ar-card__sp" />
          <button
            type="button"
            className="ar-btn ar-btn--primary"
            disabled={checking || !selected}
            onClick={() => { void runCheck(selectedKey); }}
          >
            {checking ? '检测中…' : visibleResult ? '重新检测' : '开始检测'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
