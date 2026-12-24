/**
 * sink-config-panel.test.mjs —— 「AI 沉淀」设置卡 · 渲染断言（B8 · S-05）
 *
 * 2026-12-08 返工后锁的口径：**与同页其它能力共用同一套卡片**，不再手写裸控件。
 *  ① 旧 daemon 无 sink 域 → 只给说明，不渲染可写控件；
 *  ② 提示词是 `PromptSection` 卡片（点卡片编辑），**页面里没有 textarea**；
 *  ③ 五组工具是 `ToolsSection` 的开关行（role=switch），不再是裸 checkbox；
 *  ④ 两个行为开关同款 `SwitchRow`；
 *  ⑤ 只读账号：全部开关 disabled（不是只靠 CSS）。
 *
 * 运行：cd web && node --test test/sink-config-panel.test.mjs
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
const { SinkConfigPanel } = await vite.ssrLoadModule('/src/components/governance/SinkConfigPanel.tsx');

after(async () => { await vite.close(); });

const DEFAULT_PROMPT = '内置沉淀提示词正文';
const TOOLS = {
  fs_read: true, fs_grep: true, fs_find: true, fs_ls: true,
  ki_search: true, ki_get_module_info: true, ki_group_list: true, ki_tag_list: true, ki_get_image: true,
  ki_sync_relation: true, ki_group_create: true,
  ki_event_edit: true,
  ki_sink_delete: false,
};
const CONFIG = {
  prompt: { content: DEFAULT_PROMPT, at: 't' },
  tools: TOOLS,
  autoRun: true,
  confirmDelete: false,
};

function render(props) {
  return renderToStaticMarkup(React.createElement(SinkConfigPanel, {
    readOnly: false,
    defaultPromptContent: DEFAULT_PROMPT,
    onPatch: () => {},
    onEditPrompt: () => {},
    ...props,
  }));
}

describe('SinkConfigPanel · 复用共享卡片', () => {
  it('旧 daemon 无 sink 域 → 只给说明，不渲染控件', () => {
    const html = render({ config: undefined });
    assert.match(html, /未下发「AI 沉淀」配置/);
    assert.doesNotMatch(html, /role="switch"/);
  });

  it('提示词走 PromptSection：无 textarea，内容与「默认」元信息可见', () => {
    const html = render({ config: CONFIG });
    assert.doesNotMatch(html, /<textarea/, '不应再手写 textarea');
    assert.match(html, /沉淀提示词/);
    assert.match(html, new RegExp(DEFAULT_PROMPT));
    assert.match(html, /默认/, '内容等于内置正文时应标「默认」');
  });

  it('工具行是**具体工具名**；「源码只读」收成一个组开关（事件 #143）', () => {
    const html = render({ config: CONFIG });
    // 其它组 9 个逐行 + 源码只读 1 个组开关 + 2 个行为开关 = 12
    assert.equal((html.match(/role="switch"/g) ?? []).length, 12);
    for (const name of ['ki_search', 'ki_sync_relation', 'ki_event_edit', 'ki_sink_delete']) {
      assert.match(html, new RegExp(`aria-label="${name}"`), `缺少工具行：${name}`);
    }
    // 源码只读：行收起，只剩组开关；不得再暴露逐行 fs_* 开关
    assert.match(html, /aria-label="源码只读，已开启 4\/4"/);
    assert.doesNotMatch(html, /aria-label="fs_read"/, '原子组不得再暴露逐行开关');
    assert.match(html, /查看具体工具（fs_read \/ fs_grep \/ fs_find \/ fs_ls）/);
    // 分组标题仍作为组头出现（不是开关）
    for (const group of ['源码只读', '知识库检索', '写入沉淀 wiki', '事件绑定编辑', '提出删除']) {
      assert.match(html, new RegExp(group));
    }
    // 工具说明来自 SINK_TOOL_DESCRIPTIONS
    assert.match(html, /读取目标目录下代码片段/);
    // 角标：12 开 / 13
    assert.match(html, /12 \/ 13 已开/);
    assert.match(html, /事件关闭后自动沉淀/);
    assert.match(html, /删除需人工确认/);
  });

  it('只读：12 个开关全部 disabled', () => {
    const html = render({ config: CONFIG, readOnly: true });
    assert.equal((html.match(/role="switch"/g) ?? []).length, 12);
    assert.equal((html.match(/disabled=""/g) ?? []).length, 12);
  });
});

describe('SinkConfigPanel · LLM 未配置门禁（REQ-20261224-002 F-03）', () => {
  it('llmReady=false：autoRun 与工具开关按关置灰，但 confirmDelete（删除需人工确认）保持原值且可交互', () => {
    const html = render({ config: { ...CONFIG, autoRun: true, confirmDelete: true }, llmReady: false });
    const buttonTag = (label) => {
      const m = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`));
      assert.ok(m, `找到开关 ${label}`);
      return m[0];
    };
    assert.match(buttonTag('事件关闭后自动沉淀'), /aria-checked="false"/);
    assert.match(buttonTag('事件关闭后自动沉淀'), /disabled=""/);
    assert.match(buttonTag('删除需人工确认'), /aria-checked="true"/, 'confirmDelete 原值为 true 不被门禁改成关');
    assert.doesNotMatch(buttonTag('删除需人工确认'), /disabled=""/, 'confirmDelete 不被 LLM 门禁置灰');

    const toolSwitches = html.match(/<button[^>]*role="switch"[^>]*>/g) ?? [];
    // 10 个工具/组开关（9 行 + 1 组）+ 2 个行为开关 = 12；其中 10 工具 + 1 autoRun = 11 个按关置灰
    const offDisabled = toolSwitches.filter((t) => /disabled=""/.test(t) && /aria-checked="false"/.test(t));
    assert.equal(toolSwitches.length, 12, '10 个工具类开关 + 2 个运行行为开关');
    assert.equal(offDisabled.length, 11, '除 confirmDelete 外其余 11 个开关全部按关置灰');
    assert.match(html, /LLM 未配置，AI 功能无法使用/);
  });
});
