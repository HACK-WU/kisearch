/**
 * sink-prompt-modal.test.mjs —— 顶栏「AI 沉淀」确认弹窗 · **渲染断言 + 源码契约**
 *
 * 锁的是 2026-12-17 确认的产品口径：
 *   ① 文本框初始为空（不预填），且不出现「留空 = 使用默认提示词」类文案；
 *   ② 文案明确是「补充提示词」（叠加系统提示词，不互斥、不替换）；
 *   ③ 弹窗有取消 / 确认两个出口，顶栏点击只开弹窗、确认后才启动；
 *   ④ 启动请求带发起时事件 id，切事件不会把旧事件的补充提示词 / 信号串给新事件。
 *
 * 运行：cd web && node --test test/sink-prompt-modal.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const mod = await vite.ssrLoadModule('/src/components/governance/event-detail/SinkPromptModal.tsx');
const { SinkPromptModal, SINK_EXTRA_PROMPT_MAX_CHARS } = mod;
const apiMod = await vite.ssrLoadModule('/src/api/governanceApi.ts');
after(async () => { await vite.close(); });

const render = () => renderToStaticMarkup(React.createElement(SinkPromptModal, {
  onConfirm: () => {},
  onCancel: () => {},
}));

const eventsSrc = fs.readFileSync(path.join(webRoot, 'src/pages/EventsPage.tsx'), 'utf8');
const summarySrc = fs.readFileSync(path.join(webRoot, 'src/components/governance/event-detail/EventSummaryCard.tsx'), 'utf8');
const sinkCardSrc = fs.readFileSync(path.join(webRoot, 'src/components/governance/event-detail/SinkCard.tsx'), 'utf8');

describe('SinkPromptModal · 渲染', () => {
  it('文本框初始为空（无预填内容），并带 maxLength 与字数提示', () => {
    const html = render();
    // React 18 SSR 把 textarea 的 value 渲染成子节点文本（不是 value 属性）
    const area = html.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/);
    assert.ok(area, '应渲染 textarea');
    assert.equal(area[1], '', '文本框不得预填内容');
    assert.match(html, /<textarea[^>]*class="gov-textarea"/);
    assert.match(html, new RegExp(`maxLength="${SINK_EXTRA_PROMPT_MAX_CHARS}"`));
    assert.match(html, new RegExp(`0 / ${SINK_EXTRA_PROMPT_MAX_CHARS}`));
  });

  it('文案是「补充提示词」，不出现「留空 = 默认」类提示', () => {
    const html = render();
    assert.match(html, /补充提示词/);
    assert.match(html, /可留空/);
    assert.match(html, /叠加在系统提示词之上，不替换系统提示词/);
    assert.doesNotMatch(html, /留空.*默认|默认提示词/);
  });

  it('有取消与确认两个出口；确认文案为「确认并开始」', () => {
    const html = render();
    assert.match(html, />取消</);
    assert.match(html, /确认并开始/);
  });
});

describe('顶栏 → 弹窗 → 启动 · 接线契约', () => {
  it('onSink 只打开弹窗，不再直接递增启动信号', () => {
    const sinkIdx = eventsSrc.indexOf('onSink={() => {');
    assert.ok(sinkIdx > 0, 'EventsPage 应有 onSink 回调');
    const block = eventsSrc.slice(sinkIdx, eventsSrc.indexOf('onAnalyze', sinkIdx));
    assert.match(block, /setSinkPromptOpen\(true\)/);
    assert.doesNotMatch(block, /setSinkStartSignal/);
  });

  it('确认弹窗回调按事件 id 记录启动请求（signal 递增 + 补充提示词）', () => {
    assert.match(eventsSrc, /eventId: active\.id, extraPrompt, signal: \(prev\?\.signal \?\? 0\) \+ 1/);
    // 卡片只消费「事件 id 匹配」的一次启动请求，旧事件的信号不会串给新事件
    assert.match(eventsSrc, /startSignal=\{sinkLaunch\?\.eventId === active\.id \? sinkLaunch\.signal : 0\}/);
    assert.match(eventsSrc, /extraPrompt=\{sinkLaunch\?\.eventId === active\.id \? sinkLaunch\.extraPrompt : ''\}/);
  });

  it('切事件 / 切 scope 清空启动请求与弹窗', () => {
    assert.match(eventsSrc, /useEffect\(\(\) => \{ setSinkLaunch\(null\); \}, \[requestKey, activeId\]\)/);
    assert.match(eventsSrc, /useEffect\(\(\) => \{ setSinkPromptOpen\(false\); \}, \[requestKey, activeId\]\)/);
  });

  it('顶栏 title 不再写「点一下即开始」', () => {
    assert.doesNotMatch(summarySrc, /点一下即开始/);
    assert.match(summarySrc, /补充提示词/);
  });

  it('SinkCard 把补充提示词透传进 startEventSink（409 确认保留同一次）', () => {
    assert.match(sinkCardSrc, /extraPromptRef\.current = extraPrompt\.trim\(\)/);
    assert.match(sinkCardSrc, /extra \? \{ extraPrompt: extra \}/);
    assert.match(sinkCardSrc, /extraPrompt\?: string/);
  });
});

describe('startEventSink · 请求体行为', () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, reused: false, sink: { status: 'queued' } }),
    };
  };
  after(() => { globalThis.fetch = originalFetch; });

  it('有内容时发 trim 后的 extraPrompt；留空 / 纯空白不发送该字段', async () => {
    calls.length = 0;
    await apiMod.startEventSink('s1', 'e1', { extraPrompt: '  检查登录  ' });
    await apiMod.startEventSink('s1', 'e1', { extraPrompt: '   ' });
    await apiMod.startEventSink('s1', 'e1', {});
    assert.deepEqual(calls.map((c) => c.body.extraPrompt), ['检查登录', undefined, undefined]);
    assert.equal(calls[0].body.forceOverwrite, undefined);
    assert.equal(calls[0].url, '/api/governance/events/e1/sink');
  });

  it('覆盖确认与补充提示词可同时发送', async () => {
    calls.length = 0;
    await apiMod.startEventSink('s1', 'e1', { forceOverwrite: true, extraPrompt: 'x' });
    assert.equal(calls[0].body.forceOverwrite, true);
    assert.equal(calls[0].body.extraPrompt, 'x');
  });
});

describe('前后端上限常量一致性', () => {
  it('SinkPromptModal 与 sink-runner 的上限都是 4000', () => {
    const runnerSrc = fs.readFileSync(path.join(webRoot, '..', 'src/lib/events/sink-runner.ts'), 'utf8');
    const backendMax = Number((runnerSrc.match(/SINK_EXTRA_PROMPT_MAX_CHARS\s*=\s*(\d+)/) ?? [])[1]);
    assert.equal(SINK_EXTRA_PROMPT_MAX_CHARS, 4000);
    assert.equal(backendMax, 4000, '前后端上限必须一致（前端 maxLength 与后端截断同口径）');
  });
});
