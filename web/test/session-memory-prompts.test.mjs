/**
 * 会话记忆提示词面板（REQ-20261228-001 · R10）· 纯函数 + SSR 渲染
 *
 * 锁住四件纯函数测不到、但一改就出事的事：
 *   1. **只读态真的不能写**：不渲染保存 / 恢复 / 撤销，textarea 是真 `readonly`，变量胶囊真 `disabled`
 *      —— 只靠 CSS 假装不可用等于没锁；
 *   2. 三张步骤卡齐全且顺序固定（场景判断 → 记忆筛选 → 自动整理）；
 *   3. **切换步骤保留未保存草稿**（状态机 + 渲染两侧都锁）；
 *   4. 校验失败时给出原因文案，且保存按钮不可用（无效模板不得覆盖生效版本）。
 *
 * 运行：cd web && node --test test/session-memory-prompts.test.mjs
 * （需 Node ≥ 20：vite 8 依赖 node:util 的 styleText）
 */
import assert from 'node:assert/strict';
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

const lib = await vite.ssrLoadModule('/src/lib/sessionPrompts.ts');
const { SAMPLES } = await vite.ssrLoadModule('/src/lib/sessionPromptSamples.ts');
const { SessionMemoryPromptsView } = await vite.ssrLoadModule(
  '/src/components/session-memory/SessionMemoryPromptsView.tsx',
);
after(async () => { await vite.close(); });

const VARS = {
  scene: ['项目简介', '近期对话', '上次场景', '候选事件'],
  select: ['当前场景', '检索锚点', '候选记忆', '事件摘要'],
  organize: ['新增轮次', '当前场景', '已有记忆', '关联事件'],
};

function mkView(step, over = {}) {
  const vars = VARS[step];
  const prompt = `默认模板 ${step}\n${vars.map((v) => `{{${v}}}`).join(' ')}`;
  return { vars, prompt, schema: `${step} 的输出约束`, revision: 2, custom: null, history: [], text: prompt, ...over };
}

function mkViews(over = {}) {
  return {
    scene: mkView('scene', over.scene),
    select: mkView('select', over.select),
    organize: mkView('organize', over.organize),
  };
}

const noop = () => {};

function render(props = {}, views = mkViews()) {
  return renderToStaticMarkup(
    React.createElement(SessionMemoryPromptsView, {
      views,
      state: lib.createPromptsState(views),
      readOnly: false,
      busy: false,
      onSelect: noop,
      onDraft: noop,
      onLoadDraft: noop,
      onChoose: noop,
      onSave: noop,
      onRestoreVersion: noop,
      preview: null,
      onPreview: noop,
      onPreviewClose: noop,
      ...props,
    }),
  );
}

/** 取第一个 <textarea …> 开标签（用于断言 readonly） */
function textareaTag(html) {
  const start = html.indexOf('<textarea');
  assert.ok(start >= 0, '应渲染 textarea');
  return html.slice(start, html.indexOf('>', start) + 1);
}

/** 取包含某段文案的 <button …> 开标签（用于断言该按钮自身是否 disabled） */
function buttonTagOf(html, text) {
  const idx = html.indexOf(text);
  assert.ok(idx >= 0, `应渲染「${text}」`);
  const start = html.lastIndexOf('<button', idx);
  assert.ok(start >= 0, `「${text}」应在按钮里`);
  return html.slice(start, html.indexOf('>', start) + 1);
}

describe('纯函数 · 模板校验（口径与后端 validate 一致）', () => {
  const vars = VARS.scene;
  const ok = `开头 ${vars.map((v) => `{{${v}}}`).join(' ')} 结尾`;

  it('完整模板通过', () => {
    assert.equal(lib.validateTemplate(ok, vars), '');
  });

  it('空正文 / 纯空白被拦下', () => {
    assert.equal(lib.validateTemplate('', vars), '提示词不能为空');
    assert.equal(lib.validateTemplate('   \n\t ', vars), '提示词不能为空');
  });

  it('缺必填变量时点名缺哪个', () => {
    const text = ok.replace('{{候选事件}}', '');
    assert.equal(lib.validateTemplate(text, vars), '缺少变量：候选事件');
  });

  it('未知变量与写错的花括号分开报', () => {
    assert.equal(lib.validateTemplate(`${ok} {{未知}}`, vars), '存在未知变量：{{未知}}');
    assert.equal(lib.validateTemplate(`${ok} {项目简介}`, vars), '请检查变量名及双花括号');
  });

  it('超长按后端上限 12000 拦下', () => {
    const long = `${ok}${'字'.repeat(12000)}`;
    assert.match(lib.validateTemplate(long, vars), /超过 12000 字上限/);
  });
});

describe('纯函数 · 差异对比 / 插入变量 / 保存入参', () => {
  it('行级差异：base 独有的行标移除，cur 的行保留', () => {
    const out = lib.diffLines('a\nb', 'a\nc');
    assert.deepEqual(out, [
      { kind: 'del', text: 'b' },
      { kind: 'same', text: 'a' },
      { kind: 'add', text: 'c' },
    ]);
  });

  it('插入变量落在光标处并返回新光标', () => {
    const r = lib.insertVariable('AB', 1, 1, '项目简介');
    assert.equal(r.text, 'A{{项目简介}}B');
    assert.equal(r.caret, 'A{{项目简介}}'.length);
  });

  it('插入变量会替换选区', () => {
    const r = lib.insertVariable('ABCD', 1, 3, 'X');
    assert.equal(r.text, 'A{{X}}D');
  });

  it('字数按码点计', () => {
    assert.equal(lib.countChars('a😀'), 2);
  });

  it('草稿与内置默认逐字相同 ⇒ 保存发 null（跟随内置版本）', () => {
    const view = mkView('scene');
    assert.equal(lib.changeForSave(view, view.prompt), null);
    assert.equal(lib.changeForSave(view, '改过的模板'), '改过的模板');
  });

  it('预览只在草稿不同于生效版本时才带 draft', () => {
    const view = mkView('scene', { custom: '自定义', text: '自定义' });
    assert.equal(lib.draftForPreview(view, '自定义'), undefined);
    assert.equal(lib.draftForPreview(view, '草稿'), '草稿');
  });
});

describe('纯函数 · 样例取值装配与 JSON 展示', () => {
  it('三步都有样例，且样例输入长度等于变量数（否则预览会被后端拒）', () => {
    for (const step of lib.STEP_ORDER) {
      const cases = SAMPLES[step];
      assert.ok(cases.length >= 3, `${step} 至少 3 组样例`);
      for (const c of cases) {
        assert.equal(c.values.length, VARS[step].length, `${step}/${c.name} 输入长度应等于变量数`);
      }
    }
  });

  it('预览入参按 vars 顺序装配', () => {
    const values = lib.toPreviewValues(['a', 'b'], ['1', '2']);
    assert.deepEqual(values, ['1', '2']);
    assert.deepEqual(lib.toPreviewValues(['a', 'b'], ['1']), ['1', '']);
  });

  it('每步展示的主输入与备注取不同下标', () => {
    assert.equal(lib.sampleLead('scene', ['p', 'q', 'r', 's']), 'q');
    assert.deepEqual(lib.sampleRemark('scene', ['p', 'q', 'r', 's']), { label: '上次场景', value: 'r' });
    assert.equal(lib.sampleLead('select', ['p', 'q', 'r', 's']), 'p');
    assert.deepEqual(lib.sampleRemark('select', ['p', 'q', 'r', 's']), { label: '检索锚点', value: 'q' });
    assert.equal(lib.sampleLead('organize', ['p', 'q', 'r', 's']), 'p');
    assert.deepEqual(lib.sampleRemark('organize', ['p', 'q', 'r', 's']), { label: '当前场景', value: 'q' });
  });

  it('JSON 美化把标量数组压成一行，并给键 / 值打标记', () => {
    const json = lib.prettyJson({ selected: ['M1', 'M3'], review: [] });
    assert.match(json, /"selected": \["M1", "M3"\]/);
    const kinds = lib.jsonTokens(json).filter((t) => t.kind !== 'plain').map((t) => `${t.kind}:${t.text}`);
    assert.ok(kinds.includes('key:"selected"'));
    assert.ok(kinds.includes('val:"M1"'));
  });
});

describe('状态机 · 切换步骤保留未保存草稿', () => {
  it('写草稿 → 切走 → 切回，草稿仍在，其他步骤不受影响', () => {
    const views = mkViews();
    let state = lib.createPromptsState(views);
    const original = { ...state.drafts };

    state = lib.promptsReducer(state, { type: 'draft', step: 'scene', text: '我在改场景判断' });
    assert.equal(lib.isStepDirty(state, views, 'scene'), true);

    state = lib.promptsReducer(state, { type: 'select', step: 'select' });
    assert.equal(state.active, 'select');
    assert.equal(state.drafts.scene, '我在改场景判断', '切步骤不得丢草稿');

    state = lib.promptsReducer(state, { type: 'select', step: 'scene' });
    assert.equal(state.drafts.scene, '我在改场景判断');
    assert.equal(state.drafts.select, original.select);
    assert.equal(state.drafts.organize, original.organize);
  });

  it('loadDraft / hydrate 只换草稿，不换当前步骤与所选样例', () => {
    const views = mkViews();
    let state = lib.createPromptsState(views);
    state = lib.promptsReducer(state, { type: 'select', step: 'organize' });
    state = lib.promptsReducer(state, { type: 'choose', step: 'organize', index: 2 });
    state = lib.promptsReducer(state, { type: 'loadDraft', step: 'organize', text: '回退后的文本' });
    assert.equal(state.active, 'organize');
    assert.equal(state.chosen.organize, 2);
    assert.equal(state.drafts.organize, '回退后的文本');

    const fresh = mkViews({ scene: { text: '服务端新版本' } });
    state = lib.promptsReducer(state, { type: 'hydrate', views: fresh });
    assert.equal(state.drafts.scene, '服务端新版本');
    assert.equal(state.active, 'organize', 'hydrate 不应把用户切回第一步');
  });
});

describe('SSR 渲染 · 结构与只读门禁', () => {
  it('三张步骤卡齐全且顺序固定', () => {
    const html = render();
    const i1 = html.indexOf('场景判断');
    const i2 = html.indexOf('记忆筛选');
    const i3 = html.indexOf('自动整理');
    assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, `步骤顺序应为 场景判断 → 记忆筛选 → 自动整理（${i1}/${i2}/${i3}）`);
    assert.match(html, /识别目标、锚点与关联事件/);
    assert.match(html, /选择相关片段与接续内容/);
    assert.match(html, /提炼决定、识别冲突与重复/);
  });

  it('顶部：标题 + 提示词全局/开关按库徽标 + 查看流程 / 版本记录入口（旧「处理流程」已移除）', () => {
    const html = render();
    assert.match(html, /会话记忆/);
    assert.match(html, /提示词全局 · 开关按库/);
    assert.match(html, /查看流程/);
    assert.match(html, /版本记录/);
    assert.doesNotMatch(html, /处理流程/);
  });

  it('beforeSteps 插槽渲染在三张步骤卡之上', () => {
    const html = render({
      beforeSteps: React.createElement('div', { className: 'slot-marker' }, '当前库会话记忆'),
    });
    const slot = html.indexOf('当前库会话记忆');
    const firstStep = html.indexOf('场景判断');
    assert.ok(slot >= 0, '应渲染插槽内容');
    assert.ok(firstStep > slot, `插槽应在步骤卡之上（${slot} / ${firstStep}）`);
  });

  it('右栏：模拟数据徽标 + 参考输出 + 预览入口', () => {
    const html = render();
    assert.match(html, /场景示例/);
    assert.match(html, /模拟数据/);
    assert.match(html, /参考输出/);
    assert.match(html, /输出约束/);
    assert.match(html, /预览完整提示词/);
    assert.match(html, /固定样例，未调用模型/);
  });

  it('页脚写明程序保障（改模板绕不过）', () => {
    assert.match(render(), /程序保障/);
  });

  it('只读态：不渲染任何写控件，textarea 真 readonly，变量胶囊真 disabled', () => {
    const html = render({ readOnly: true });
    assert.ok(!html.includes('保存修改'), '只读态不得出现保存按钮');
    assert.ok(!html.includes('恢复默认'), '只读态不得出现恢复默认');
    assert.ok(!html.includes('撤销修改'), '只读态不得出现撤销修改');
    assert.match(html, /当前为只读模式，仅显示已保存版本。/);
    assert.match(textareaTag(html), /readonly/);
    // 变量胶囊：disabled 必须落在按钮自身，而不是只靠样式
    assert.match(buttonTagOf(html, '项目简介'), /disabled/);
    assert.match(html, /输入变量/, '只读态标签从「插入变量」换成「输入变量」');
  });

  it('只读态仍可看：步骤卡、示例与预览入口都在', () => {
    const html = render({ readOnly: true });
    assert.match(html, /场景判断/);
    assert.match(html, /参考输出/);
    assert.match(html, /预览完整提示词/);
  });

  it('可写态：保存按钮存在；无改动时不可点（避免发出必然无效的 PUT）', () => {
    const html = render();
    assert.match(buttonTagOf(html, '保存修改'), /disabled/);
    assert.match(buttonTagOf(html, '撤销修改'), /disabled/);
  });

  it('校验失败：给出原因文案且保存不可用', () => {
    const views = mkViews();
    const state = lib.createPromptsState(views);
    state.drafts.scene = '把变量全删了';
    const html = render({ state }, views);
    assert.match(html, /缺少变量：/);
    assert.match(buttonTagOf(html, '保存修改'), /disabled/);
  });

  it('校验通过且有改动：保存按钮可点、撤销可用、显示「变量完整」', () => {
    const views = mkViews();
    const state = lib.createPromptsState(views);
    state.drafts.scene = `${views.scene.prompt}\n追加一句`;
    const html = render({ state }, views);
    assert.match(html, /变量完整/);
    assert.ok(!/disabled/.test(buttonTagOf(html, '保存修改')), '有改动且校验通过时保存应可点');
    assert.ok(!/disabled/.test(buttonTagOf(html, '撤销修改')), '有改动时撤销应可点');
  });

  it('切换步骤后渲染的是该步草稿，未保存的那一步带圆点', () => {
    const views = mkViews();
    const state = lib.createPromptsState(views);
    state.drafts.scene = '场景判断的未保存草稿';
    state.active = 'select';
    const html = render({ state }, views);
    assert.ok(!html.includes('场景判断的未保存草稿'), '当前步骤是记忆筛选，不应渲染场景判断的草稿');
    assert.match(html, /记忆筛选提示词/);
    assert.match(html, /title="未保存"/, '未保存的步骤卡应带圆点');
  });

  it('只读态不渲染「回退到此版本」，可写态渲染', () => {
    const views = mkViews({
      scene: { history: [{ revision: 1, text: '旧版本内容', at: 1735000000000 }] },
    });
    const writable = render({ initialSheet: 'history' }, views);
    assert.match(writable, /回退到此版本/);
    assert.match(writable, /r1 ·/, '历史条目应带版本号');
    assert.match(writable, /旧版本内容/);
    assert.ok(!render({ readOnly: true, initialSheet: 'history' }, views).includes('回退到此版本'));
  });

  it('「查看流程」打开新设计的流程预览浮层（旧处理流程清单与程序控制项已删除）', () => {
    const html = render({ initialFlowOpen: true, consentMode: 'full' });
    assert.match(html, /aria-label="会话记忆处理流程"/);
    assert.match(html, /role="dialog"/);
    assert.match(html, /完整模式/);
    assert.match(html, /即时检索/);
    assert.match(html, /场景判断/);
    assert.match(html, /自动整理/);
    assert.match(html, /对比四种模式/);
    assert.match(html, /换个操作，看看记忆去哪了/);
    // 旧「处理流程」Sheet 的内容不再出现
    assert.doesNotMatch(html, /程序控制项（修改提示词不能绕过）/);
    assert.doesNotMatch(html, /输入与即时检索/);
    assert.doesNotMatch(html, /增量整理与冲突识别/);
  });

  it('档位未知（consent 未读数）时「查看流程」按完整档打开且不标「当前」', () => {
    const html = render({ initialFlowOpen: true });
    assert.match(html, /完整模式/);
    assert.equal((html.match(/smp-flow__tag/g) ?? []).length, 0, '未知档位时不应标「当前」');
  });

  it('输出约束弹窗：展示该步 schema 与固定边界', () => {
    const html = render({ initialSheet: 'schema' });
    assert.match(html, /输出约束/);
    assert.match(html, /scene 的输出约束/);
    assert.match(html, /固定边界/);
  });

  it('对比默认弹窗：与内置默认一致时说明一致，有改动时给出增删行', () => {
    const same = render({ initialSheet: 'compare' });
    assert.match(same, /与默认版本一致/);

    const views = mkViews();
    const state = lib.createPromptsState(views);
    state.drafts.scene = `${views.scene.prompt}\n新增一行`;
    const diff = render({ state, initialSheet: 'compare' }, views);
    assert.match(diff, /红色为移除行，绿色为新增行/);
    assert.match(diff, /smp-diff__line--add/);
  });

  it('预览弹窗：展示服务端组装的 system / user，并写明不发送模型请求', () => {
    const html = render({
      preview: {
        step: 'scene',
        inputs: ['a', 'b', 'c', 'd'],
        loading: false,
        error: null,
        system: '系统提示词全文',
        user: '{"项目简介":"a"}',
        revision: 7,
      },
    });
    assert.match(html, /预览完整提示词/);
    assert.match(html, /系统提示词全文/);
    assert.match(html, /本地预览，不发送模型请求/);
    assert.match(html, /r7/);
  });
  it('回退二次确认：确认弹窗存在，未选目标版本时不可点；历史记录里不再直接发回退请求', () => {
    const html = render({ initialSheet: 'restoreVersion' });
    assert.match(html, /确认回退/);
    assert.match(html, /立即对所有知识库生效/);
    // 没有待确认目标（pendingRestore 为 null）时确认按钮必须 disabled：回退是立即全局写
    assert.match(buttonTagOf(html, '确认回退到 r'), /disabled/);

    const views = mkViews({
      scene: mkView('scene', {
        history: [{ revision: 1, at: 1798000000000, text: '旧版本内容' }],
      }),
    });
    const history = render({ initialSheet: 'history' }, views);
    assert.match(history, /回退到此版本/, '历史记录里仍提供回退入口（改为先进二次确认）');
    assert.match(history, /旧版本内容/);
  });

  it('未就绪（views / state 为 null）：只渲染 beforeSteps + statusSlot，不渲染步骤卡（开关卡单点挂载）', () => {
    const html = render({
      views: null,
      state: null,
      beforeSteps: React.createElement('div', { className: 'slot-marker' }, '当前库会话记忆'),
      statusSlot: React.createElement('p', { className: 'smp-status' }, '读取会话记忆提示词…'),
    });
    assert.match(html, /当前库会话记忆/);
    assert.match(html, /读取会话记忆提示词…/);
    assert.ok(!html.includes('场景判断提示词'), '未就绪不得渲染步骤卡');
    assert.ok(!html.includes('保存修改'), '未就绪不得渲染写控件');
  });
});

describe('真实试运行与离线预览', () => {
  it('只读不展示，打开试运行不发请求', () => {
    const onTrial = () => { throw Error('unexpected model call'); };
    assert.doesNotMatch(render({readOnly:true,onTrial}), /模型试运行/);
    assert.match(render({onTrial,initialSheet:'trial'}), /调用真实模型 · 1 次/);
  });
  it('每个场景都能还原为结构化输入', async () => {
    const {structuredSample} = await vite.ssrLoadModule('/src/lib/sessionPromptSamples.ts');
    for (const step of lib.STEP_ORDER) for (const i of SAMPLES[step].keys()) {
      const raw = structuredSample(step,i);
      assert.deepEqual(lib.toPreviewValues(VARS[step],raw.map(v => typeof v==='string' ? v : JSON.stringify(v))),raw);
      assert.ok(Array.isArray(raw[step==='scene'?1:step==='select'?2:0]));
    }
  });
});
