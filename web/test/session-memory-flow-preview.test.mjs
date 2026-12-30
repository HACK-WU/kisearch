/**
 * 会话记忆「处理流程预览」· 纯函数 + SSR 渲染 + 静态守卫（REQ-20261230-001）
 *
 * 锁住一改就出事的口径：
 *   1. 四档 × 三条路线的启用关系与已确认原型一致（关闭全灰、只检索 → 即时检索、场景判断 → +场景判断、完整 → 全开）；
 *   2. 情境模拟按（档位, 操作）给出与原型一致的演示结果；
 *   3. 「当前」标签只认传入的已保存档位，预览切档只在浮层内生效（不渲染任何写控件回调）；
 *   4. 入口按钮：「每档一个查看流程」+「标题旁对比四种模式」，且不在 <label> 单选块内（不冒泡触发选档）；
 *   5. 样式只用 --ki-* 令牌（不写色值、不定义/覆盖项目变量）、数据层不引接口（纯 mock）。
 *
 * 运行：cd web && node --test test/session-memory-flow-preview.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const flow = await vite.ssrLoadModule('/src/lib/sessionMemoryFlow.ts');
const consent = await vite.ssrLoadModule('/src/lib/sessionConsent.ts');
const { SessionMemoryFlowDialog, SessionMemoryFlowCompareDialog } = await vite.ssrLoadModule(
  '/src/components/session-memory/SessionMemoryFlowPreview.tsx',
);
const { SessionMemoryConsentView } = await vite.ssrLoadModule(
  '/src/components/session-memory/SessionMemoryConsentView.tsx',
);
after(async () => { await vite.close(); });

function renderDialog(props = {}) {
  return renderToStaticMarkup(
    React.createElement(SessionMemoryFlowDialog, {
      initialMode: 'full',
      currentMode: 'full',
      onClose: () => {},
      ...props,
    }),
  );
}

function renderCompare(props = {}) {
  return renderToStaticMarkup(
    React.createElement(SessionMemoryFlowCompareDialog, {
      activeMode: 'full',
      onPickMode: () => {},
      onClose: () => {},
      ...props,
    }),
  );
}

const noop = () => {};
const COUNTS = { threads: 3, memories: 12, review: 2, expiringSoon: 1, unresolved: 4 };
function renderConsent(props = {}) {
  return renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(SessionMemoryConsentView, {
        scope: 'kisearch-memory',
        state: consent.createConsentState({ retain: true, model: true, organize: true, project: 'A' }),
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
        ...props,
      }),
    ),
  );
}

function buttons(html) {
  return [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    attrs: m[1],
    text: m[2].replace(/<[^>]*>/g, '').trim(),
  }));
}

describe('纯函数 · 档位与路线启用关系', () => {
  it('四档路线启用：关闭 → 0 条；只检索 → 即时检索；场景判断 → +场景判断；完整 → 全开', () => {
    assert.deepEqual(flow.flowRouteEnabled('off', 0), false);
    assert.deepEqual([0, 1, 2].map((i) => flow.flowRouteEnabled('retrieve', i)), [true, false, false]);
    assert.deepEqual([0, 1, 2].map((i) => flow.flowRouteEnabled('scene', i)), [true, true, false]);
    assert.deepEqual([0, 1, 2].map((i) => flow.flowRouteEnabled('full', i)), [true, true, true]);
  });

  it('三条路线名称与位置固定', () => {
    assert.deepEqual(flow.FLOW_ROUTES.map((r) => r.name), ['即时检索', '场景判断', '自动整理']);
    assert.deepEqual(flow.FLOW_ROUTES.map((r) => r.tone), ['green', 'blue', 'purple']);
    for (const r of flow.FLOW_ROUTES) assert.equal(r.steps.length, 3);
  });

  it('预览模式列表复用 CONSENT_MODES 的标题与顺序（不另写一份档位定义）', () => {
    const modes = flow.flowModes();
    assert.deepEqual(modes.map((m) => m.key), consent.MODE_ORDER);
    assert.deepEqual(modes.map((m) => m.title), consent.CONSENT_MODES.map((m) => m.title));
  });

  it('后端落值策略文案：场景判断起才留存会话并调用模型', () => {
    assert.match(flow.flowPolicy('off'), /不留存会话记录/);
    assert.match(flow.flowPolicy('retrieve'), /不留存会话记录/);
    assert.match(flow.flowPolicy('scene'), /留存会话记录/);
    assert.match(flow.flowPolicy('full'), /留存会话记录/);
  });
});

describe('纯函数 · 情境模拟（档位 × 操作）', () => {
  it('七项模拟操作齐全且顺序固定', () => {
    assert.deepEqual(
      flow.FLOW_SCENARIOS.map((s) => s.action),
      ['发送问题', '输入「继续」', '后台未完成时继续', '换个问题', '恢复会话', '压缩成功', '结束会话'],
    );
  });

  it('关闭档：任何操作都不追加会话记忆', () => {
    for (let i = 0; i < flow.FLOW_SCENARIOS.length; i++) {
      const story = flow.flowStory('off', i);
      assert.equal(story.process[0], '会话记忆已关闭');
      assert.equal(story.result[0], '不追加会话记忆');
    }
  });

  it('完整档：压缩成功/结束会话触发自动整理，保存不立即推送', () => {
    for (const choice of [5, 6]) {
      const story = flow.flowStory('full', choice);
      assert.equal(story.process[0], '后台整理有效问答');
      assert.match(story.result[1], /保存不会立即推送/);
    }
  });

  it('只检索 / 场景判断档：压缩成功与结束会话不触发自动整理', () => {
    for (const mode of ['retrieve', 'scene']) {
      for (const choice of [5, 6]) {
        const story = flow.flowStory(mode, choice);
        assert.equal(story.process[0], '未开启自动整理');
        assert.equal(story.result[0], '没有新增自动记忆');
      }
    }
  });

  it('场景判断档：后台未完成时继续不等待、恢复会话可补发、换问题清除旧候选', () => {
    assert.equal(flow.flowStory('scene', 2).process[0], '后台仍在筛选');
    assert.equal(flow.flowStory('scene', 2).result[0], '本轮没有补发');
    assert.match(flow.flowStory('scene', 4).result[1], /随本次恢复注入/);
    assert.equal(flow.flowStory('scene', 3).process[0], '清除上轮候选');
    assert.equal(flow.flowStory('scene', 1).process[0], '上一轮候选已就绪');
  });

  it('只检索档：没有后台筛选，无候选可补发', () => {
    assert.equal(flow.flowStory('retrieve', 1).process[0], '没有后台筛选');
    assert.equal(flow.flowStory('retrieve', 4).result[0], '没有候选可补发');
  });
});

describe('SSR 渲染 · 流程预览浮层', () => {
  it('是模态浮层：标题 + 副标题 + 仅预览声明', () => {
    const html = renderDialog();
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-modal="true"/);
    assert.match(html, /aria-label="会话记忆处理流程"/);
    assert.match(html, /预览不同模式下，记忆何时进入 AI 的上下文。/);
    assert.match(html, /仅预览，不更改当前库设置/);
  });

  it('四档模式按钮齐全；「当前」标签只标在传入的已保存档位（与预览档位无关）', () => {
    const html = renderDialog({ initialMode: 'scene', currentMode: 'full' });
    const modeButtons = buttons(html).filter((b) => b.attrs.includes('class="smp-flow__mode"'));
    const titles = modeButtons.map((b) => b.text);
    assert.ok(titles.some((t) => t.startsWith('关闭')), '应有「关闭」预览模式');
    assert.ok(titles.some((t) => t.startsWith('只检索')));
    assert.ok(titles.some((t) => t.startsWith('检索 + 场景判断')));
    assert.ok(titles.some((t) => t.startsWith('完整')));
    assert.equal((html.match(/smp-flow__tag/g) ?? []).length, 1, '「当前」标签只能出现一次');
    assert.match(html, /完整<em class="smp-flow__tag">当前<\/em>/, '「当前」应跟随已保存档位（完整），而不是预览档位（检索 + 场景判断）');
  });

  it('预览档位决定启用路线：完整 9 个节点可点；关闭 9 个节点全禁用并标「未启用」', () => {
    const full = renderDialog({ initialMode: 'full' });
    assert.equal((full.match(/class="smp-flow__stop"/g) ?? []).length, 9);
    assert.equal((full.match(/未启用/g) ?? []).length, 0);

    const off = renderDialog({ initialMode: 'off' });
    assert.equal((off.match(/class="smp-flow__stop" disabled/g) ?? []).length, 9);
    assert.equal((off.match(/未启用/g) ?? []).length, 3);

    const scene = renderDialog({ initialMode: 'scene' });
    assert.equal((scene.match(/class="smp-flow__stop" disabled/g) ?? []).length, 3, '场景判断档只灰自动整理（3 个节点）');
  });

  it('节点按钮齐全（9 个），详情文案挂在步骤数据上（等待规则/去重限制）', () => {
    const html = renderDialog();
    for (const route of flow.FLOW_ROUTES) {
      for (const step of route.steps) {
        assert.ok(html.includes(step.label), `应渲染节点「${step.label}」`);
        assert.ok(step.detail.length > 10, `节点「${step.label}」应有详情说明`);
      }
    }
    assert.match(flow.FLOW_ROUTES[0].steps[1].detail, /检索等待预算为 200 ms/);
    assert.match(flow.FLOW_ROUTES[1].steps[2].detail, /新实质输入会清除旧候选/);
  });

  it('节点说明是节点下方悬浮框（初始收起，只有一个流程浮层、不再有详情模态弹窗）', () => {
    const html = renderDialog();
    assert.equal((html.match(/aria-expanded="false"/g) ?? []).length, 9, '9 个节点都声明可展开');
    assert.equal((html.match(/smp-flow__bubble/g) ?? []).length, 0, '初始不渲染说明气泡');
    assert.equal((html.match(/role="dialog"/g) ?? []).length, 1, '初始只有流程浮层一个 dialog（无节点详情弹窗）');
    assert.equal((html.match(/class="smp-flow__step"/g) ?? []).length, 9, '每个节点包在定位格子里');
  });

  it('currentMode 未知（null）时不渲染「当前」标签', () => {
    const html = renderDialog({ initialMode: 'full', currentMode: null });
    assert.equal((html.match(/smp-flow__tag/g) ?? []).length, 0);
  });

  it('情境模拟：七项操作 + 默认情境结果随档位变化', () => {
    const full = renderDialog({ initialMode: 'full' });
    for (const s of flow.FLOW_SCENARIOS) assert.ok(full.includes(s.action), `应渲染模拟操作「${s.action}」`);
    assert.match(full, /“导出功能怎么做？”/);
    assert.match(full, /本轮可用「默认导出 CSV」/);

    const off = renderDialog({ initialMode: 'off' });
    assert.match(off, /不追加会话记忆/);
    assert.match(off, /原有基础注入机制照常工作，已有记忆保留。/);
  });

  it('对比按钮在浮层内可用（点开对比表）', () => {
    const html = renderDialog();
    assert.ok(buttons(html).some((b) => b.text === '对比四种模式'));
  });
});

describe('SSR 渲染 · 四档对比表', () => {
  it('四列 = 四档（列头是按钮，可进入对应模式）', () => {
    const html = renderCompare({ activeMode: 'retrieve' });
    assert.match(html, /aria-label="四种模式对比"/);
    const headerButtons = buttons(html);
    for (const title of ['关闭', '只检索', '检索 + 场景判断', '完整']) {
      assert.ok(headerButtons.some((b) => b.text === title), `列头应有「${title}」按钮`);
    }
  });

  it('对比行与原型一致（八行）+ 高亮列跟随 activeMode', () => {
    const html = renderCompare({ activeMode: 'retrieve' });
    for (const row of flow.FLOW_COMPARE_ROWS) assert.ok(html.includes(`>${row.name}<`), `应有对比行「${row.name}」`);
    assert.match(html, /仅比较会话记忆增量能力/);
    // 只检索列高亮 = 2 个 th 之外还有整列 td 带 is-active；关闭列不应高亮
    const activeCells = html.match(/class="is-active"/g) ?? [];
    assert.equal(activeCells.length, flow.FLOW_COMPARE_ROWS.length + 1, '1 个表头 + 8 行数据（只检索列）');
  });

  it('高亮列与 activeMode 对应（scene）', () => {
    const html = renderCompare({ activeMode: 'scene' });
    assert.match(html, /class="is-active"[^>]*><button type="button">检索 \+ 场景判断<\/button>/);
  });

  it('activeMode 未知（null）时不高亮任何列；表头带 scope 与 aria-current', () => {
    const none = renderCompare({ activeMode: null });
    assert.equal((none.match(/class="is-active"/g) ?? []).length, 0);
    assert.equal((none.match(/aria-current="true"/g) ?? []).length, 0);

    const full = renderCompare({ activeMode: 'full' });
    assert.equal((full.match(/aria-current="true"/g) ?? []).length, 1);
    assert.equal((full.match(/scope="col"/g) ?? []).length, 5, '1 个行标题 + 4 个档位列头');
    assert.equal((full.match(/scope="row"/g) ?? []).length, flow.FLOW_COMPARE_ROWS.length);
  });
});

describe('SSR 渲染 · 设置页入口按钮', () => {
  it('四个档位卡片内不再有「查看流程」按钮（入口在面板标题行）', () => {
    const html = renderConsent();
    assert.equal(buttons(html).filter((b) => b.text === '查看流程').length, 0, '档位卡片内不应再有「查看流程」');
    const labels = [...html.matchAll(/<label class="smp-consent__mode[^"]*"[\s\S]*?<\/label>/g)].map((m) => m[0]);
    assert.equal(labels.length, 4, '四档仍是独立 <label> 单选块');
  });

  it('区域标题旁有「对比四种模式」入口；默认不渲染任何弹窗', () => {
    const html = renderConsent();
    const compareBtn = buttons(html).find((b) => b.text === '对比四种模式');
    assert.ok(compareBtn, '标题旁应有「对比四种模式」');
    assert.ok(html.indexOf('对比四种模式') < html.indexOf('class="smp-chip"'), '按钮应紧随标题（在 scope chip 之前）');
    assert.doesNotMatch(html, /role="dialog"/, '未点击时不渲染弹窗');
  });

  it('只读态：对比入口仍可用（仅预览，不写配置）', () => {
    const html = renderConsent({ readOnly: true, writeDenied: true });
    const compareBtn = buttons(html).find((b) => b.text === '对比四种模式');
    assert.ok(compareBtn, '只读态下「对比四种模式」仍可点');
    assert.doesNotMatch(compareBtn.attrs, /disabled/);
  });
});

describe('静态守卫 · 令牌与 mock 边界', () => {
  const cssSrc = fs.readFileSync(path.join(webRoot, 'src/styles/session-memory-prompts.css'), 'utf8');
  const flowAt = cssSrc.indexOf('会话记忆处理流程预览');
  const flowCss = flowAt >= 0 ? cssSrc.slice(flowAt) : '';

  it('smp-flow 样式块存在（定位失败不得静默通过后续令牌断言）', () => {
    assert.ok(flowAt >= 0, 'session-memory-prompts.css 应包含 smp-flow 样式块注释头');
    assert.match(flowCss, /\.smp-flow__bubble\s*\{/, '应包含节点说明气泡样式');
  });

  it('smp-flow 样式只用 --ki-* 令牌：不写字面色值、不定义/覆盖 --ki-* 变量', () => {
    assert.ok(flowCss.length > 0, '应存在 smp-flow 样式块');
    assert.doesNotMatch(flowCss, /#[0-9a-fA-F]{3,8}\b/, 'smp-flow 样式不应写死色值');
    assert.doesNotMatch(flowCss, /(^|\n)\s*--ki-[a-z0-9-]+\s*:/i, '不应定义/覆盖 --ki-* 变量');
    assert.doesNotMatch(flowCss, /(^|\n)\s*--(mem|gov)-[a-z0-9-]+\s*:/i);
  });

  it('数据层是纯 mock：不引入接口/请求', () => {
    const src = fs.readFileSync(path.join(webRoot, 'src/lib/sessionMemoryFlow.ts'), 'utf8');
    assert.doesNotMatch(src, /@\/api|fetch\(|XMLHttpRequest|axios/);
  });

  it('流程预览用到的图标都在 icons.tsx 里（Icon 对未知名称静默返回 null）', () => {
    const iconsSrc = fs.readFileSync(path.join(webRoot, 'src/components/icons.tsx'), 'utf8');
    for (const name of ['power', 'bolt', 'send', 'filter', 'compare', 'archive', 'workflow', 'chat', 'search', 'spark', 'clock', 'book', 'layers', 'database', 'info', 'lock', 'x', 'check', 'arrow', 'pause']) {
      assert.ok(new RegExp(`(^|\\s)'?${name}'?:`, 'm').test(iconsSrc), `icons.tsx 缺少图标 ${name}`);
    }
  });
});
