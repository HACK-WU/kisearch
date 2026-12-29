import { useEffect, useRef, useState } from 'react';
import type { trialSessionPrompt, PromptTrial } from '@/api/sessionMemoryApi';
import type { StepKey } from '@/lib/sessionPrompts';
import { SAMPLES, structuredSample } from '@/lib/sessionPromptSamples';

interface Props {
  step: StepKey;
  index: number;
  draft: string;
  baseline: string;
  vars: string[];
  run: typeof trialSessionPrompt;
}

export function PromptTrialView({ step, index, draft, baseline, vars, run }: Props) {
  const cases = SAMPLES[step];
  const [input, setInput] = useState(() =>
    JSON.stringify(Object.fromEntries(structuredSample(step, index).map((v, i) => [vars[i], v])), null, 2),
  );
  const [batch, setBatch] = useState(false);
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<{ name: string; data: PromptTrial }[]>([]);
  const stopped = useRef(false);
  useEffect(
    () => () => {
      stopped.current = true;
    },
    [],
  );
  const versions =
    compare && draft !== baseline
      ? ([
          ['默认', baseline],
          ['草稿', draft],
        ] as const)
      : ([['当前编辑内容', draft]] as const);
  const total = (batch ? cases.length : 1) * versions.length;
  async function start() {
    setError('');
    setResults([]);
    setBusy(true);
    stopped.current = false;
    try {
      const samples = batch ? cases.map((c, i) => ({ name: c.name, values: structuredSample(step, i) })) : [];
      if (!batch) {
        const obj = JSON.parse(input);
        if (!obj || vars.some((k) => !Object.hasOwn(obj, k)) || Object.keys(obj).length !== vars.length)
          throw Error('请保留全部输入字段，不要增加额外字段');
        samples.push({ name: '当前输入', values: vars.map((k) => obj[k]) });
      }
      for (const sample of samples)
        for (const [label, text] of versions) {
          if (stopped.current) return;
          const data = await run(step, sample.values, text);
          setResults((prev) => [...prev, { name: sample.name + ' · ' + label, data }]);
        }
    } catch (e) {
      setError(e instanceof SyntaxError ? '输入 JSON 格式有误' : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <p className="smp-sheet__lead">
        将模板与模拟输入发送给当前模型，会消耗额度。请勿填写敏感信息。不会关联事件、注入或写入记忆。
      </p>
      <fieldset disabled={busy} className="smp-trial">
        <label>
          <input
            type="checkbox"
            checked={batch}
            onChange={(e) => {
              setBatch(e.target.checked);
              setResults([]);
            }}
          />{' '}
          运行本步骤全部 {cases.length} 个内置样例（忽略自定义输入）
        </label>
        {draft !== baseline && (
          <label>
            <input
              type="checkbox"
              checked={compare}
              onChange={(e) => {
                setCompare(e.target.checked);
                setResults([]);
              }}
            />{' '}
            同时运行内置默认模板并对比
          </label>
        )}
        {!batch && (
          <textarea
            className="smp-textarea"
            aria-label="模拟输入 JSON"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setResults([]);
            }}
          />
        )}
        <button type="button" className="ki-btn ki-btn--primary" onClick={start}>
          {busy ? '运行中 ' + results.length + '/' + total : '调用真实模型 · ' + total + ' 次'}
        </button>
      </fieldset>
      {busy && total > 1 && (
        <button
          type="button"
          className="smp-link"
          onClick={() => {
            stopped.current = true;
          }}
        >
          当前请求结束后停止
        </button>
      )}
      {error && <p className="smp-sheet__error">{error}</p>}
      <p className="smp-sub">
        行为预判仅依据样例。实际执行还会检查权限、去重、证据和版本。关闭后停止后续请求。
      </p>
      <div aria-live="polite">
        {results.map(({ name, data }) => (
          <section key={name}>
            <h4 className="smp-sheet__h4">
              {name} · {data.valid ? '校验通过' : '未通过'}
            </h4>
            <p className={data.valid ? 'smp-sheet__text' : 'smp-sheet__error'}>
              {data.effect} · {data.elapsed} ms · {data.tokens ?? '未返回'} Token
            </p>
            <pre className="smp-sheet__pre">
              {JSON.stringify(data.errors?.length ? data.errors : data.output, null, 2)}
            </pre>
          </section>
        ))}
      </div>
    </>
  );
}
