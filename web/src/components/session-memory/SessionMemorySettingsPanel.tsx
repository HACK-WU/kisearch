/**
 * SessionMemorySettingsPanel.tsx —— 「会话记忆」全局运行参数卡（自动整理超时）
 *
 * 与库级开关卡（SessionMemoryConsentPanel）严格分开：
 *   · 全局生效（所有知识库共用），存于服务端 session-memory/settings.json；
 *   · 仅管理员可写，不依赖代码目录映射（未配 cwd 的库也能调）；
 *   · 保存带 CAS revision，成功不重置会话线程、不需要二次确认弹窗，下一次模型调用即生效。
 */

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';

import {
  SessionMemoryApiError,
  fetchSessionSettings,
  saveSessionSettings,
  type SessionSettingsView,
} from '@/api/sessionMemoryApi';
import { Notice } from '@/components/Notice';
import { toast } from '@/components/Toast';

export function validateOrganizeTimeoutSeconds(
  raw: string,
  limits: SessionSettingsView['limits'],
): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return '请输入整数秒数';
  const sec = Number(trimmed);
  const minSec = Math.ceil(limits.organizeTimeoutMinMs / 1000);
  const maxSec = Math.floor(limits.organizeTimeoutMaxMs / 1000);
  if (sec < minSec || sec > maxSec) return `请输入 ${minSec}~${maxSec} 秒之间的整数`;
  return null;
}

function seconds(ms: number) {
  return Math.round(ms / 1000);
}

export function SessionMemorySettingsPanel({ readOnly: parentReadOnly }: { readOnly: boolean }): JSX.Element {
  const [data, setData] = useState<SessionSettingsView | null>(null);
  const [draftSec, setDraftSec] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<'reloaded' | 'failed' | null>(null);
  const seq = useRef(0);
  const draftRef = useRef('');
  const dataRef = useRef<SessionSettingsView | null>(null);
  const readOnly = parentReadOnly || !data?.canWrite;
  useEffect(() => {
    draftRef.current = draftSec;
    dataRef.current = data;
  }, [draftSec, data]);

  const load = useCallback(async (keepDirty: boolean): Promise<boolean> => {
    const mine = ++seq.current;
    setLoading(true);
    try {
      const fresh = await fetchSessionSettings();
      if (mine !== seq.current) return false;
      const prev = dataRef.current;
      const wasDirty = prev !== null && draftRef.current !== String(seconds(prev.organizeTimeoutMs));
      if (!(keepDirty && wasDirty)) setDraftSec(String(seconds(fresh.organizeTimeoutMs)));
      dataRef.current = fresh;
      setData(fresh);
      setLoadError(null);
      return true;
    } catch (err) {
      if (mine !== seq.current) return false;
      setLoadError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
    return () => { seq.current++; };
  }, [load]);

  const limits = data?.limits;
  const invalid = limits ? validateOrganizeTimeoutSeconds(draftSec, limits) : '参数尚未读取';
  const dirty = data !== null && draftSec !== String(seconds(data.organizeTimeoutMs));
  const savedSec = data ? seconds(data.organizeTimeoutMs) : null;

  const reloadConflict = async () => {
    const ok = await load(true);
    setConflict(ok ? 'reloaded' : 'failed');
  };

  const submit = async (timeoutMs: number): Promise<void> => {
    if (!data || readOnly || saving || loading) return;
    const mine = ++seq.current;
    setSaving(true);
    try {
      const fresh = await saveSessionSettings(data.revision, timeoutMs, data.corrupt);
      if (mine !== seq.current) return;
      setLoadError(null);
      setData(fresh);
      setDraftSec(String(seconds(fresh.organizeTimeoutMs)));
      setConflict(null);
      toast.push({
        tone: 'success',
        text: `自动整理超时已保存为 ${seconds(fresh.organizeTimeoutMs)} 秒，下一次整理立即生效（不影响进行中的会话）`,
        autoDismiss: true,
      });
    } catch (err) {
      if (mine !== seq.current) return;
      if (err instanceof SessionMemoryApiError && err.code === 'SETTINGS_CONFLICT') {
        await reloadConflict();
      } else {
        toast.push({
          tone: 'danger',
          text: `保存失败：${err instanceof Error ? err.message : String(err)}`,
          autoDismiss: false,
        });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="smp-panel smp-settings" aria-label="会话记忆运行参数">
      <div className="smp-panel__head">
        <h3 className="smp-h3">运行参数</h3>
        <span className="smp-chip">全局生效</span>
        <p className="smp-sub">
          调整后台调用模型的等待时间上限，保存后下一次调用即生效，不会重置会话记录，也不改变按库开关。
        </p>
      </div>
      <div className="smp-panel__body smp-settings__body">
        {conflict ? (
          <Notice tone="warn" title="超时设置已被其他会话修改" className="smp-notice" onClose={() => setConflict(null)}>
            {conflict === 'reloaded'
              ? '已为你重新读取最新值（若你有未保存输入已保留），请核对后再保存。'
              : '重新读取最新值失败，仍显示上次读取到的版本；请先重试读取再保存，避免重复冲突。'}
            {conflict === 'failed' ? (
              <div className="smp-notice__actions">
                <button
                  type="button"
                  className="ki-btn ki-btn--secondary ki-btn--small"
                  disabled={loading || saving}
                  onClick={() => void reloadConflict()}
                >
                  重试读取
                </button>
              </div>
            ) : null}
          </Notice>
        ) : null}
        {loading && !data ? <p className="smp-status">读取运行参数…</p> : null}
        {loadError && !data ? (
          <Notice tone="danger" title="读取运行参数失败" className="smp-notice">
            {loadError}
            <div className="smp-notice__actions">
              <button type="button" className="ki-btn ki-btn--secondary ki-btn--small" disabled={loading || saving} onClick={() => void load(false)}>
                重试
              </button>
            </div>
          </Notice>
        ) : null}
        {loadError && data ? (
          <Notice tone="warn" title="刷新失败（显示的是上次读取到的版本）" className="smp-notice">
            {loadError}
            <div className="smp-notice__actions">
              <button type="button" className="ki-btn ki-btn--secondary ki-btn--small" disabled={loading || saving} onClick={() => void load(true)}>
                重试
              </button>
            </div>
          </Notice>
        ) : null}
        {data?.corrupt && limits && (
          <Notice tone="warn" title="全局超时配置损坏" className="smp-notice">
            自动整理暂按默认 {seconds(limits.organizeTimeoutDefaultMs)} 秒运行。
            {readOnly ? '请联系管理员恢复配置。' : (
              <button type="button" className="ki-btn ki-btn--secondary ki-btn--small"
                disabled={saving || loading} onClick={() => void submit(limits.organizeTimeoutDefaultMs)}>
                备份损坏文件并恢复默认
              </button>
            )}
          </Notice>
        )}
        {data && !data.corrupt && limits ? (
          <>
            <div className="smp-settings__row">
              <label className="smp-settings__label" htmlFor="smp-organize-timeout">自动整理超时</label>
              <div className="smp-settings__input-group">
                <input
                  id="smp-organize-timeout"
                  type="number"
                  inputMode="numeric"
                  min={Math.ceil(limits.organizeTimeoutMinMs / 1000)}
                  max={Math.floor(limits.organizeTimeoutMaxMs / 1000)}
                  step={1}
                  className="smp-settings__input"
                  value={draftSec}
                  readOnly={readOnly}
                  disabled={readOnly || saving}
                  aria-invalid={invalid !== null}
                  onChange={(e) => setDraftSec(e.target.value)}
                />
                <span className="smp-settings__unit">秒</span>
              </div>
              <span className="smp-settings__hint">
                默认 {seconds(limits.organizeTimeoutDefaultMs)} 秒 · 可设 {Math.ceil(limits.organizeTimeoutMinMs / 1000)}~{Math.floor(limits.organizeTimeoutMaxMs / 1000)} 秒
                {savedSec !== null ? ` · 当前生效 ${savedSec} 秒` : ''}
              </span>
            </div>
            {invalid ? <p className="smp-settings__error" role="alert">{invalid}</p> : null}
            <p className="smp-settings__note">
              场景判断与记忆筛选超时固定为 60 秒（首字节超时 30 秒）；自动整理首字节超时取 30 秒与整体超时的较小值。
              会话记忆模型跟随「对话设置」中选中的启用模型，不额外叠加高推理档位。
            </p>
            {!readOnly ? (
              <div className="smp-settings__actions">
                {dirty ? (
                  <button
                    type="button"
                    className="ki-btn ki-btn--ghost ki-btn--small"
                    disabled={saving || loading}
                    onClick={() => setDraftSec(String(seconds(data.organizeTimeoutMs)))}
                  >
                    撤销修改
                  </button>
                ) : null}
                {seconds(limits.organizeTimeoutDefaultMs) !== savedSec ? (
                  <button
                    type="button"
                    className="ki-btn ki-btn--secondary ki-btn--small"
                    disabled={saving || loading}
                    onClick={() => void submit(limits.organizeTimeoutDefaultMs)}
                  >
                    恢复默认 {seconds(limits.organizeTimeoutDefaultMs)} 秒
                  </button>
                ) : null}
                <button
                  type="button"
                  className="ki-btn ki-btn--primary ki-btn--small"
                  disabled={saving || loading || invalid !== null || !dirty}
                  onClick={() => void submit(Number(draftSec.trim()) * 1000)}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
              </div>
            ) : (
              <p className="smp-settings__note">当前账号只有查看权限，仅管理员可以修改超时。</p>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}
