/**
 * 独立对话页新布局守卫（2026-12-30 · demo/ai-chat-layout，事件 #31）
 *
 * 锁住「保留工作台侧栏 + 全局栏 + 268 会话栏 + 57 卡片标题栏 + 空态 hero/快捷问题 + 输入区工具行」这组
 * 结构最容易在后续改动里被悄悄改回去的部件（无组件测试环境，沿用源码契约断言）。
 *
 * 运行：cd web && npm test
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const shell = read('src/layouts/AppShell.tsx');
const panel = read('src/chat/ChatPanel.tsx');
const list = read('src/chat/ConversationList.tsx');
const css = read('src/styles/ki.css');

describe('对话页壳（保留工作台侧栏） + 全局栏（AppShell）', () => {
  it('/chat 路由给 .ki-shell 挂 ki-shell--chatpage，但**保留**工作台左侧功能栏（不隐藏 .ki-sidebar）', () => {
    assert.match(shell, /ki-shell\$\{isChatRoute \? ' ki-shell--chatpage' : ''\}/);
    assert.doesNotMatch(css, /\.ki-shell--chatpage \.ki-sidebar \{\s*display: none/, '对话页不得隐藏工作台侧栏');
    // 运行时也不得因用户偏好把侧栏隐藏且无处恢复（Q5）
    assert.match(shell, /ki-sidebar\$\{sidebarHidden && !isChatRoute \? ' ki-sidebar--hidden' : ''\}/);
  });

  it('对话页全局栏含：返回 / 标题 / ScopeSelect / 后台任务 / AI 设置 / 健康 / 账户 / 更多', () => {
    const start = shell.indexOf('const chatTopbar = (');
    assert.ok(start > 0, 'AppShell 缺少 chatTopbar');
    const block = shell.slice(start, start + 3000);
    assert.match(block, /className="ki-chat-topbar__back"[\s\S]*aria-label="返回"/);
    assert.match(block, /ki-chat-topbar__title">AI 对话/);
    assert.match(block, /<ScopeSelect[\s\S]{0,40}locked=\{chatStreaming\}[\s\S]{0,400}ki-chat-topbar__scope/);
    assert.match(block, /\{taskLinkNode\}/);
    assert.match(block, /ki-chat-topbar__btn--desktop[\s\S]*AI 设置/);
    assert.match(block, /<ServiceBadge \/>/);
    assert.match(block, /\{userMenuNode\}/);
    assert.match(block, /ki-chat-topbar__btn--more[\s\S]*aria-label="更多"/);
  });

  it('对话页全局栏只在 isChatRoute 时渲染；其余路由仍是原工作台顶栏', () => {
    assert.match(shell, /\{isChatRoute \? chatTopbar : \(\s*<header className="ki-topbar ki-workspace-header">/);
  });

  it('顶栏 route 切换仍保留既有契约（ScopeSelect locked / 用户菜单外部收起 / ToastHost）', () => {
    assert.ok(shell.includes('<ScopeSelect locked={chatStreaming}'));
    assert.match(shell, /useDismissOnOutside\(userMenuRef, userMenuOpen,/);
    assert.ok(shell.includes('<ToastHost'));
  });
});

describe('主列：导航条 / 空态 hero / 快捷问题 / 输入区工具行', () => {
  it('page 主列为 ki-chatpage__nav（标题 + 状态 + 模型 + 宽度 + 配置）', () => {
    assert.match(panel, /<div className="ki-chatpage__nav ki-card__head">/);
    assert.match(panel, /ki-chatpage__heading/);
    assert.match(panel, /ki-chatpage__nav-spacer/);
  });

  it('空态：root 下发 data-empty；hero 与快捷问题仅在 page 空态渲染', () => {
    assert.match(panel, /const isEmptyChat = !agentAskId && state\.messages\.length === 0 && !activeStreamingActive/,
      'agent 只读详情下不得算成空态（否则 data-empty 把详情 body 隐藏）');
    assert.match(panel, /data-empty=\{isEmptyChat \? 'true' : 'false'\}/);
    assert.match(panel, /\{isPage && isEmptyChat \? \(\s*<div className="ki-chatpage__welcome">/);
    assert.match(panel, /className="ki-chatpage__hero"/);
    assert.match(panel, /想从知识库了解什么？/);
    assert.match(panel, /className="ki-chatpage__quick"/);
    assert.match(panel, /CHAT_QUICK_PROMPTS/);
    // dock 的空态保持不变（page 不再渲染旧 .ki-chat-empty）
    assert.match(panel, /\{!isPage && state\.messages\.length === 0 && !activeStreamingActive \? \(/);
  });

  it('欢迎区在消息流之前，空态和已有消息共用同一底部输入栏', () => {
    const welcome = panel.indexOf('className="ki-chatpage__welcome"');
    const body = panel.indexOf('className="ki-chat-panel__body"', welcome);
    const footer = panel.indexOf('<footer className="ki-chat-panel__foot">', body);
    assert.ok(welcome >= 0 && body > welcome && footer > body);
    assert.match(panel.slice(welcome, body), /ki-chatpage__hero[\s\S]*ki-chatpage__quick/);
    assert.match(panel.slice(footer, panel.indexOf('</footer>', footer)), /className="ki-chat-composer"/);
    assert.doesNotMatch(css, /\[data-empty="true"\]\s+\.ki-chat-panel__foot\s*\{/);
    assert.match(css, /\.ki-chatpage__welcome\s*\{[^}]*flex: 1;[^}]*overflow-y: auto/);
  });

  it('快捷问题只填草稿不发送（点按钮 → setDraft）', () => {
    const start = panel.indexOf('className="ki-chatpage__quick"');
    const block = panel.slice(start, start + 700);
    assert.match(block, /setDraft\(p\.text\)/);
    assert.doesNotMatch(block, /handleSend\(/);
  });

  it('输入区：page 工具行渲染四个引用入口 + 窄屏合并菜单；提示行在输入框下方', () => {
    assert.match(panel, /<div className="ki-chat-refbar ki-chat-refbar--tools" ref=\{addRefMenuRef\}>/);
    assert.match(panel, /ki-chatpage__toolsdesktop[\s\S]*\{refAddDocNodes\}[\s\S]*\{refAddEventNodes\}/);
    assert.match(panel, /ki-chatpage__toolsmobile[\s\S]*添加引用/);
    assert.match(panel, /className="ki-chatpage__hintrow"/);
    assert.match(panel, /检索 \{scopeLabel\(scope\)\}，回答附来源/);
    assert.match(panel, /Enter 发送　Shift \+ Enter 换行/);
  });

  it('助手消息在 page 用「AI 助手」+ 书页徽标（dock 保持原样）', () => {
    assert.match(panel, /page=\{isPage\}/);
    assert.match(panel, /\{page \? 'AI 助手' : 'kisearch'\}/);
    assert.match(panel, /\{page \? <Icon name="book" \/> : 'k'\}/);
  });
});

describe('左栏（ConversationList inline 变体）', () => {
  it('顶部：新建会话 + 折叠；搜索框不再带小 + 号', () => {
    assert.match(list, /ki-chat-convpop__top[\s\S]*ki-chat-convpop__new[\s\S]*新建会话/);
    assert.match(list, /ki-chat-convpop__collapse/);
    assert.match(list, /\{inline \? null : \(\s*<button[\s\S]{0,200}ki-chat-convpop__newicon/);
  });

  it('会话行：39px 单行 + 更多菜单（重命名 / 归档 / 删除）', () => {
    assert.match(list, /renderInlineRow/);
    assert.match(list, /ki-chat-conv__more/);
    assert.match(list, /ki-chat-conv__menu/);
    assert.match(list, /重命名/);
    assert.match(list, /归档会话/);
    assert.match(list, /删除/);
    assert.match(css, /\.ki-chat-convpop--inline \.ki-chat-conv--inline \{[\s\S]{0,300}height: 39px/);
  });

  it('底部：已归档切换 + 刷新；切到归档时通知上层按需拉取', () => {
    assert.match(list, /ki-chat-convpop__footbtn/);
    assert.match(list, /返回最近会话/);
    assert.match(list, /onShowArchived\(\)/);
    assert.match(panel, /onShowArchived=\{\(\) => loadArchived\(\)\}/);
  });
});

describe('布局令牌与断点（CSS）', () => {
  it('会话目录与正文共用卡片，桌面折叠后保留展开和新建入口', () => {
    assert.match(panel, /ki-chatpage__side ki-card/);
    assert.match(panel, /ki-chatpage__main ki-card/);
    assert.match(list, /ki-chat-convpop__top ki-card__head[\s\S]*?会话目录/);
    assert.match(panel, /isWideSide && sideCollapsed[\s\S]*?ki-chatpage__rail[\s\S]*?convBtnNode[\s\S]*?handleCreateConversation/);
    assert.match(css, /data-side-collapsed="true"\] \{ grid-template-columns: 56px minmax\(0, 1fr\)/);
  });

  it('尺寸令牌：侧栏 268 / 卡头 57 / 正文 880 / 输入框 20 圆角', () => {
    assert.match(css, /--ki-chatpage-side-w: 268px;/);
    assert.match(css, /--ki-chatpage-topbar-h: 57px;/);
    assert.match(css, /--ki-chatpage-main-max: 880px;/);
    assert.match(css, /\.ki-chat-panel--page \.ki-chat-composer \{[\s\S]{0,300}border-radius: 20px/);
  });

  it('断点：<960 抽屉（JS 常量与 CSS 同步）/ <640 紧凑 / 宽度切换按主列宽度隐藏', () => {
    assert.match(panel, /const CHAT_PAGE_SIDE_MIN_VIEWPORT = 960;/);
    assert.match(css, /@media \(min-width: 960px\) \{[\s\S]{0,200}\.ki-chat-panel--page \{ grid-template-columns: var\(--ki-chatpage-side-w\) minmax\(0, 1fr\); \}/);
    assert.match(css, /@media \(max-width: 959px\) \{/);
    assert.match(css, /@media \(max-width: 639px\) \{/);
    assert.match(css, /@media \(max-width: 959px\) \{[\s\S]{0,200}\.ki-chat-panel--page \.ki-chatpage__widthseg \{ display: none; \}/);
  });
});

describe('审查修复回归守卫（2026-12-31）', () => {
  it('Q2：全局栏 ScopeSelect 受控于对话实际生效 scope，切换写 convScope（不写全局）', () => {
    const start = shell.indexOf('const chatTopbar = (');
    const block = shell.slice(start, start + 1500);
    assert.match(block, /value=\{chatConvScope \?\? scope\}/);
    assert.match(block, /type: 'setConvScope', scope: next/);
  });

  it('Q4：返回不依赖 location.key（replace 深链会换 key），回到进入前的站内页或总览', () => {
    const start = shell.indexOf('const chatBack = (): void => {');
    assert.ok(start > 0);
    const body = shell.slice(start, start + 220);
    assert.ok(!body.includes('location.key'));
    assert.match(body, /lastPageBeforeChatRef\.current \?\? '\/'/);
  });

  it('Q3：inline 会话行只承接行自身按键，内部 input/按钮的 Enter/空格不冒泡选中会话', () => {
    assert.match(list, /if \(e\.target !== e\.currentTarget \|\| c\.corrupted \|\| renamingId === c\.id \|\| confirmingId === c\.id\) return;/);
  });

  it('Q6：损坏会话在 inline 下直接给删除入口（不只给更多菜单）', () => {
    assert.match(list, /ki-chat-conv__more--del[\s\S]{0,300}删除损坏会话/);
    assert.match(css, /\.ki-chat-convpop--inline \.ki-chat-conv__more--del \{[\s\S]{0,120}display: inline-flex/);
  });
  it('行内菜单用 fixed + 触发钮坐标定位，避免滚动容器上下裁切', () => {
    assert.match(css, /\.ki-chat-conv__menu \{[\s\S]{0,200}position: fixed; z-index: 1200;/);
    assert.match(list, /setMenuPos\(\{[\s\S]{0,200}top: below/);
    assert.match(list, /style=\{menuPos \? \{ top: menuPos\.top, left: menuPos\.left \} : undefined\}/);
  });

  it('Q7：触屏与窄屏抽屉常显「•••」', () => {
    assert.match(css, /@media \(pointer: coarse\) \{\s*\.ki-chat-convpop--inline \.ki-chat-conv--inline \.ki-chat-conv__more \{ display: inline-flex; \}/);
  });

  it('Q8：<640 添加引用菜单项带 disabled 门禁', () => {
    const start = panel.indexOf('className="ki-chatpage__toolsmenu"');
    assert.ok(start > 0);
    const block = panel.slice(start, start + 2200);
    assert.equal((block.match(/disabled=\{/g) ?? []).length, 4, '四个菜单项都要有 disabled');
  });

  it('Q10：agent 分组不随「最近会话」折叠；Q9：归档刷新调 loadArchiveView', () => {
    assert.doesNotMatch(list, /\{recentCollapsed \? null : bodyExtra\}/);
    assert.match(list, /onClick=\{\(\) => \{ if \(archiveView\) loadArchiveView\(\); else props\.onRefresh\(\); \}\}/);
  });
});
