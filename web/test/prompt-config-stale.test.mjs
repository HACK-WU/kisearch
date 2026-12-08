/**
 * 内置提示词 / skill「内置已更新」提示（2026-11-19）。
 *
 * 结论：
 *  1. 后端读取时会把手动改过的（`edited === true`）原样保留，未改过的（`edited === false`）刷成代码最新版；
 *     能走到界面的只剩「历史配置（没有 edited 字段）」+ 内容与默认不一致 —— 这一种必须提示，否则用户
 *     永远不知道自己看的还是旧版正文（真机症状：设置页 skill 1121 字，代码里已经 1716 字）。
 *  2. 提示不能复用「已修改」：一个是"该点恢复默认"，一个是"你自己改的、不用管"，语义相反。
 *  3. **六个入口**（对话/分析/查找 × 提示词 + skill）都要传 `stale`，漏一个就等于那条路径静默。
 *
 * ★ 2026-12-08 起三态文案改为**渲染断言**（原为 grep 源码字符串）：
 *   三态只在 `promptConfigSections.tsx::ItemCard` 一处实现，再 grep 文案只能验证"那句话还在文件里"，
 *   验证不了"渲染出来是不是这三态"。入口数量则改为**锚 `isStaleBuiltin(` 调用次数**——
 *   原来只认 JSX 属性形状 `stale={isStaleBuiltin(`，skill 侧改成 memo 字段 `stale: isStaleBuiltin(`
 *   就统计不到（会误报 3 处）。锚调用次数才与"有没有漏传"真正对应。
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
const { ItemCard } = await vite.ssrLoadModule('/src/chat/promptConfigSections.tsx');
after(async () => { await vite.close(); });

const layer = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf8');
const css = fs.readFileSync(path.join(webRoot, 'src/styles/ki.css'), 'utf8');
const sections = fs.readFileSync(path.join(webRoot, 'src/chat/promptConfigSections.tsx'), 'utf8');
const contract = fs.readFileSync(path.join(webRoot, 'src/api/chatContract.ts'), 'utf8');

const card = (over) => renderToStaticMarkup(React.createElement(ItemCard, {
  group: 'prompt', name: 'x', content: 'abc', isDefault: true, stale: false, ...over,
}));

describe('内置条目「内置已更新」提示', () => {
  it('判定口径：edited !== true 且内容与代码默认不同', () => {
    const start = layer.indexOf('const isStaleBuiltin');
    assert.ok(start > 0, '未找到 isStaleBuiltin 判定');
    const body = layer.slice(start, start + 400);
    assert.ok(body.includes('defContent !== undefined'), '没有默认内容可比时不得提示（用户自建 skill）');
    assert.ok(body.includes('item.edited !== true'), '用户改过的（edited === true）不算"内置已更新"');
    assert.ok(body.includes('item.content !== defContent'), '内容已等于默认就不该再提示');
  });

  it('三态文案：默认 / 已修改 / 内置已更新 互斥', () => {
    // 渲染三态，验证"互斥"而不是"三个字符串都出现在文件里"
    const def = card({});

    const modified = card({ isDefault: false, stale: false });

    const staleHtml = card({ isDefault: false, stale: true });

    assert.match(def, /3 字 · 默认/);
    assert.doesNotMatch(def, /已修改|内置已更新/);

    assert.match(modified, /已修改/);
    assert.doesNotMatch(modified, /内置已更新/);

    assert.match(staleHtml, /内置已更新/);
    // 「内置已更新」是"点开恢复默认"，语义与"你自己改的"相反，不能同时出现
    assert.doesNotMatch(staleHtml, /已修改/);
  });

  it('stale 有独立样式类与配色（不能复用「已修改」的颜色）', () => {
    const html = card({ isDefault: false, stale: true });
    assert.match(html, /ki-chat-cfg__item-meta--stale/, '渲染时必须带上 stale 专属类');
    assert.match(css, /\.ki-chat-cfg__item-meta--stale/, 'CSS 未定义 stale 配色');
    assert.match(sections, /item-meta--stale/, '类名来源应在共享卡片组件里（三处入口共用同一实现）');
  });

  it('六个入口都传了 stale（漏一个那条路径就静默）', () => {
    // 锚 isStaleBuiltin 的**调用次数**（而不是 JSX 属性形状）：
    // 3 个能力 × （提示词 1 + skill 1）= 6
    // ★ 定义处写的是 `const isStaleBuiltin = (`（等号隔开），不含 `isStaleBuiltin(`，
    //   所以匹配数就是调用点数，不需要减一。
    const callSites = (layer.match(/isStaleBuiltin\(/g) ?? []).length;
    assert.equal(callSites, 6, `应为 6 处调用（对话/分析/查找 × 提示词 + skill），实际 ${callSites} 处`);

    // 分能力核对：每个能力的 skill 视图 memo 必须自己算 stale（不能三处共用一份）
    assert.match(layer, /const chatSkillViews[\s\S]{0,600}stale: isStaleBuiltin\(/, '对话 skill 必须传 stale');
    assert.match(layer, /const analysisSkillViews[\s\S]{0,600}stale: isStaleBuiltin\(/, '分析 skill 必须传 stale');
    assert.match(layer, /const findSkillViews[\s\S]{0,600}stale: isStaleBuiltin\(/, '查找 skill 必须传 stale');
    // 三个 PromptSection 的 stale prop（提示词侧）
    const promptStale = (layer.match(/stale=\{isStaleBuiltin\(/g) ?? []).length;
    assert.equal(promptStale, 3, `三个能力的提示词卡都要传 stale，实际 ${promptStale} 处`);
  });

  it('ItemCard 的 stale 是必填（不给默认值，漏传就编译报错）', () => {
    // 曾经的实现是 `stale?: boolean`，漏传即静默退化成「已修改」；现在必须显式给
    const itemCardSig = sections.slice(sections.indexOf('export function ItemCard'));
    const sigEnd = itemCardSig.indexOf('}) {');
    const sig = itemCardSig.slice(0, sigEnd > 0 ? sigEnd : 2000);
    assert.match(sig, /stale: boolean;/, 'stale 必须是必填属性（不能写成 stale?: boolean）');
    assert.doesNotMatch(sig, /stale\?: boolean/, 'stale 不得可选 —— 漏传一个入口就等于那条路径静默');
  });

  it('契约里能读到 edited（否则前端无从判断）', () => {
    assert.ok(contract.includes('edited?: boolean'), 'CapabilityPrompt / PromptSkill 必须暴露 edited');
  });
});
