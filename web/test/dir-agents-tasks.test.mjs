/**
 * dir-agents-tasks.test.mjs —— 目录描述 AI 生成后台保活（REQ-20261215-002）
 *
 * 锁六件事：
 *  ① per-target store：生成中 / 待保存草稿按目标隔离，同目标防重入、不同目标并行；
 *  ② 成功覆盖草稿、失败保留生成前草稿（无草稿则条目清掉）；
 *  ③ 移除 / 清空 / 重开生成后，晚到响应按 run token 忽略，不复活也不串目标；
 *  ④ 保存清草稿、配置刷新 prune、key 编码（含冒号不撞车）、toast 文案带目标名；
 *  ⑤ 面板把任务态渲染成行上「AI 生成中… / 草稿待保存」；
 *  ⑥ 接线守卫：关闭抽屉不清任务、生成中底栏「收起」、移除时清目标、登出/401 清空。
 *
 * 运行：cd web && node --test test/dir-agents-tasks.test.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import fs from 'node:fs';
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
const store = await vite.ssrLoadModule('/src/lib/dirAgentsTasks.ts');
const { AiResourcesPanel } = await vite.ssrLoadModule('/src/chat/AiResourcesPanel.tsx');
const storeSrc = fs.readFileSync(path.join(webRoot, 'src/lib/dirAgentsTasks.ts'), 'utf-8');
const panelSrc = fs.readFileSync(path.join(webRoot, 'src/chat/AiResourcesPanel.tsx'), 'utf-8');
const cssSrc = fs.readFileSync(path.join(webRoot, 'src/styles/ai-resources.css'), 'utf-8');

after(async () => { await vite.close(); });

const noop = () => {};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/* ── 假 fetch：由测试决定每个生成请求何时以什么结果返回 ── */
const originalFetch = globalThis.fetch;
let calls = [];
function installFetch() {
  calls = [];
  globalThis.fetch = (url, init) => {
    const entry = { url: String(url), body: init?.body ?? null };
    const promise = new Promise((resolve, reject) => {
      entry.resolve = (payload) => resolve({ ok: true, status: 200, json: async () => payload });
      entry.reject = reject;
    });
    calls.push(entry);
    return promise;
  };
}
function restoreFetch() {
  globalThis.fetch = originalFetch;
}

beforeEach(() => {
  store.clearDirAgentsTasks();
  installFetch();
});
afterEach(() => {
  store.clearDirAgentsTasks();
  restoreFetch();
});

function renderPanel(props = {}) {
  return renderToStaticMarkup(React.createElement(AiResourcesPanel, {
    readOnly: false,
    rows: [{ scope: 'scope-a', dir: '/root/scope-a' }],
    scopes: [],
    badge: { text: '已配置', cls: '' },
    onRemove: noop,
    onAdd: noop,
    resources: [],
    onAddResource: () => null,
    onRemoveResource: noop,
    ...props,
  }));
}

const dirTarget = (scope) => ({ kind: 'dir', scope });
const dirKey = (scope) => store.dirAgentsKey('dir', scope);

describe('store · 按目标生命周期', () => {
  it('同目标防重入；不同目标可并发生成且互不串扰', async () => {
    const a = dirKey('scope-a');
    const b = dirKey('scope-b');

    assert.equal(store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' }), true);
    assert.equal(store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' }), false, '生成中重复点击应被忽略');
    assert.equal(calls.length, 1, '同一目标不得发出第二个请求');
    assert.notEqual(store.getDirAgentsTasksSnapshot()[a]?.runToken, null);

    assert.equal(store.startDirAgentsGenerate(dirTarget('scope-b'), { mode: 'generate' }), true);
    assert.equal(calls.length, 2);
    assert.notEqual(store.getDirAgentsTasksSnapshot()[b]?.runToken, null);

    calls[0].resolve({ ok: true, content: 'A 的草稿' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[a].draft, 'A 的草稿');
    assert.equal(store.getDirAgentsTasksSnapshot()[a].runToken, null);
    assert.equal(store.getDirAgentsTasksSnapshot()[b].draft, null, 'A 完成不得写入 B');
    assert.notEqual(store.getDirAgentsTasksSnapshot()[b].runToken, null, 'B 仍在生成中');

    calls[1].resolve({ ok: true, content: 'B 的草稿' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[b].draft, 'B 的草稿');
    assert.equal(store.getDirAgentsTasksSnapshot()[a].draft, 'A 的草稿');
  });

  it('请求体：主目录不带 resource；关联资源带 resource；修订带 instruction/current', async () => {
    assert.equal(store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' }), true);
    assert.deepEqual(JSON.parse(calls[0].body), { scope: 'scope-a' });

    calls[0].resolve({ ok: true, content: 'x' });
    await tick();

    const resTarget = { kind: 'res', scope: 'scope-a', resource: 'api-docs' };
    assert.equal(store.startDirAgentsGenerate(resTarget, {
      mode: 'revise', instruction: '补上模块职责', current: '旧正文',
    }), true);
    const body = JSON.parse(calls[1].body);
    assert.deepEqual(body, {
      scope: 'scope-a',
      resource: 'api-docs',
      instruction: '补上模块职责',
      current: '旧正文',
    });

    calls[1].resolve({ ok: true, content: '新正文' });
    await tick();
    const key = store.dirAgentsKey('res', 'scope-a', 'api-docs');
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '新正文');
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draftRev, 1);
  });

  it('成功递增 draftRev 并记录 truncated；再次生成覆盖草稿', async () => {
    const key = dirKey('scope-a');
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[0].resolve({ ok: true, content: '第一版', truncated: true });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '第一版');
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draftRev, 1);
    assert.equal(store.getDirAgentsTasksSnapshot()[key].truncated, true);

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[1].resolve({ ok: true, content: '第二版', truncated: false });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '第二版');
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draftRev, 2);
    assert.equal(store.getDirAgentsTasksSnapshot()[key].truncated, false);
  });

  it('失败 / 网络异常：保留生成前草稿；此前无草稿则清掉条目', async () => {
    const key = dirKey('scope-a');
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[0].resolve({ ok: true, content: '原草稿' });
    await tick();

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'revise', instruction: '改' });
    calls[1].resolve({ ok: false, error: 'DIR_AGENTS_TIMEOUT' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '原草稿', '失败后保留生成前草稿');
    assert.equal(store.getDirAgentsTasksSnapshot()[key].runToken, null, '失败后无残留生成中');

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[2].reject(new Error('网络断开'));
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '原草稿');

    const fresh = dirKey('scope-b');
    store.startDirAgentsGenerate(dirTarget('scope-b'), { mode: 'generate' });
    calls[3].resolve({ ok: false, error: 'UPSTREAM' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[fresh], undefined, '无草稿时失败应清掉条目');
  });

  it('移除 / 清空后晚到响应被忽略；移除后重新生成不被旧结果覆盖', async () => {
    const key = dirKey('scope-a');

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    store.clearDirAgentsTask(key);
    assert.equal(store.getDirAgentsTasksSnapshot()[key], undefined);
    calls[0].resolve({ ok: true, content: '移除后的晚到结果' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key], undefined, '目标移除后晚到结果不得复活');

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    store.clearDirAgentsTasks();
    calls[1].resolve({ ok: true, content: '登出后的晚到结果' });
    await tick();
    assert.equal(Object.keys(store.getDirAgentsTasksSnapshot()).length, 0, '登出清空后不得再写入');

    // 旧任务晚到 + 新任务在途：只让新结果生效
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    store.clearDirAgentsTask(key);
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[2].resolve({ ok: true, content: '旧任务结果' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, null, '旧 token 的晚到结果不得写进新任务');
    assert.notEqual(store.getDirAgentsTasksSnapshot()[key].runToken, null);
    calls[3].resolve({ ok: true, content: '新任务结果' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '新任务结果');
  });

  it('保存清草稿（clearDirAgentsDraft）与配置刷新 prune 只清已不存在的目标', async () => {
    const a = dirKey('scope-a');
    const b = dirKey('scope-b');
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    store.startDirAgentsGenerate(dirTarget('scope-b'), { mode: 'generate' });
    calls[0].resolve({ ok: true, content: 'A' });
    calls[1].resolve({ ok: true, content: 'B' });
    await tick();

    store.clearDirAgentsDraft(a);
    assert.equal(store.getDirAgentsTasksSnapshot()[a], undefined, '保存成功后待保存草稿应清掉');
    assert.equal(store.getDirAgentsTasksSnapshot()[b].draft, 'B');

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[2].resolve({ ok: true, content: 'A2' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[a].draft, 'A2');

    store.pruneDirAgentsTasks(new Set([b]));
    assert.equal(store.getDirAgentsTasksSnapshot()[a], undefined, '不在配置里的目标应被清理');
    assert.equal(store.getDirAgentsTasksSnapshot()[b].draft, 'B', '仍在配置里的目标应保留');
  });

  it('保存清草稿按修订号守卫：旧保存不误清新生成结果', async () => {
    const key = dirKey('scope-a');
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[0].resolve({ ok: true, content: '第一版' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draftRev, 1);

    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[1].resolve({ ok: true, content: '第二版' });
    await tick();
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draftRev, 2);

    store.clearDirAgentsDraft(key, 1);
    assert.equal(store.getDirAgentsTasksSnapshot()[key].draft, '第二版', '旧保存返回不得清掉新生成的草稿');
    store.clearDirAgentsDraft(key, 2);
    assert.equal(store.getDirAgentsTasksSnapshot()[key], undefined);
  });

  it('key 编码：scope / 资源名含冒号时不同目标不撞 key', () => {
    assert.notEqual(store.dirAgentsKey('dir', 'a:b'), store.dirAgentsKey('dir', 'a', 'b'));
    assert.notEqual(
      store.dirAgentsKey('res', 'a', 'b:c'),
      store.dirAgentsKey('res', 'a:b', 'c'),
    );
    assert.notEqual(store.dirAgentsKey('dir', 'same'), store.dirAgentsKey('res', 'same'));
    assert.equal(store.dirAgentsKey('dir', 'a:b'), store.dirAgentsKey('dir', 'a:b'));
    assert.notEqual(
      store.dirAgentsKey('res', 's', 'x'),
      store.dirAgentsKey('res', 's', 'y'),
      '同 scope 不同资源名不得互串',
    );
  });

  it('toast 文案带目标名（scope / 资源名）', () => {
    const dir = dirTarget('monitor-memory');
    const res = { kind: 'res', scope: 'kisearch-memory', resource: 'api-docs' };

    assert.match(store.dirAgentsSuccessMessage(dir, 'generate', false), /「monitor-memory」已生成草稿：确认后保存/);
    assert.match(store.dirAgentsSuccessMessage(dir, 'generate', true), /只看了前 150 项/);
    assert.match(store.dirAgentsSuccessMessage(res, 'revise', false), /「kisearch-memory \/ api-docs」已按指令更新草稿/);
    assert.match(store.dirAgentsFailureMessage(dir, 'generate', 'DIR_AGENTS_TIMEOUT'), /「monitor-memory」DIR_AGENTS_TIMEOUT/);
    assert.match(store.dirAgentsFailureMessage(res, 'revise'), /「kisearch-memory \/ api-docs」修改失败/);
  });
});

describe('面板 · 行上状态渲染', () => {
  it('生成中行显示「AI 生成中…」；完成后显示「草稿待保存」且不残留生成中', async () => {
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    const htmlBusy = renderPanel();
    assert.match(htmlBusy, /AI 生成中…/);
    assert.match(htmlBusy, /ar-desc__tag--busy/);
    assert.doesNotMatch(htmlBusy, /草稿待保存/);

    calls[0].resolve({ ok: true, content: '生成好的描述' });
    await tick();
    const htmlReady = renderPanel();
    assert.match(htmlReady, /草稿待保存/);
    assert.match(htmlReady, /ar-desc__tag--pending/);
    assert.doesNotMatch(htmlReady, /AI 生成中…/);
  });

  it('不同目标互不串扰：目录行待保存、同库关联资源行生成中可同时显示', async () => {
    store.startDirAgentsGenerate(dirTarget('scope-a'), { mode: 'generate' });
    calls[0].resolve({ ok: true, content: '目录草稿' });
    await tick();

    store.startDirAgentsGenerate({ kind: 'res', scope: 'scope-a', resource: 'api-docs' }, { mode: 'generate' });
    const html = renderPanel({
      resources: [{ scope: 'scope-a', name: 'api-docs', dir: '/root/api-docs' }],
    });
    assert.match(html, /草稿待保存/);
    assert.match(html, /AI 生成中…/);
  });
});

describe('接线守卫', () => {
  it('面板把生成交给模块级 store，不再自己持有生成态 / 直接发请求', () => {
    assert.match(panelSrc, /startDirAgentsGenerate\(target, \{ mode: 'generate' \}\)/);
    assert.match(panelSrc, /useDirAgentsTasks\(\)/);
    assert.doesNotMatch(panelSrc, /setGenerating\(/, '生成态应来自 store，不再用组件本地布尔');
    assert.doesNotMatch(panelSrc, /generateDirAgents\(/, '面板不再直接调生成 API');
  });

  it('关闭抽屉只收起，不清任务；生成中底栏显示「收起」', () => {
    assert.match(panelSrc, /const closeDrawer = \(\): void => \{ setDrawer\(null\); \}/);
    assert.match(panelSrc, /\{generating \? '收起' : '取消'\}/);
    // 保存中禁用 AI 生成 / 修改，避免与保存返回抢同一份草稿
    assert.match(panelSrc, /disabled=\{readOnly \|\| generating \|\| saving \|\| drawerIsLocal \|\| !llmReady\}[^>]*onClick=\{aiGenerate\}/, 'AI 生成受保存中与 LLM 未配置双重门禁');
    assert.match(panelSrc, /disabled=\{readOnly \|\| generating \|\| saving \|\| drawerIsLocal \|\| !llmReady\}[^>]*onClick=\{\(\) => setReviseOpen/, 'AI 修改按钮也受 LLM 门禁');
    assert.match(panelSrc, /disabled=\{!llmReady\} onClick=\{aiRevise\}>开始修改/, '开始修改按钮受 LLM 门禁');
    assert.equal((panelSrc.match(/if \(!llmReady\) \{ showToast\(LLM_GATE_HINT, true\); return; \}/g) ?? []).length, 2, 'aiGenerate 与 aiRevise 的 !llmReady 分支均提示原因后拦截');
  });

  it('保存清草稿带修订号守卫（旧保存不误清新草稿）', () => {
    assert.match(panelSrc, /clearDirAgentsDraft\(key, pendingDraftRev\)/);
    assert.match(storeSrc, /if \(expectedDraftRev !== undefined && cur\.draftRev !== expectedDraftRev\) return;/);
  });

  it('重开抽屉优先使用 store 里的待保存草稿；loadDesc 晚到不覆盖', () => {
    assert.match(panelSrc, /readDirAgentsTask\(key\)\?\.draft/);
    assert.match(panelSrc, /seq !== openSeqRef\.current/);
    assert.match(panelSrc, /if \(readDirAgentsTask\(key\)\?\.draft == null\) setDraft\(fresh\.content\)/);
  });

  it('移除目标时清掉其任务与草稿；配置刷新 prune 不存在的目标', () => {
    assert.match(panelSrc, /clearDirAgentsTask\(descKey\('dir', row\.scope\)\)/);
    assert.match(panelSrc, /clearDirAgentsTask\(descKey\('res', res\.scope, res\.name\)\)/);
    assert.match(panelSrc, /pruneDirAgentsTasks\(active\)/);
  });

  it('行状态标签与样式类都在', () => {
    assert.match(panelSrc, /ar-desc__tag--busy/);
    assert.match(panelSrc, /ar-desc__tag--pending/);
    assert.match(panelSrc, /AI 生成中…/);
    assert.match(panelSrc, /草稿待保存/);
    assert.match(cssSrc, /\.ar-desc__tag--busy/);
    assert.match(cssSrc, /\.ar-desc__tag--pending/);
  });

  it('store：完成 / 失败走全局 toast；401 / 登出清空', () => {
    assert.match(storeSrc, /globalToast\.push/);
    assert.match(storeSrc, /dirAgentsSuccessMessage\(target, opts\.mode, truncated\)/);
    assert.match(storeSrc, /dirAgentsFailureMessage\(target, opts\.mode/);
    assert.match(storeSrc, /addEventListener\(AUTH_UNAUTHORIZED_EVENT, clearDirAgentsTasks\)/);
    assert.match(storeSrc, /addEventListener\(AUTH_SIGNED_OUT_EVENT, clearDirAgentsTasks\)/);
  });
});
