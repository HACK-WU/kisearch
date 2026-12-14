/**
 * web/test/code-roots-ui.test.mjs —— S-03 界面与可观测（REQ-20261127-001）
 *
 * 静态源码断言（与 event-source-analysis.test.mjs 同风格）：只锁「文案口径 / 组件落点 /
 * 动作标签 / 契约字段」，不验证真实渲染（渲染走真机走查）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const layer = read('src/chat/PromptConfigLayer.tsx');
/** 2026-12-14：目录 / 资源 / 描述 UI 抽到面板组件（视觉真源 demo/ai-resources） */
const panel = read('src/chat/AiResourcesPanel.tsx');
const chat = read('src/chat/ChatPanel.tsx');
const api = read('src/api/chatApi.ts');
const contract = read('src/api/chatContract.ts');

describe('S-03 · 文案口径', () => {
  it('对话面板声明 fs_* 整组一个开关（与 AI 分析各自独立）', () => {
    assert.match(layer, /源码只读（fs_\*）整组一个开关/);
    assert.match(layer, /两组各自独立/);
    // 逐行口径的旧文案必须彻底消失（不是只换掉某一处）
    assert.doesNotMatch(layer, /各自独立开关/);
  });

  it('分析 / 查找面板不再声称 fs_* 仅限 AI 分析', () => {
    assert.doesNotMatch(layer, /仅限事件「AI 分析」使用/);
    assert.doesNotMatch(layer, /属「AI 分析」专属，不在此提供/);
  });

  it('目录卡片在「AI 资源」分组，文案声明对所有 AI 能力生效', () => {
    // 2026-12-14：目录与关联库从「AI 分析」迁出，独立成「AI 资源」分组；
    // 卡片文案不再按能力逐个列举（那样每加一条能力就要改一次）。
    // 同日起目录 / 资源 / 描述 UI 抽到 AiResourcesPanel（视觉真源 demo/ai-resources）。
    assert.match(panel, /代码目录（按 scope 映射）/);
    // 默认目录兜底已删除，文案必须说清"未映射 = 没有可读目录"
    assert.match(panel, /只按 scope 映射生效/);
    assert.match(panel, /未映射的库不会兜底读取/);
    // 归属判定：面板只在共用分组渲染，AI 分析页不再出现
    const sharedGate = layer.indexOf("capability === 'shared' && (");
    const panelMount = layer.indexOf('<AiResourcesPanel');
    const analysisOnly = layer.indexOf('以下为「AI 分析」专属');
    const linksCard = layer.indexOf('关联知识库（跨库提示）');
    assert.ok(sharedGate > 0, '缺少 shared 分组的渲染入口');
    assert.ok(panelMount > sharedGate, '目录/资源面板必须挂在 shared 分组内');
    assert.ok(analysisOnly > panelMount, '目录面板必须在「AI 分析」专属区之前结束');
    assert.ok(linksCard > panelMount && linksCard < analysisOnly, '关联知识库卡片也必须落在 shared 分组内');
  });
});

describe('S-03 · 视图清单', () => {
  it('渲染 CodeRootsBlock，且只在视图会话展示清单', () => {
    assert.match(layer, /function CodeRootsBlock/);
    assert.match(layer, /codeRoots\.isView/);
    assert.match(layer, /要修改请切到具体知识库/);
  });

  it('reason 码有前端文案映射', () => {
    for (const code of ['unmapped', 'unreadable', 'strict-skipped', 'view-empty', 'view-error', 'forbidden']) {
      assert.ok(layer.includes(`${code}:`) || layer.includes(`'${code}':`), `缺少 ${code} 的文案映射`);
    }
  });

  it('整视图级原因不混入成员列表（view-empty / view-error / forbidden）', () => {
    // 成员跳过（unmapped / unreadable / strict-skipped）单独收集；
    // 2026-12-02 起还多出「关联库跳过」一组，所以成员名单只取 memberSkips
    assert.match(layer, /const memberSkips = codeRoots\.skipped\.filter/);
    assert.match(layer, /const scopeIssues = codeRoots\.skipped\.filter/);
    const start = layer.indexOf('const memberNames = [');
    const membersBlock = layer.slice(start, layer.indexOf('return (', start));
    assert.match(membersBlock, /memberSkips/, '成员列表只取 memberSkips');
    assert.doesNotMatch(membersBlock, /codeRoots\.skipped/, '成员列表不得直接用全部 skipped');
  });

  it('无权限时 banner 显示「成员不可见」而不是「无成员」', () => {
    assert.match(layer, /成员不可见/);
  });

  it('视图清单不可编辑：块内没有输入框 / 开关', () => {
    const block = layer.slice(layer.indexOf('function CodeRootsBlock'), layer.indexOf('export function PromptConfigLayer'));
    assert.doesNotMatch(block, /<input|role="switch"/);
  });
});

describe('S-03 · 动作标签与接口', () => {
  it('时间线为 4 个 fs_* 提供动作名', () => {
    for (const [name, label] of [
      ['fs_read', '读取文件'],
      ['fs_grep', '检索源码'],
      ['fs_find', '查找文件'],
      ['fs_ls', '浏览目录'],
    ]) {
      assert.match(chat, new RegExp(`${name}: '${label}'`), `${name} 缺少动作名 ${label}`);
    }
  });

  it('设置接口按当前 scope 拉取 codeRoots', () => {
    assert.match(api, /scope=\$\{encodeURIComponent\(scope\)\}/);
    assert.match(contract, /codeRoots\?: CodeRootsDto/);
    assert.match(contract, /'unmapped'[\s\S]{0,200}'forbidden'/);
  });
});
