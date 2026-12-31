/**
 * 对话页头部与路由顺序守卫（REQ-20261116-003；2026-12-30 布局改版同步）
 *
 * 这两处都是"改回去也照样能编译、单测也不红"的地方，只能靠源码守卫：
 * 1. 独立对话页导航条（.ki-chatpage__nav）的元素顺序：
 *    展开按钮（折叠/窄屏才渲染）→ 会话标题 → 状态 → 模型 → 宽度切换 → 配置；
 *    折叠入口在左栏顶部「新建会话」右侧（ConversationList inline 变体）。
 *    （旧版「切换会话列表按钮夹在 居中/铺满 与 配置 之间」已随 2026-12-30 布局改版作废）
 * 2. `/chat/ask/:askId` 必须排在 `/chat/:convId` **之前**，否则 `ask` 会被当成 convId 吞掉。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const read = (rel) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');

describe('对话页导航条元素顺序（2026-12-30 布局）', () => {
  it('导航条：标题 → 状态 → 模型 → 宽度切换 → 配置', () => {
    const src = read('../src/chat/ChatPanel.tsx');
    const start = src.indexOf('<div className="ki-chatpage__nav">');
    assert.ok(start > 0, '找不到页面导航条 .ki-chatpage__nav');
    const nav = src.slice(start, start + 1200);

    const iHead = nav.indexOf('ki-chatpage__heading');
    const iStatus = nav.indexOf('{statusNode}');
    const iModel = nav.indexOf('{modelNode}');
    const iSeg = nav.indexOf('{widthSegNode}');
    const iCfg = nav.indexOf('{cfgEntryNode}');

    assert.ok(iHead >= 0 && iStatus >= 0 && iModel >= 0 && iSeg >= 0 && iCfg >= 0, '导航条里缺少某个元素');
    assert.ok(iHead < iStatus, '会话标题应在状态之前');
    assert.ok(iStatus < iModel, '状态应在模型之前（demo：工具检索就绪 → 模型）');
    assert.ok(iModel < iSeg, '模型名应在宽度切换之前');
    assert.ok(iSeg < iCfg, '宽度切换应在配置之前');
  });

  it('展开会话按钮在导航条最左（折叠/窄屏才渲染），不再夹在宽度与配置之间', () => {
    const src = read('../src/chat/ChatPanel.tsx');
    const start = src.indexOf('<div className="ki-chatpage__nav">');
    const nav = src.slice(start, start + 800);
    const iHead = nav.indexOf('ki-chatpage__heading');
    const iBtn = nav.indexOf('{(!isWideSide || sideCollapsed) ? convBtnNode : null}');
    assert.ok(iBtn > 0, '导航条应有条件渲染的展开按钮（折叠态 / 窄屏）');
    assert.ok(iBtn < iHead, '展开按钮必须在标题左侧');
    // dock 的上下文条（.ki-chat-ctx）不再出现 convbtn
    const ctxStart = src.indexOf('<div className="ki-chat-ctx">');
    assert.ok(ctxStart > 0, 'dock 上下文条仍存在');
    const ctx = src.slice(ctxStart, ctxStart + 3000);
    assert.doesNotMatch(ctx, /convBtnNode/, '上下文条不再渲染切换会话按钮（已移到左栏顶部 / 导航条最左）');
  });

  it('左栏顶部提供折叠按钮（新建会话右侧）', () => {
    const list = read('../src/chat/ConversationList.tsx');
    assert.ok(list.includes('ki-chat-convpop__top'), '左栏顶部操作行缺失');
    assert.ok(list.includes('ki-chat-convpop__collapse'), '左栏折叠按钮缺失');
    const panel = read('../src/chat/ChatPanel.tsx');
    assert.ok(panel.includes('onCollapse={() => {'), 'ChatPanel 应把折叠回调传给左栏');
  });
});

describe('agent 问答详情路由顺序', () => {
  it('/chat/ask/:askId 必须排在 /chat/:convId 之前', () => {
    const src = read('../src/router/routes.tsx');
    const iAsk = src.indexOf('path="chat/ask/:askId"');
    const iConv = src.indexOf('path="chat/:convId"');
    assert.ok(iAsk > 0, '缺少 agent 详情路由');
    assert.ok(iConv > 0, '缺少会话深链路由');
    assert.ok(iAsk < iConv, '顺序错会让 chat/ask/xxx 被 :convId 段匹配');
  });
});
