/**
 * AI 配置的共享卡片（`promptConfigSections.tsx`）· **渲染断言**
 *
 * 为什么用渲染而不是读源码：这三类卡片（提示词 / Skill / 思考级别 / 工具）此前在
 * `PromptConfigLayer` 里按能力各写一份，锁源码文本的测试只能锁住"某一份拷贝里那句话还在"，
 * 副本漂移（只读闸门不一致、fail-loud 漏传）它一个都抓不到 —— 2026-12-08 抽公共组件时
 * 就是这么发现三处真缺陷的。渲染断言锁的是**卡片本身的行为**，与它被哪条能力引用无关。
 *
 * 覆盖：
 *  ① ItemCard 的三态 meta（默认 / 已修改 / 内置已更新）与依赖提示结构；
 *  ② 只读闸门 —— 开关 / 新增按钮 / 恢复默认在 readOnly 下必须是 disabled
 *     （此前对话页的工具开关与「新增 skill」漏判，只靠 CSS `pointer-events` 兜）；
 *  ③ 危险组的样式类与「危险 · 默认关」文案、工具行的定位锚点；
 *  ④ 思考级别的降级 fail-loud（旧版 daemon 不下发 overridden 字段）；
 *  ⑤ `resolveToolOn` 的两套缺键口径（对话「缺键=关」/ 分析「缺键按组」）不得统一。
 *
 * 运行：cd web && node --test test/prompt-config-sections.test.mjs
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
const sections = await vite.ssrLoadModule('/src/chat/promptConfigSections.tsx');
const {
  ItemCard, PromptSection, SkillSection, ToolsSection, EffortSection, resolveToolOn, toToolGroupViews,
} = sections;
after(async () => { await vite.close(); });

/** 共享组件的源码文本 —— 仅用于 SSR 无法验证的「调用形状」断言（如回调实参个数） */
const sectionsSrc = fs.readFileSync(path.join(webRoot, 'src/chat/promptConfigSections.tsx'), 'utf8');

const render = (el) => renderToStaticMarkup(el);

/** 取包含 `needle` 的那对标签的**开始标签**（`<button ...>` / `<select ...>`），用于断言 disabled */
function openTagOf(html, needle) {
  const at = html.indexOf(needle);
  assert.ok(at >= 0, `未渲染出 ${needle}`);
  // 往前找最近的元素开始标签（文本内容在开始标签之后，属性在它里面）
  const candidates = ['<button', '<select', '<input', '<div'].map((t) => html.lastIndexOf(t, at));
  const best = Math.max(...candidates);
  assert.ok(best >= 0, `找不到 ${needle} 所属的开始标签`);
  const close = html.indexOf('>', best);
  return html.slice(best, close + 1);
}

const assertDisabled = (html, needle) => {
  const tag = openTagOf(html, needle);
  assert.match(tag, /disabled/, `${needle} 应当 disabled：${tag}`);
};
const assertEnabled = (html, needle) => {
  const tag = openTagOf(html, needle);
  assert.doesNotMatch(tag, /disabled/, `${needle} 不应 disabled：${tag}`);
};

const baseCard = {
  group: 'prompt',
  name: '基础提示词',
  content: '你是一个知识库助手。',
  isDefault: true,
  stale: false,
  onClick: () => {},
};

describe('① ItemCard 三态 meta', () => {
  it('默认：显示字数与「默认」，不带 stale / mod 修饰类', () => {
    const html = render(React.createElement(ItemCard, baseCard));
    assert.match(html, /10 字 · 默认/);
    assert.doesNotMatch(html, /item-meta--stale/);
    assert.doesNotMatch(html, /item-meta--mod/);
  });

  it('已修改：isDefault=false ⇒ 「已修改」+ mod 样式类', () => {
    const html = render(React.createElement(ItemCard, { ...baseCard, isDefault: false }));
    assert.match(html, /已修改/);
    assert.match(html, /ki-chat-cfg__item-meta--mod/);
    assert.doesNotMatch(html, /内置已更新/);
  });

  it('内置已更新：优先于「已修改」（两者同时成立时不能说成"你自己改的"）', () => {
    const html = render(React.createElement(ItemCard, { ...baseCard, isDefault: false, stale: true }));
    assert.match(html, /内置已更新/);
    assert.match(html, /ki-chat-cfg__item-meta--stale/);
    assert.doesNotMatch(html, /已修改/);
    // 说清下一步怎么走，而不是只给一句状态
    assert.match(html, /点开卡片可「恢复默认」跟上/);
  });

  it('skill 的第二行用描述（AI 的选择依据），空描述要明说后果', () => {
    const withDesc = render(React.createElement(ItemCard, {
      ...baseCard, group: 'skill', name: 'refs-locate', description: '给页面挑参考文档', content: '正文',
    }));
    assert.match(withDesc, /给页面挑参考文档/);

    const noDesc = render(React.createElement(ItemCard, {
      ...baseCard, group: 'skill', name: 'x', description: '  ', content: '正文',
    }));
    assert.match(noDesc, /未填写描述 —— AI 只能凭名称判断要不要加载它/);
  });

  it('停用态：只弱化展示，开关仍是"启用"语义', () => {
    const html = render(React.createElement(ItemCard, {
      ...baseCard, group: 'skill', disabled: true, onToggleEnabled: () => {},
    }));
    assert.match(html, /data-disabled="true"/);
    assert.match(html, /aria-checked="false"/);
    assert.match(html, /aria-label="启用 skill 基础提示词"/);
  });
});

describe('② 只读闸门（2026-12-08 修的三处漂移）', () => {
  const skill = {
    id: 'builtin-doc-editing', name: 'doc-editing', description: '改文档', content: 'c',
    enabled: true, isDefault: true, stale: false,
  };
  const skillProps = {
    skills: [skill], badge: '1 / 20 可调用', hint: 'hint', canAdd: true,
    onToggle: () => {}, onEdit: () => {}, onNoteClick: () => {}, onAdd: () => {},
  };

  it('Skill 开关：readOnly 必须 disabled（逻辑层，不只靠 CSS pointer-events）', () => {
    const html = render(React.createElement(SkillSection, { ...skillProps, readOnly: true }));
    assertDisabled(html, 'aria-label="停用 skill doc-editing"');
    // 反向：可写时不得禁用（否则只读闸门一旦写成恒 true 也没人发现）
    const writable = render(React.createElement(SkillSection, { ...skillProps, readOnly: false }));
    assertEnabled(writable, 'aria-label="停用 skill doc-editing"');
  });

  it('「＋ 新增 skill」：readOnly 或已达上限都必须 disabled', () => {
    const ro = render(React.createElement(SkillSection, { ...skillProps, readOnly: true }));
    assertDisabled(ro, '＋ 新增 skill');

    const full = render(React.createElement(SkillSection, { ...skillProps, readOnly: false, canAdd: false }));
    assertDisabled(full, '＋ 新增 skill');

    const ok = render(React.createElement(SkillSection, { ...skillProps, readOnly: false }));
    assertEnabled(ok, '＋ 新增 skill');
  });

  it('不传 onAdd 就不渲染新增入口（查找侧 skill 不可自建）', () => {
    const noAdd = { ...skillProps };
    delete noAdd.onAdd;
    const html = render(React.createElement(SkillSection, { ...noAdd, readOnly: false }));
    assert.doesNotMatch(html, /新增 skill/);
    assert.match(html, /doc-editing/, '卡片本身还在');
  });

  it('工具开关：readOnly 必须 disabled', () => {
    const groups = [{ key: 'read', label: '只读', danger: false, rows: [{ name: 'ki_search', on: true }] }];
    const html = render(React.createElement(ToolsSection, {
      groups, hint: 'hint', readOnly: true, onToggle: () => {},
    }));
    assertDisabled(html, 'aria-label="ki_search"');
  });

  it('思考级别：readOnly 下下拉与「恢复默认」都不可点', () => {
    const html = render(React.createElement(EffortSection, {
      ariaLabel: 'AI 沟通思考级别',
      hint: 'hint',
      view: { editable: true, selectValue: 'high', badge: '自定义', warn: null },
      options: [{ value: 'high', label: 'high' }, { value: 'low', label: 'low' }],
      overridden: true,
      readOnly: true,
      supported: true,
      onChange: () => {},
      onReset: () => {},
    }));
    assertDisabled(html, 'aria-label="AI 沟通思考级别"');
    assertDisabled(html, '恢复默认');
    // 反向：可写时两者都要能点
    const writable = render(React.createElement(EffortSection, {
      ariaLabel: 'AI 沟通思考级别',
      hint: 'hint',
      view: { editable: true, selectValue: 'high', badge: '自定义', warn: null },
      options: [{ value: 'high', label: 'high' }],
      overridden: true,
      readOnly: false,
      supported: true,
      onChange: () => {},
      onReset: () => {},
    }));
    assertEnabled(writable, 'aria-label="AI 沟通思考级别"');
    assertEnabled(writable, '恢复默认');
  });
});

describe('③ 工具与权限的呈现', () => {
  const dangerGroup = {
    key: 'kb-write',
    label: '知识库写入',
    danger: true,
    rows: [{ name: 'ki_edit_relation', on: false, desc: '改文档正文' }],
  };
  const readGroup = { key: 'kb-read', label: '知识库只读', danger: false, rows: [{ name: 'ki_search', on: true }] };

  it('危险组：红点类 + 橙色开关类 + 「危险 · 默认关」', () => {
    const html = render(React.createElement(ToolsSection, {
      groups: [readGroup, dangerGroup], hint: 'hint', readOnly: false, onToggle: () => {},
    }));
    assert.match(html, /ki-chat-cfg__group--danger/);
    assert.match(html, /ki-chat-cfg__sw--danger/);
    assert.match(html, /1 个 · 危险 · 默认关/);
    assert.match(html, /1 个 · 默认开/);
  });

  it('工具行：data-tool 定位锚点 + 描述，供 revealTool 滚动高亮', () => {
    const html = render(React.createElement(ToolsSection, {
      groups: [dangerGroup], hint: 'hint', readOnly: false, onToggle: () => {},
    }));
    assert.match(html, /data-tool="ki_edit_relation"/);
    assert.match(html, /改文档正文/);
  });

  it('点开关把 (name, next, group, anchor) 一起传出去 —— 层里靠它决定要不要二次确认', () => {
    // SSR 不派发事件（`renderToStaticMarkup` 没有 hydration 阶段），
    // 所以这里锚**渲染代码里的调用形状**：漏掉第 4 个实参 anchor，确认浮层就无处贴边；
    // 漏掉 g（分组），层里就没法判 danger，危险工具会静默开启。
    // 2026-12-08：开关行抽成 `SwitchRow` 后，四参数在 ToolsSection 里组装；
    // 形状变了但契约不变 —— 仍然必须把 (name, next, group, anchor) 四个都给出去。
    assert.match(
      sectionsSrc,
      /onToggle=\{\(anchor\) => onToggle\(r\.name, !r\.on, g, anchor\)\}/,
      '工具开关必须把 (name, next, group, anchor) 四个都给出去',
    );
    // 当前值必须在 DOM 上（next 由它取反，而不是靠内部 state）
    const html = render(React.createElement(ToolsSection, {
      groups: [dangerGroup], hint: 'hint', readOnly: false, onToggle: () => {},
    }));
    assert.match(html, /aria-checked="false"/, '当前值必须在 DOM 上（next 由它取反）');
    assert.ok(html.includes('ki-chat-cfg__sw--danger'), 'danger 标记必须到得了按钮所在的渲染上下文');
  });

  it('afterGroupHeader 只插在指定分组内部（对话页的源码目录块）', () => {
    const html = render(React.createElement(ToolsSection, {
      groups: [readGroup, dangerGroup], hint: 'hint', readOnly: false, onToggle: () => {},
      afterGroupHeader: (key) => (key === 'kb-read' ? React.createElement('span', null, 'CODE-ROOTS') : null),
    }));
    assert.equal((html.match(/CODE-ROOTS/g) ?? []).length, 1, '只插一次（每个分组都会回调，不能重复渲染）');
    // 必须夹在「只读」组的标题之后、「写入」组标题之前 —— 只判"在 ki_edit_relation 之前"
    // 无法区分"插在只读组里"与"插在整张卡的最前面"。
    const readLabel = html.indexOf('知识库只读');
    const writeLabel = html.indexOf('知识库写入');
    const inserted = html.indexOf('CODE-ROOTS');
    assert.ok(readLabel >= 0 && writeLabel > readLabel, '两个分组标题都要在');
    assert.ok(inserted > readLabel, '必须插在「只读」组标题之后（不能跑到最前面）');
    assert.ok(inserted < writeLabel, '必须插在「写入」组标题之前（不能串到下一个分组）');
  });

  it('原子组：只给一个组开关，组内行不再有开关（事件 #143）', () => {
    const atomicGroup = {
      key: 'code',
      label: '源码只读',
      danger: false,
      atomic: true,
      rows: [
        { name: 'fs_read', on: true },
        { name: 'fs_grep', on: true },
        { name: 'fs_find', on: false },
        { name: 'fs_ls', on: false },
      ],
    };
    const html = render(React.createElement(ToolsSection, {
      groups: [atomicGroup], hint: 'hint', readOnly: false,
      onToggle: () => {}, onToggleGroup: () => {},
    }));
    assert.equal((html.match(/role="switch"/g) ?? []).length, 1, '四个 fs_* 只剩一个组开关');
    assert.match(html, /aria-label="源码只读，已开启 2\/4，点击开启全部"/, '部分开启必须明说 n/total（switch 不支持 mixed）');
    assert.match(html, /data-partial="true"/);
    assert.match(html, /部分开启 2\/4/);
    // 组内行收起为只读说明（可展开查看，但不是开关）
    assert.match(html, /查看具体工具（fs_read \/ fs_grep \/ fs_find \/ fs_ls）/);
    // 组标题带别名锚点：行收起后 skill「去启用」靠它定位（见 revealTool）
    assert.match(html, /data-tool-alias="fs_read fs_grep fs_find fs_ls"/);
    assert.doesNotMatch(html, /aria-label="fs_read"/, '原子组不得再暴露逐行开关');
  });

  it('原子组：调用方没给 onToggleGroup 时按逐行渲染（旧调用方零回归）', () => {
    const atomicGroup = {
      key: 'code', label: '源码只读', danger: false, atomic: true,
      rows: [{ name: 'fs_read', on: true }, { name: 'fs_grep', on: false }],
    };
    const html = render(React.createElement(ToolsSection, {
      groups: [atomicGroup], hint: 'hint', readOnly: false, onToggle: () => {},
    }));
    assert.equal((html.match(/role="switch"/g) ?? []).length, 2, '没有写入通道时必须退回逐行开关');
    assert.match(html, /aria-label="fs_read"/);
    assert.match(html, /data-tool="fs_read"/, '逐行渲染仍带 revealTool 锚点');
    assert.doesNotMatch(html, /部分开启/);
  });

  it('原子组：全开 / 全关是二值，不存在第三态', () => {
    const make = (rows) => render(React.createElement(ToolsSection, {
      groups: [{ key: 'code', label: '源码只读', danger: false, atomic: true, rows }],
      hint: 'hint', readOnly: false, onToggle: () => {}, onToggleGroup: () => {},
    }));
    const allOn = make([{ name: 'a', on: true }, { name: 'b', on: true }]);
    assert.match(allOn, /aria-checked="true"/);
    assert.match(allOn, /2 \/ 2 已开/);
    const allOff = make([{ name: 'a', on: false }, { name: 'b', on: false }]);
    assert.match(allOff, /aria-checked="false"/);
    assert.match(allOff, /已关闭/);
    assert.doesNotMatch(allOff, /部分开启/);
  });

  it('原子组：readOnly 下组开关 disabled', () => {
    const html = render(React.createElement(ToolsSection, {
      groups: [{ key: 'code', label: '源码只读', danger: false, atomic: true, rows: [{ name: 'fs_read', on: true }] }],
      hint: 'hint', readOnly: true, onToggle: () => {}, onToggleGroup: () => {},
    }));
    assertDisabled(html, 'aria-label="源码只读，已开启 1/1"');
  });
});

describe('④ 思考级别的降级 fail-loud', () => {
  const effortProps = {
    ariaLabel: 'AI 查找思考级别',
    hint: 'hint',
    view: { editable: true, selectValue: 'high', badge: '自定义', warn: null },
    options: [{ value: 'high', label: 'high' }],
    overridden: true,
    readOnly: false,
    supported: true,
    onChange: () => {},
    onReset: () => {},
  };

  it('服务端下发了 overridden 字段 ⇒ 不提示重启', () => {
    const html = render(React.createElement(EffortSection, effortProps));
    assert.doesNotMatch(html, /通常是后端尚未重启/);
  });

  it('缺字段（旧版 daemon）⇒ 必须前置告知"保存可能不生效"', () => {
    const html = render(React.createElement(EffortSection, { ...effortProps, supported: false }));
    assert.match(html, /服务端未返回思考级别的配置信息/);
    assert.match(html, /通常是后端尚未重启/);
  });

  it('清单空 / 未配置：下拉锁定，并把 warn 原样透出', () => {
    const html = render(React.createElement(EffortSection, {
      ...effortProps,
      view: { editable: false, selectValue: '__follow_default__', badge: '未配置', warn: '未配置可选档位：请在 config.yaml 的 llm.reasoningEfforts 中列出可选值，本项暂不可调。' },
      options: [{ value: '__follow_default__', label: '跟随默认' }],
      overridden: false,
    }));
    assert.match(html, /未配置可选档位/);
    assertDisabled(html, 'aria-label="AI 查找思考级别"');
    assertDisabled(html, '恢复默认');
  });
});

describe('⑤ resolveToolOn：两套缺键口径不得统一', () => {
  it("'off'（AI 对话）：缺键 = 关", () => {
    assert.equal(resolveToolOn({}, 'ki_search', { danger: false }, 'off'), false);
    assert.equal(resolveToolOn({}, 'ki_search', { danger: true }, 'off'), false);
    assert.equal(resolveToolOn({ ki_search: true }, 'ki_search', { danger: false }, 'off'), true);
  });

  it("'group'（AI 分析）：缺键按组内默认（只读开、危险关）", () => {
    assert.equal(resolveToolOn({}, 'fs_read', { danger: false }, 'group'), true);
    assert.equal(resolveToolOn({}, 'ki_edit_relation', { danger: true }, 'group'), false);
    // 缺 danger 字段（旧版 daemon）按只读组处理
    assert.equal(resolveToolOn({}, 'fs_read', {}, 'group'), true);
  });

  it('显式值永远优先（两种口径一致）', () => {
    assert.equal(resolveToolOn({ x: false }, 'x', { danger: false }, 'group'), false, '缺键默认开 ≠ 显式关');
    assert.equal(resolveToolOn({ x: true }, 'x', { danger: true }, 'group'), true);
    assert.equal(resolveToolOn({ x: true }, 'x', { danger: false }, 'off'), true);
  });
});

describe('⑤b toToolGroupViews：契约形状 → 卡片视图', () => {
  const raw = [
    { key: 'read', label: '知识库只读', names: ['ki_search', 'ki_get_module_info'], descs: { ki_search: '检索片段' } },
    { key: 'write', label: '知识库写入', names: ['ki_edit_relation'], danger: true },
  ];

  it('保留分组顺序与 danger，并把 descs 映射到对应行', () => {
    const views = toToolGroupViews(raw, {}, 'off');
    assert.deepEqual(views.map((g) => g.key), ['read', 'write'], '分组顺序必须与下发顺序一致');
    assert.equal(views[1].danger, true);
    assert.equal(views[0].danger, false, '缺 danger 字段按只读处理');
    assert.equal(views[0].rows[0].desc, '检索片段', '描述要落到同名工具那一行');
    assert.equal(views[0].rows[1].desc, undefined, '没有描述的工具不编造 desc');
  });

  it('缺键口径按 mode 传导（同一份输入，两种结果）', () => {
    const off = toToolGroupViews(raw, {}, 'off');
    assert.deepEqual(off[0].rows.map((r) => r.on), [false, false], "对话口径：缺键全关");
    const byGroup = toToolGroupViews(raw, {}, 'group');
    assert.deepEqual(byGroup[0].rows.map((r) => r.on), [true, true], '分析口径：只读组缺键开');
    assert.deepEqual(byGroup[1].rows.map((r) => r.on), [false], '分析口径：危险组缺键关');
  });

  it('空分组不清空结构（服务端未下发时界面不能崩）', () => {
    assert.deepEqual(toToolGroupViews([], {}, 'group'), []);
  });
});

describe('⑥ PromptSection 外壳', () => {
  it('恒定生效徽标 + 卡片名 + 说明都在', () => {
    const html = render(React.createElement(PromptSection, {
      name: '检索定位提示词',
      content: '找文档',
      isDefault: true,
      stale: false,
      hint: '深度查找时注入。',
      onEdit: () => {},
    }));
    assert.match(html, /基础提示词/);
    assert.match(html, /恒定生效/);
    assert.match(html, /检索定位提示词/);
    assert.match(html, /深度查找时注入。/);
  });

  it('提示词卡没有启用开关（它是恒定规则，不可停用）', () => {
    const html = render(React.createElement(PromptSection, {
      name: '基础提示词', content: 'c', isDefault: true, stale: false, hint: 'h', onEdit: () => {},
    }));
    assert.doesNotMatch(html, /role="switch"/);
  });
});

describe('⑦ LLM 未配置门禁（disabled 按关置灰，不写原值，REQ-20261224-002）', () => {
  const groups = [
    { key: 'fs', label: '源码只读', atomic: true, danger: false, rows: [{ name: 'fs_read', on: true }, { name: 'fs_list', on: true }] },
    { key: 'kb', label: '知识库工具', danger: false, rows: [{ name: 'ki_search', on: true }, { name: 'ki_store', on: false }] },
  ];

  it('ToolsSection：disabled 时原子组 GroupSwitch 与逐行 SwitchRow 全部 aria-checked=false 且 disabled，计数显示关闭', () => {
    const html = render(React.createElement(ToolsSection, {
      groups,
      badge: 'LLM 未配置',
      hint: 'h',
      readOnly: false,
      disabled: true,
      onToggle: () => { throw new Error('禁用态不得触发 onToggle'); },
      onToggleGroup: () => { throw new Error('禁用态不得触发 onToggleGroup'); },
    }));
    const switches = [...html.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((m) => m[0]);
    assert.equal(switches.length, 3, '1 个原子组开关 + 2 个逐行工具开关');
    for (const tag of switches) {
      assert.match(tag, /aria-checked="false"/, '所有开关按关闭态呈现');
      assert.match(tag, /disabled=""/, '所有开关原生 disabled 拦截点击');
      assert.match(tag, /LLM 未配置/, '开关附 LLM 未配置原因');
    }
    assert.match(html, /已关闭（LLM 未配置）/);
  });

  it('ToolsSection：disabled 缺省/false 时恢复原开关状态（磁盘原值未被改写）', () => {
    const html = render(React.createElement(ToolsSection, {
      groups, hint: 'h', readOnly: false,
      onToggle: () => {},
      onToggleGroup: () => {},
    }));
    const switches = [...html.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((m) => m[0]);
    assert.match(switches[0], /aria-checked="true"/, 'fs 组原全开恢复为开');
    assert.match(switches[1], /aria-checked="true"/, 'ki_search 原开恢复为开');
    assert.match(switches[2], /aria-checked="false"/, 'ki_store 原关保持关');
    assert.doesNotMatch(html, /role="switch"[^>]*disabled=""/, '无门禁时开关可正常交互');
  });

  it('SkillSection：disabled 时启停开关按关置灰，但不把卡片标成用户「已停用」（data-disabled 保持 false）', () => {
    const mkSkills = (enabled) => [{
      id: 's1', name: '演示 skill', content: '正文', enabled, isDefault: true, stale: false,
    }];
    const gated = render(React.createElement(SkillSection, {
      skills: mkSkills(true), badge: 'LLM 未配置', hint: 'h', canAdd: true, readOnly: false,
      disabled: true,
      onToggle: () => { throw new Error('不得触发 onToggle'); },
      onEdit: () => {}, onNoteClick: () => {},
    }));
    assert.match(gated, /role="switch"[^>]*aria-checked="false"/, '原启用的 skill 开关按关呈现');
    assert.match(gated, /data-disabled="false"/, 'ItemCard 的 disabled（用户停用）未被门禁污染');
    assert.doesNotMatch(gated, /已停用：AI 的可用清单里没有它/, '门禁态不显示「已停用」误导文案');
    assert.match(gated, /LLM 未配置，AI 功能无法使用/, 'title/aria-label 说明真实原因');

    const normal = render(React.createElement(SkillSection, {
      skills: mkSkills(true), badge: '1 / 20 可调用', hint: 'h', canAdd: true, readOnly: false,
      onToggle: () => {}, onEdit: () => {}, onNoteClick: () => {},
    }));
    assert.match(normal, /role="switch"[^>]*aria-checked="true"/, 'LLM 恢复后 skill 开关回到原开启态');
  });
});
