import { useState, useEffect, useRef } from 'react';
import { debugInput, type DebugInputResult } from '@/api/sessionMemoryAdminApi';

export function InputDebugPanel({ scope, threadId }: { scope: string; threadId: string }) {
  const [data, setData] = useState<DebugInputResult | null>(null);
  const [hours, setHours] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<number>();
  const serial = useRef(0);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const hiddenVersion = useRef(0);
  const writing = useRef(false);
  function hide() {
    hiddenVersion.current++;
    setShown(undefined);
    setData(old => old && { expires: old.expires, seqs: old.seqs });
  }
  async function request(action: { hours?: number; seq?: number } = {}) {
    if (writing.current) return;
    writing.current = action.hours !== undefined;
    const id = ++serial.current;
    hide();
    const version = hiddenVersion.current;
    setBusy(true);
    setError('');
    try {
      const result = await debugInput(scope, threadId, action);
      if (serial.current !== id) return;
      const visible = version === hiddenVersion.current && disclosure.current?.open && !document.hidden;
      setData({ expires: result.expires, seqs: result.seqs, text: visible ? result.text : undefined });
      if (visible) setShown(action.seq);
    } catch (err) {
      if (serial.current === id) setError(err instanceof Error ? err.message : '调试操作失败');
    } finally {
      if (serial.current === id) {
        writing.current = false;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    const refresh = () => {
      if (document.hidden) hide();
      else void request();
    };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      serial.current++;
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [scope, threadId]);
  useEffect(() => {
    if (!data?.expires) return;
    // 用服务端状态刷新，不依赖浏览器与服务器时钟完全一致。
    const timer = setTimeout(() => {
      hide();
      setData(null);
      void request();
    }, Math.max(1000, data.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [data?.expires]);
  return (
    <details
      ref={disclosure}
      className="mem2-debug"
      onToggle={(e) => {
        if (e.currentTarget.open) void request();
        else hide();
      }}
    >
      <summary>临时输入调试{data?.expires ? ' · 已开启，收起后仍记录' : ''}{error ? ' · 状态待核实' : ''}</summary>
      <p>
        仅上报凭据所属账号可用。仅收集开启后的输入，自动遮盖常见凭据，仍请避免输入敏感信息。服务内存最多保留
        100 条，重启即清除。此开关只控制调试副本。
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="mem2-debug-actions">
        {data && !data.expires && (
          <>
            <select
              className="gov-select"
              aria-label="调试时长"
              value={hours}
              onChange={(e) => setHours(Number(e.target.value))}
            >
              {[1, 6, 24].map((h) => (
                <option key={h} value={h}>
                  {h} 小时
                </option>
              ))}
            </select>
            <button
              type="button"
              className="gov-btn gov-btn--sm"
              disabled={busy}
              onClick={() => void request({ hours })}
            >
              开启临时记录
            </button>
          </>
        )}
        {!!data?.expires && (
          <>
            <span>截止 {new Date(data.expires).toLocaleString()}</span>
            <button
              type="button"
              className="mem2-linkbtn mem2-linkbtn--danger"
              disabled={busy}
              onClick={() => void request({ hours: 0 })}
            >
              关闭并清除调试副本
            </button>
          </>
        )}
        <button type="button" className="mem2-linkbtn" disabled={busy} onClick={() => void request()}>
          {busy ? '加载中…' : '刷新状态'}
        </button>
      </div>
      {!!data?.expires && (
        <div className="mem2-debug-actions">
          {data.seqs.length === 0
            ? '等待新的输入'
            : data.seqs.map((seq) => (
                <button
                  type="button"
                  key={seq}
                  className="mem2-linkbtn"
                  onClick={() => void request({ seq })}
                >
                  查看第 {seq} 轮
                </button>
              ))}
        </div>
      )}
      {shown && data?.text && (
        <div>
          <b>第 {shown} 轮 · 脱敏输入</b>{' '}
          <button
            className="mem2-linkbtn"
            type="button"
            onClick={() => {
              setData({ ...data, text: undefined });
              setShown(undefined);
            }}
          >
            隐藏
          </button>
          <pre>{data.text}</pre>
        </div>
      )}
    </details>
  );
}
