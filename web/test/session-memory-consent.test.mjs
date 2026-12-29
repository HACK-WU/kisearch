/**
 * 库级会话记忆开关（consent）· 纯函数 + SSR 渲染（REQ-20261228-001 后续）
 *
 * 锁住纯函数测不到、但一改就出事的事：
 *   1. **四档齐全且顺序固定**（关闭 → 只检索 → 检索 + 场景判断 → 完整），不暴露三个独立开关；
 *   2. **只读 / 视图 / 未配置代码目录**三态下写控件是真 `disabled` 或**不渲染**（不是 CSS 假装）；
 *   3. 项目简介 700 字计数与超限（超限必须拦下保存，否则后端会 SESSION_CONSENT_INVALID）；
 *   4. 会清空会话记录时**必须**弹二次确认，且文案与口径一致；
 *   5. 切档不吞掉已写的项目简介草稿。
 *
 * 运行：cd web && node --test test/session-memory-consent.test.mjs
 * （需 Node ≥ 20：vite 8 依赖 node:util 的 styleText）
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});

const lib = await vite.ssrLoadModule('/src/lib/sessionConsent.ts');
const { SessionMemoryConsentView } = await vite.ssrLoadModule(
  '/src/components/session-memory/SessionMemoryConsentView.tsx',
);
after(async () => { await vite.close(); });

const noop = () => {};
const COUNTS = { threads: 3, memories: 12, review: 2, expiringSoon: 1, unresolved: 4 };

const base = {
  scope: 'kisearch-memory',
  state: lib.createConsentState(null),
  cwd: '/root/knowledge-indexer',
  counts: COUNTS,
  status: 'ready',
  loadError: null,
  readOnly: false,
  writeDenied: false,
  isView: false,
  viewMembers: [],
  unmapped: false,
  saving: false,
  confirm: null,
  onMode: noop,
  onProject: noop,
  onReset: noop,
  onSave: noop,
  onTurnOff: noop,
  onConfirm: noop,
  onCancelConfirm: noop,
  onSwitchScope: noop,
  onRetry: noop,
};

function render(props = {}) {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, null, React.createElement(SessionMemoryConsentView, { ...base, ...props })),
  );
}

/** 按按钮文案（去标签后精确匹配）取开标签属性；`disabled` 只可能出现在开标签上 */
function buttonAttrs(html, label) {
  const re = /<button([^>]*)>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const text = m[2].replace(/<[^>]*>/g, '').trim();
    if (text === label) return m[1];
  }
  return null;
}

/** 四个单选项的 <label> 块（顺序即 DOM 顺序） */
function modeLabels(html) {
  return [...html.matchAll(/<label class="smp-consent__mode[^"]*"[\s\S]*?<\/label>/g)].map((m) => m[0]);
}

function radioTags(html) {
  return [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map((m) => m[0]);
}

function textareaTag(html) {
  const start = html.indexOf('<textarea');
  assert.ok(start >= 0, '应渲染项目简介 textarea');
  return html.slice(start, html.indexOf('>', start) + 1);
}

describe('纯函数 · 四档与后端落值', () => {
  it('四档齐全，顺序固定', () => {
    assert.deepEqual(lib.MODE_ORDER, ['off', 'retrieve', 'scene', 'full']);
    assert.equal(lib.CONSENT_MODES.length, 4);
  });

  it('每档落到后端的三个布尔与口径一致（只检索 = 全 false）', () => {
    assert.equal(lib.flagsForMode('off'), null);
    assert.deepEqual(lib.flagsForMode('retrieve'), { retain: false, model: false, organize: false });
    assert.deepEqual(lib.flagsForMode('scene'), { retain: true, model: true, organize: false });
    assert.deepEqual(lib.flagsForMode('full'), { retain: true, model: true, organize: true });
  });

  it('后端 consent → 档位（null = 未开启）', () => {
    assert.equal(lib.modeOfConsent(null), 'off');
    assert.equal(lib.modeOfConsent(undefined), 'off');
    assert.equal(lib.modeOfConsent({ retain: false, model: false, organize: false }), 'retrieve');
    assert.equal(lib.modeOfConsent({ retain: true, model: true, organize: false }), 'scene');
    assert.equal(lib.modeOfConsent({ retain: true, model: true, organize: true }), 'full');
  });

  it('回显文案逐档可核对', () => {
    assert.match(lib.backendValueText('off'), /consent = null/);
    assert.equal(lib.backendValueText('retrieve'), '后端落值：retain ✗ · model ✗ · organize ✗');
    assert.equal(lib.backendValueText('scene'), '后端落值：retain ✓ · model ✓ · organize ✗');
    assert.equal(lib.backendValueText('full'), '后端落值：retain ✓ · model ✓ · organize ✓');
  });

  it('项目简介只在场景判断两档可编辑', () => {
    assert.equal(lib.projectEditable('off'), false);
    assert.equal(lib.projectEditable('retrieve'), false);
    assert.equal(lib.projectEditable('scene'), true);
    assert.equal(lib.projectEditable('full'), true);
  });

  it('700 字上限：边界通过、超出拦下（按后端同口径的 UTF-16 长度）', () => {
    assert.equal(lib.PROJECT_MAX, 700);
    assert.equal(lib.validateProject('字'.repeat(700)), '');
    assert.match(lib.validateProject('字'.repeat(701)), /超过 700 字上限/);
    // 后端按 policy.project.length 校验：代理对算 2，前端必须同口径，否则前端放行、后端拒写
    assert.match(lib.validateProject('😀'.repeat(351)), /超过 700 字上限/);
  });
});

describe('纯函数 · 草稿状态机与二次确认', () => {
  it('切档保留项目简介草稿，撤销回到已保存值', () => {
    let state = lib.createConsentState({ retain: true, model: true, organize: false, project: '原简介' });
    state = lib.consentReducer(state, { type: 'project', text: '我正在写的简介' });
    state = lib.consentReducer(state, { type: 'mode', mode: 'retrieve' });
    assert.equal(state.project, '我正在写的简介', '切档不得吞掉草稿');
    assert.equal(state.mode, 'retrieve');
    state = lib.consentReducer(state, { type: 'mode', mode: 'scene' });
    assert.equal(state.project, '我正在写的简介');

    const reset = lib.consentReducer(state, { type: 'reset' });
    assert.equal(reset.mode, reset.savedMode);
    assert.equal(reset.project, reset.savedProject);
  });

  it('dirty：切档算改动；只改简介算改动；关闭 / 只检索档不比简介', () => {
    const saved = lib.createConsentState({ retain: true, model: true, organize: true, project: 'A' });
    assert.equal(lib.isConsentDirty(saved), false);
    assert.equal(lib.isConsentDirty({ ...saved, mode: 'scene' }), true);
    assert.equal(lib.isConsentDirty({ ...saved, project: 'B' }), true);
    // 关闭档不发 project，比简介没有意义（否则切到关闭永远显示「未保存」）
    assert.equal(lib.isConsentDirty({ ...saved, mode: 'off', project: 'B' }), true, '档位变了仍算改动');
    assert.equal(
      lib.isConsentDirty({ ...saved, savedMode: 'retrieve', mode: 'retrieve', project: 'B', savedProject: 'A' }),
      false,
      '只检索档不比简介',
    );
  });

  it('hydrate 把草稿与已保存一起对齐', () => {
    const dirty = { mode: 'full', project: 'x', savedMode: 'off', savedProject: '' };
    const next = lib.consentReducer(dirty, {
      type: 'hydrate',
      consent: { retain: true, model: true, organize: false, project: '后端现值' },
    });
    assert.equal(next.mode, 'scene');
    assert.equal(next.savedMode, 'scene');
    assert.equal(next.project, '后端现值');
  });

  it('切换档位：只要档位真的变了就必须确认（不看会话记录数）；点回当前档位不弹', () => {
    const state = lib.createConsentState({ retain: true, model: true, organize: true, project: 'A' });
    assert.equal(lib.switchConfirmKind(state, 'scene'), 'switch');
    assert.equal(lib.switchConfirmKind(state, 'retrieve'), 'switch');
    assert.equal(lib.switchConfirmKind(state, 'off'), 'off');
    assert.equal(lib.switchConfirmKind(state, 'full'), null, '点回当前档位无事可做');
    // 没有会话记录也要确认：切换本身会清空记录，且用户要求切之前先问一句
    assert.equal(lib.switchConfirmKind(state, 'scene'), 'switch');
  });

  it('确认文案与口径一致', () => {
    assert.equal(
      lib.confirmCopy('switch').text,
      '切换模式会清空本库当前的会话记录（时间线）。已生成的自动记忆不会删除，可在记忆管理页单独停用或删除。',
    );
    assert.equal(lib.confirmCopy('off').text, '立即停止注入、记录与整理，并清空会话记录；已有自动记忆保留。');
    // 带目标档位时标题点名要切到哪一档
    assert.equal(lib.confirmCopy('switch', 'full').title, '切换到「完整」');
    assert.equal(lib.confirmCopy('switch').title, '切换会话记忆模式');
  });

  it('切到会下线项目简介的档位：文案必须先说清楚（否则用户写的简介会被静默清掉）', () => {
    const note = '切到该档位后，项目简介会从后端下线';
    // 有简介 + 目标档位不可编辑 → 追加说明
    assert.match(lib.confirmCopy('switch', 'retrieve', '我写的简介').text, new RegExp(note));
    assert.match(lib.confirmCopy('off', 'off', '我写的简介').text, new RegExp(note));
    // 目标档位仍可编辑简介 → 不加这句（避免噪音）
    assert.doesNotMatch(lib.confirmCopy('switch', 'full', '我写的简介').text, new RegExp(note));
    assert.doesNotMatch(lib.confirmCopy('switch', 'scene', '我写的简介').text, new RegExp(note));
    // 没写简介 → 不加
    assert.doesNotMatch(lib.confirmCopy('switch', 'retrieve', '   ').text, new RegExp(note));
  });

  it('applySavedConsent：保存到不可编辑档位时保留简介草稿，切回可编辑档位后采用后端现值', () => {
    const prev = lib.createConsentState({ retain: true, model: true, organize: true, project: '我写的简介' });
    // 切到「只检索」保存：前端不发 project，后端把它清掉 → 草稿必须留着
    const afterRetrieve = lib.applySavedConsent(prev, { retain: false, model: false, organize: false });
    assert.equal(afterRetrieve.mode, 'retrieve');
    assert.equal(afterRetrieve.savedMode, 'retrieve');
    assert.equal(afterRetrieve.project, '我写的简介', '草稿不得被后端的空值冲掉');
    assert.equal(afterRetrieve.savedProject, '', '已保存值按后端现值');
    assert.equal(lib.isConsentDirty(afterRetrieve), false, '不可编辑档位不比简介');
    // 关闭（DELETE → consent: null）同理
    const afterOff = lib.applySavedConsent(prev, null);
    assert.equal(afterOff.mode, 'off');
    assert.equal(afterOff.project, '我写的简介');
    // 目标档位可编辑简介：以后端现值为准
    const afterFull = lib.applySavedConsent(prev, { retain: true, model: true, organize: true, project: '后端现值' });
    assert.equal(afterFull.project, '后端现值');
  });
});

describe('SSR 渲染 · 四档与回显', () => {
  it('四档齐全且顺序固定，每档一行标题 + 一句说明', () => {
    const labels = modeLabels(render());
    assert.equal(labels.length, 4);
    const titles = labels.map((l) => l.match(/smp-consent__mode-title">([^<]*)</)[1]);
    assert.deepEqual(titles, ['关闭', '只检索', '检索 + 场景判断', '完整']);
    for (const l of labels) assert.match(l, /smp-consent__mode-desc">[^<]{6,}</);
  });

  it('是单选（radio），不是三个独立开关', () => {
    const radios = radioTags(render());
    assert.equal(radios.length, 4);
    for (const tag of radios) assert.match(tag, /type="radio"/);
    assert.equal(radios.filter((t) => /checked/.test(t)).length, 1);
  });

  it('选中「检索 + 场景判断」时回显后端落值', () => {
    const html = render({
      state: lib.createConsentState({ retain: true, model: true, organize: false, project: '' }),
    });
    assert.match(html, /后端落值：retain ✓ · model ✓ · organize ✗/);
  });

  it('选中「关闭」时回显 consent = null', () => {
    assert.match(render(), /后端落值：consent = null/);
  });

  it('头部：当前库 chip + 仅对本库生效 + 状态徽标', () => {
    const html = render({
      state: lib.createConsentState({ retain: true, model: true, organize: true, project: '' }),
    });
    assert.match(html, /当前库会话记忆/);
    assert.match(html, /kisearch-memory/);
    assert.match(html, /仅对本库生效/);
    assert.match(html, /完整/);
  });

  it('本库现状五项计数齐全；计数未知时显示 —', () => {
    const html = render();
    for (const label of ['会话', '自动记忆', '待确认', '48h 内到期', '关联待处理']) {
      assert.ok(html.includes(label), `应渲染计数「${label}」`);
    }
    assert.match(html, /<dd>3<\/dd>/);
    assert.match(html, /<dd>12<\/dd>/);
    assert.match(render({ counts: null }), /<dd>—<\/dd>/);
  });

  it('代码目录行给出 cwd 与去配置入口', () => {
    const html = render();
    assert.match(html, /代码目录/);
    assert.match(html, /\/root\/knowledge-indexer/);
    assert.match(html, /href="\/settings\/ai\?cap=shared"/);
    assert.match(html, /去 AI 资源配置/);
  });
});

describe('SSR 渲染 · 只读 / 视图 / 未配置目录', () => {
  it('只读：不渲染保存 / 关闭 / 撤销，单选与 textarea 真 disabled，显示「需要写权限」', () => {
    const html = render({ readOnly: true, writeDenied: true });
    assert.equal(buttonAttrs(html, '保存设置'), null, '只读态不得出现保存按钮');
    assert.equal(buttonAttrs(html, '关闭会话记忆'), null, '只读态不得出现关闭按钮');
    assert.equal(buttonAttrs(html, '撤销修改'), null, '只读态不得出现撤销按钮');
    assert.match(html, /需要写权限（knowledge\.write）才能修改本库开关。/);
    assert.match(html, /只读/);
    for (const tag of radioTags(html)) assert.match(tag, /disabled/);
    assert.match(textareaTag(html), /disabled/);
  });

  it('鉴权未就绪：同样锁住，但不说「需要写权限」', () => {
    const html = render({ readOnly: true, writeDenied: false });
    assert.equal(buttonAttrs(html, '保存设置'), null);
    assert.match(html, /正在确认权限，暂不可修改。/);
    assert.doesNotMatch(html, /需要写权限（knowledge\.write）/);
  });

  it('视图 scope：整卡禁用 + 不可写文案 + 切回物理库按钮', () => {
    const html = render({ isView: true, scope: 'kisearch-docs', viewMembers: ['kisearch-memory', 'kisearch-xperts'] });
    assert.match(html, /会话记忆按物理库生效，视图下不可写/);
    assert.match(html, /切回物理库「kisearch-memory」/);
    assert.match(html, /切回物理库「kisearch-xperts」/);
    assert.match(html, /视图/);
    assert.equal(buttonAttrs(html, '保存设置'), null);
    for (const tag of radioTags(html)) assert.match(tag, /disabled/);
  });

  it('视图成员未知时给出兜底文案，不渲染空按钮', () => {
    const html = render({ isView: true, scope: 'kisearch-docs', viewMembers: [] });
    assert.match(html, /视图成员未知，请在顶栏切换到具体知识库。/);
    assert.doesNotMatch(html, /切回物理库「/);
  });

  it('未配置代码目录：卡顶告警条 + 去配置链接 + 保存禁用', () => {
    const html = render({ unmapped: true, cwd: null });
    assert.match(html, /该知识库还没有配置代码目录映射/);
    assert.match(html, /href="\/settings\/ai\?cap=shared"/);
    assert.match(html, /未配置/);
    // 选中非关闭档时主操作是「保存设置」，必须是真 disabled
    const dirty = render({
      unmapped: true,
      cwd: null,
      state: lib.createConsentState({ retain: true, model: true, organize: true, project: '' }),
    });
    assert.match(buttonAttrs(dirty, '保存设置'), /disabled/);
  });
});

describe('SSR 渲染 · 项目简介计数与超限', () => {
  const saved = { retain: true, model: true, organize: true, project: '' };

  it('关闭 / 只检索档：textarea 禁用并注明「开启场景判断后才注入」', () => {
    const html = render({ state: lib.createConsentState(null) });
    assert.match(textareaTag(html), /disabled/);
    assert.match(html, /开启场景判断后才注入/);
  });

  it('700 字：通过，计数显示 700 / 700，保存可点', () => {
    const state = { ...lib.createConsentState(saved), project: '字'.repeat(700) };
    const html = render({ state });
    assert.match(html, /700 \/ 700 字/);
    assert.ok(!/disabled/.test(buttonAttrs(html, '保存设置')), '未超限时保存应可点');
  });

  it('701 字：标红 + 给出原因 + 保存真 disabled', () => {
    const state = { ...lib.createConsentState(saved), project: '字'.repeat(701) };
    const html = render({ state });
    assert.match(html, /701 \/ 700 字/);
    assert.match(html, /smp-consent__count is-error/);
    assert.match(html, /项目简介超过 700 字上限（当前 701 字）/);
    assert.match(textareaTag(html), /aria-invalid="true"/);
    assert.match(buttonAttrs(html, '保存设置'), /disabled/);
  });

  it('切档保留草稿：切到只检索后简介文本仍在（只是被禁用）', () => {
    const state = { ...lib.createConsentState(saved), mode: 'retrieve', project: '切档前写的简介' };
    const html = render({ state });
    assert.match(html, /切档前写的简介/);
    assert.match(textareaTag(html), /disabled/);
  });
});

describe('SSR 渲染 · 操作区与二次确认', () => {
  it('无改动：保存 / 撤销都不可点（避免发出必然无效的请求）', () => {
    const html = render({ state: lib.createConsentState({ retain: true, model: true, organize: true, project: 'A' }) });
    assert.match(buttonAttrs(html, '保存设置'), /disabled/);
    assert.match(buttonAttrs(html, '撤销修改'), /disabled/);
  });

  it('有未保存修改：主操作可点且带高亮类', () => {
    const state = { ...lib.createConsentState({ retain: true, model: true, organize: true, project: 'A' }), mode: 'scene' };
    const html = render({ state });
    const attrs = buttonAttrs(html, '保存设置');
    assert.ok(!/disabled/.test(attrs), '有改动时保存应可点');
    assert.match(attrs, /smp-consent__action--dirty/);
  });

  it('选中「关闭」档：主操作换成危险态的「关闭会话记忆」', () => {
    const off = render({ state: { ...lib.createConsentState({ retain: true, model: true, organize: true, project: '' }), mode: 'off' } });
    const attrs = buttonAttrs(off, '关闭会话记忆');
    assert.ok(attrs, '关闭档应渲染关闭按钮');
    assert.match(attrs, /ki-btn--danger/);
    assert.equal(buttonAttrs(off, '保存设置'), null, '关闭档不渲染保存设置（关闭走 DELETE）');

    const alreadyOff = render({ state: lib.createConsentState(null) });
    assert.match(buttonAttrs(alreadyOff, '关闭会话记忆'), /disabled/, '已经是关闭态时无事可做');
  });

  it('保存中：按钮禁用并显示进行中文案', () => {
    const state = { ...lib.createConsentState({ retain: true, model: true, organize: true, project: 'A' }), mode: 'scene' };
    const html = render({ state, saving: true });
    assert.match(buttonAttrs(html, '保存中…'), /disabled/);
  });

  it('切换模式确认弹窗：文案与口径一致', () => {
    const html = render({ confirm: 'switch' });
    assert.match(html, /role="dialog"/);
    assert.match(html, /切换会话记忆模式/);
    assert.match(
      html,
      /切换模式会清空本库当前的会话记录（时间线）。已生成的自动记忆不会删除，可在记忆管理页单独停用或删除。/,
    );
    assert.match(html, /确认切换/);
    assert.match(html, /取消/);
  });

  it('切换确认弹窗：标题点名目标档位', () => {
    const html = render({ confirm: 'switch', confirmMode: 'full' });
    assert.match(html, /切换到「完整」/);
    assert.match(html, /确认切换/);
  });

  it('关闭确认弹窗：文案与口径一致', () => {
    const html = render({ confirm: 'off' });
    assert.match(html, /立即停止注入、记录与整理，并清空会话记录；已有自动记忆保留。/);
    assert.match(html, /确认关闭/);
  });

  it('没有确认请求时不渲染弹窗', () => {
    assert.doesNotMatch(render(), /role="dialog"/);
  });
});

describe('SSR 渲染 · 加载中与失败', () => {
  it('加载中：骨架，不渲染表单', () => {
    const html = render({ status: 'loading' });
    assert.match(html, /smp-consent__skeleton/);
    assert.equal(radioTags(html).length, 0);
    assert.equal(buttonAttrs(html, '保存设置'), null);
  });

  it('加载失败：danger 提示 + 重试', () => {
    const html = render({ status: 'error', loadError: '连接不上服务（可能正在重启或网络中断），请稍后重试' });
    assert.match(html, /读取本库会话记忆设置失败/);
    assert.match(html, /连接不上服务/);
    assert.match(html, /role="alert"/);
    assert.ok(buttonAttrs(html, '重试'), '失败态必须给重试');
    assert.equal(radioTags(html).length, 0, '失败态不渲染表单（现值未知）');
  });
});
