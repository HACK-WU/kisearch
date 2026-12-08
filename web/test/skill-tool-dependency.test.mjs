/**
 * skill ↔ MCP 工具的前置依赖（2026-11-11）。
 *
 * 产品口径（用户拍板）：`doc-editing` 通过 `ki_edit_relation` 改文档，**默认停用**；
 * 要启用它，必须**手动**先把 `ki_edit_relation` 工具打开。三层落实，缺一层都能被绕过：
 *
 *   1. 后端保存：skill 开 + 工具关 ⇒ 400（防 API 直连绕过前端）
 *   2. 读取路径：不一致时**就地停用该 skill**并透出原因（绝不整份回退默认）
 *   3. 前端交互：点开关只给「去启用」指路（不代开工具）；关工具时拦一次并联动停用 skill
 *
 * ★ 2026-12-08 起**前端结构断言改为渲染断言**：卡片 DOM 已迁到
 *   `promptConfigSections.tsx`，再 grep `PromptConfigLayer.tsx` 会把"结构搬家"误报成缺陷。
 *   后端侧（server / docSkill）仍是源码断言 —— 那里没有可渲染的组件，读源码就是最短路径。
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
const repoRoot = path.join(webRoot, '..');

const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const {
  ItemCard, ToolsSection, SkillSection, disableToolConfirm,
} = await vite.ssrLoadModule('/src/chat/promptConfigSections.tsx');
after(async () => { await vite.close(); });

const server = fs.readFileSync(path.join(repoRoot, 'src/lib/chat/prompt-config.ts'), 'utf8');
const docSkill = fs.readFileSync(path.join(repoRoot, 'src/lib/chat/retrieval/doc-editing-skill.ts'), 'utf8');
const layer = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf8');
const sections = fs.readFileSync(path.join(webRoot, 'src/chat/promptConfigSections.tsx'), 'utf8');
const css = fs.readFileSync(path.join(webRoot, 'src/styles/ki.css'), 'utf8');

/** 取某段源码（from 到 to 之间） */
function slice(text, from, to) {
  assert.ok(text.includes(from), `未找到源码片段：${from}`);
  return text.slice(text.indexOf(from), to ? text.indexOf(to) : undefined);
}

describe('skill ↔ 工具前置依赖（doc-editing 必须手动先开 ki_edit_relation）', () => {
  it('后端声明了依赖，前后端映射同源（同一条 skill id + 同一个工具名）', () => {
    const serverDeps = slice(server, 'export const SKILL_REQUIRED_TOOLS', 'BUILTIN_SKILL_CONTENT');
    assert.match(serverDeps, /\[DOC_EDITING_SKILL_ID\]:\s*DOC_EDITING_REQUIRED_TOOL/, '后端应引用 skill 常量文件里的 id / 工具名，而不是各自写死');
    const layerDeps = slice(layer, 'const SKILL_REQUIRED_TOOLS', '/** 新增 skill 的 id');
    assert.match(layerDeps, /'builtin-doc-editing':\s*'ki_edit_relation'/, '前端依赖表必须与后端一致（手工同源，这里就是那道闸）');
    assert.ok(docSkill.includes("export const DOC_EDITING_SKILL_ID = 'builtin-doc-editing'"), 'skill id 的 SSOT 应在 skill 常量文件里');
    assert.ok(docSkill.includes("export const DOC_EDITING_REQUIRED_TOOL = 'ki_edit_relation'"), '工具名的 SSOT 应在 skill 常量文件里');
  });

  it('doc-editing 默认停用（会写知识库的能力不能默认开）', () => {
    assert.match(server, /BUILTIN_SKILL_ENABLED[\s\S]{0,200}\[DOC_EDITING_SKILL_ID\]:\s*false/, '默认值必须是停用');
    assert.match(server, /'builtin-retrieval':\s*true/, '检索 skill 仍默认启用');
  });

  it('后端：保存严格（400）/ 读取宽松（就地停用 + 说明）', () => {
    assert.match(server, /skillDependencySoft/, '读取路径需要软处理开关');
    assert.ok(server.includes('skillDependencySoft: true'), 'readPromptConfig 必须传它，否则不一致配置会触发整份回退默认');
    assert.match(server, /s\.enabled = false/, '读取路径应就地停用该 skill');
    assert.match(server, /issues\.push\(\{\s*\n?\s*path: 'skills',\s*\n?\s*message: `skill「\$\{s\.name\}」需要先启用工具/, '保存路径应给出指明工具名的 400 文案');
  });

  it('前端：「去启用」只指路，不代开工具', () => {
    const reveal = layer.slice(layer.indexOf('const revealTool'), layer.indexOf('const toggleSkill'));
    assert.match(reveal, /scrollIntoView/, '应滚动到目标工具行');
    assert.doesNotMatch(reveal, /commit\(/, '★ 不得顺手改状态 —— 用户要求"必须手动先启用"');
    assert.match(layer, /yesLabel: '去启用'/, '浮层主按钮应是指路动词');
    assert.match(layer, /yesDanger: false/, '指路动作不是破坏性操作，不该用危险色');
  });

  it('前端：依赖未满足时卡片写明原因，且提示**可点击指路**', () => {
    // 层里必须为未满足依赖算出「文案 + 指路目标」——两者绑在同一个字段里，不可能只给半套
    assert.match(
      layer,
      /note: \{ text: `需先启用 \$\{need\} 工具`, tool: need \}/,
      '依赖未满足时要一并给出原因与目标工具（note 是判别联合，拆成两个可选字段就会漏）',
    );
    // 三条能力都要把 revealTool 接到提示行上
    const wired = (layer.match(/onNoteClick=\{revealTool\}/g) ?? []).length;
    assert.equal(wired, 3, `对话/分析/查找三处都要接 onNoteClick，实际 ${wired} 处`);

    // 渲染出来：提示行是可点的 span[role=button]，带完整路径 title
    const html = renderToStaticMarkup(React.createElement(ItemCard, {
      group: 'skill',
      name: 'doc-editing',
      description: '改文档',
      content: 'body',
      isDefault: true,
      stale: false,
      note: '需先启用 ki_edit_relation 工具',
      onNoteClick: () => {},
    }));
    assert.match(html, /<span class="ki-chat-cfg__item-note" role="button"/, '提示应是 span[role=button]，不是嵌套 button');
    assert.match(html, /工具与权限 → 写入），点击前往/, '完整路径应在 title 里（hover 可见）');
    assert.match(html, /ki-chat-cfg__item-note-txt/, '文案与箭头分开，长文案省略号截断时不吞掉箭头');

    // ★ 中间那跳：SkillSection 必须把 s.note.tool 交给 onNoteClick ——
    //   SSR 派发不了 click，只能锚源码；漏了它就成了"提示能点、但跳不到工具行"。
    assert.match(
      sections,
      /onNoteClick: \(\) => onNoteClick\(s\.note!\.tool\)/,
      'SkillSection 必须把条目 note 里的 tool 交给调用方的 revealTool',
    );

    // ★ 反向锁：note.text 必须真的传到卡片上（透传断了 = 提示不显示，用户看不到为什么灰）
    const rendered = renderToStaticMarkup(React.createElement(SkillSection, {
      skills: [{
        id: 'builtin-doc-editing', name: 'doc-editing', description: 'd', content: 'c',
        enabled: false, isDefault: true, stale: false,
        note: { text: '需先启用 ki_edit_relation 工具', tool: 'ki_edit_relation' },
      }],
      badge: '0 / 20 可调用',
      hint: 'h',
      canAdd: true,
      readOnly: false,
      onToggle: () => {},
      onEdit: () => {},
      onNoteClick: () => {},
      onAdd: () => {},
    }));
    assert.match(rendered, /需先启用 ki_edit_relation 工具/, '未满足依赖的提示必须渲染出来');
  });

  it('工具行可定位：data-tool 锚点 + 短暂高亮样式', () => {
    const html = renderToStaticMarkup(React.createElement(ToolsSection, {
      groups: [{ key: 'write', label: '写入', danger: true, rows: [{ name: 'ki_edit_relation', on: false }] }],
      hint: 'h',
      readOnly: false,
      onToggle: () => {},
    }));
    assert.match(html, /data-tool="ki_edit_relation"/, '工具行要有定位锚点（revealTool 靠它）');
    assert.match(layer, /ki-chat-cfg__tool--hint/, '层里应在定位后加高亮类');
    assert.match(css, /\.ki-chat-cfg__tool--hint\s*\{/, '高亮样式必须真实存在');
    assert.match(css, /\.ki-chat-cfg__item-note\s*\{[^}]*cursor: pointer/, '提示行要有可点的视觉暗示');
  });

  it('★ 提示行不得依赖新布局类（真机事故：旧样式表下中文逐字竖排）', () => {
    const html = renderToStaticMarkup(React.createElement(ItemCard, {
      group: 'skill', name: 'x', description: 'd', content: 'c',
      isDefault: true, stale: false, note: '需先启用 ki_edit_relation 工具', onNoteClick: () => {},
    }));
    // 1) 提示必须落在 __item-main 内（不能拆成卡片第二行）
    const mainStart = html.indexOf('ki-chat-cfg__item-main');
    const mainEnd = html.indexOf('ki-chat-cfg__item-meta');
    assert.ok(mainStart > 0 && mainEnd > mainStart, '未找到 __item-main / __item-meta 的分界');
    assert.match(html.slice(mainStart, mainEnd), /ki-chat-cfg__item-note/, '提示必须留在 __item-main 里，不能拆成卡片第二行');
    assert.doesNotMatch(html, /className="ki-chat-cfg__item-row"/, '不得再引入 item-row 这类新结构包裹（旧样式表下会被压成 1 字宽）');
    assert.doesNotMatch(css, /\.ki-chat-cfg__item-row\s*\{/, '样式表里也不该留 item-row 规则（结构已回退）');
    // 2) CSS 硬兜底：容器再窄也只出省略号，绝不逐字竖排
    const rule = css.slice(css.indexOf('.ki-chat-cfg__item-note {'));
    assert.match(rule.slice(0, rule.indexOf('}')), /white-space: nowrap/, '★ 必须 nowrap —— 否则窄容器下中文会逐字竖排');
    assert.match(css, /\.ki-chat-cfg__item-note-txt \{[^}]*text-overflow: ellipsis/, '被压缩时用省略号收尾');
  });

  it('交互语义（源码层）：点提示停止冒泡 + 键盘可用', () => {
    assert.match(sections, /e\.stopPropagation\(\)/, '点提示不得冒泡进卡片点击区（否则会顺带打开编辑模态）');
    assert.match(sections, /e\.key !== 'Enter' && e\.key !== ' '/, '键盘触发要支持 Enter / 空格');
  });

  it('前端：关闭被依赖的工具时，一并停用该 skill（否则留下调不到工具的 skill）', () => {
    assert.match(layer, /const dependents = draft\?\.skills\.filter/, '关闭工具前要先找出依赖它的 skill');
    // 拦截文案走共享函数（两个能力同一句，不再各写一份漂移）
    assert.match(layer, /disableToolConfirm\(name, dependents\)/, '两条能力都应走共享拦截文案');
    const confirm = disableToolConfirm('ki_edit_relation', [{ name: 'doc-editing' }]);
    assert.match(confirm.title, /将同时停用 skill/, '拦一次并说清后果');
    assert.match(confirm.text, /doc-editing/, '要点名会被牵连的 skill');
    // 确认后两个开关一起关
    assert.match(layer, /SKILL_REQUIRED_TOOLS\[s\.id\] === name \? \{ \.\.\.s, enabled: false \}/, '确认后工具与 skill 一起关');
    assert.match(layer, /ANALYSIS_SKILL_REQUIRED_TOOLS\[s\.id\] === name \? \{ \.\.\.s, enabled: false \}/, '分析侧同样联动');
  });
});
