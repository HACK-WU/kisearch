/**
 * AI 分析 · 写入组危险开关（REQ-20261123-004）。
 *
 * 钉住四件事，防止后续「顺手」改回危险默认：
 *  1. 危险组用独立样式（红点 / 橙色开关）且文案标「危险 · 默认关」；
 *  2. 开启前必须二次确认，文案写明「后台运行 + 全局生效 + 不可回滚」；
 *  3. **缺键按所属组默认**（危险组关、只读组开），不得退回「缺键即开」；
 *  4. 文案不再声称「全部为只读工具且默认全开」。
 *
 * ★ 2026-12-08 起改为**运行时断言**（原为 grep 源码文本）：四类样式卡片抽成共享组件后，
 *   同一段文案只有一个出处，grep 原文会把「改了一句话」误报成回归，而「确认逻辑被删掉」
 *   反而可能因为别处还留着同样的字而漏掉。直接跑函数 / 渲染组件才能锁住行为。
 *
 * 运行：cd web && npm test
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
const { analysisToolOn, dangerToolConfirm, ToolsSection } = await vite.ssrLoadModule('/src/chat/promptConfigSections.tsx');
const { collectGroupDependents } = await vite.ssrLoadModule('/src/chat/toolGroupDeps.ts');
after(async () => { await vite.close(); });

const layer = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf8');

const DANGER_GROUP = {
  key: 'kb-write',
  label: '知识库写入',
  danger: true,
  rows: [{ name: 'ki_edit_relation', on: false }],
};

describe('AI 分析 · 写入组危险开关（REQ-20261123-004）', () => {
  it('危险组有独立样式与「危险 · 默认关」文案', () => {
    // 渲染真实组件：样式类与计数文案必须同时出现在同一张卡片里
    const html = renderToStaticMarkup(React.createElement(ToolsSection, {
      groups: [DANGER_GROUP], hint: 'h', readOnly: false, onToggle: () => {},
    }));
    assert.match(html, /ki-chat-cfg__group--danger/, '危险分组需独立样式类（红点）');
    assert.match(html, /ki-chat-cfg__sw--danger/, '危险开关需独立样式类（橙色）');
    assert.match(html, /1 个 · 危险 · 默认关/, '分组计数后必须标「危险 · 默认关」');
  });

  it('开启危险工具前必须二次确认，文案写明后台运行与全局生效', () => {
    const { title, text } = dangerToolConfirm('ki_edit_relation', 'analysis');
    assert.equal(title, '开启危险工具', '点开危险开关应弹确认');
    assert.match(text, /分析在后台运行/, '必须说明执行时没有逐次确认');
    assert.match(text, /全局生效，对所有库的所有分析/, '必须说明影响范围是全局');
    assert.match(text, /不提供回滚/, '必须说明写入不可回滚');
    // 能力层必须真的用这份文案（抽走了却没人调，等于没提示）
    assert.match(layer, /dangerToolConfirm\(name, 'analysis'\)/, '分析侧开启危险工具必须走共享确认文案');
  });

  it('缺键按所属组默认（危险组关、只读组开），不得退回「缺键即开」', () => {
    const readGroup = { key: 'kb-read', label: '只读', names: ['fs_read'] };
    const writeGroup = { key: 'kb-write', label: '写入', names: ['ki_edit_relation'], danger: true };

    // 空配置（缺键）下：只读组开、危险组关
    assert.equal(analysisToolOn({}, [readGroup, writeGroup], 'fs_read'), true, '缺键的只读工具必须默认开');
    assert.equal(analysisToolOn({}, [readGroup, writeGroup], 'ki_edit_relation'), false, '缺键的危险工具必须默认关');
    // 显式值优先（不得被组默认覆盖）
    assert.equal(analysisToolOn({ ki_edit_relation: true }, [readGroup, writeGroup], 'ki_edit_relation'), true);
    assert.equal(analysisToolOn({ fs_read: false }, [readGroup, writeGroup], 'fs_read'), false);
    // 分组信息缺失（旧版 daemon 不下发 analysisToolGroups）时按只读处理，不误判成关闭
    assert.equal(analysisToolOn({}, [], 'fs_read'), true, '找不到分组时不得一律视作关闭');
    // skill ↔ 工具依赖判断必须复用同一套语义（否则会误报「需先启用 fs_read」）
    assert.match(layer, /analysisToolOnOf\(analysisCfg\.tools, analysisGroups, name\)/, '依赖判断应与渲染共用同一函数');
  });

  it('文案不再声称「全部为只读工具且默认全开」', () => {
    assert.doesNotMatch(layer, /全部为只读工具且默认全开/);
  });
});

describe('组开关 · skill 依赖收集（事件 #143）', () => {
  const REQUIRED = {
    'code-locate': 'fs_read',
    'grep-skill': 'fs_grep',
    'doc-editing': 'ki_edit_relation',
    'disabled-skill': 'fs_read',
  };
  const SKILLS = [
    { id: 'code-locate', enabled: true },
    { id: 'grep-skill', enabled: true },
    { id: 'doc-editing', enabled: true },
    { id: 'disabled-skill', enabled: false },
    { id: 'unknown-skill', enabled: true },
  ];
  const FS_NAMES = ['fs_read', 'fs_grep', 'fs_find', 'fs_ls'];

  it('组关：依赖组内任一工具的 skill 都要收集（不只认第一个名字）', () => {
    const hit = collectGroupDependents(SKILLS, REQUIRED, FS_NAMES);
    assert.deepEqual(hit.map((s) => s.id).sort(), ['code-locate', 'grep-skill']);
    // 关键：`grep-skill` 依赖 fs_grep（组内非首个工具）也必须命中
    assert.ok(hit.some((s) => s.id === 'grep-skill'), '只按单个 name 比较会漏掉依赖 fs_grep 的 skill');
  });

  it('组外依赖不收集，已停用的 skill 也不收集', () => {
    const hit = collectGroupDependents(SKILLS, REQUIRED, FS_NAMES);
    assert.ok(!hit.some((s) => s.id === 'doc-editing'), 'doc-editing 依赖 ki_edit_relation（组外）');
    assert.ok(!hit.some((s) => s.id === 'disabled-skill'), '已停用的 skill 不需要再停用');
  });

  it('无映射的 skill 不被误收（requiredTools 缺该 id）', () => {
    const hit = collectGroupDependents([{ id: 'unknown-skill', enabled: true }], REQUIRED, FS_NAMES);
    assert.equal(hit.length, 0);
  });

  it('层里用同一个收集函数与组标题回退选择器（不再内联第二份判据）', () => {
    assert.match(layer, /collectGroupDependents\(analysisCfg\.skills/, '组关必须走共享收集函数');
    // 组内行收起后 revealTool 靠组标题别名锚点定位（否则「去启用」静默无反应）
    assert.match(layer, /\[data-tool-alias~="\$\{name\}"\]/, 'revealTool 必须有组标题回退选择器');
  });
});
