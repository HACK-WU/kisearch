/**
 * chat-conv-scope.test.mjs —— AI 对话独立 scope 与事件讨论三分支（REQ-20261224-003）
 *
 * 断言（源码静态断言 + 纯函数直测）：
 *   ① chatStore：convScope / discussRequest 初值、setConvScope / setDiscussRequest 动作与 reducer；
 *   ② ChatPanel：生效 scope = convScope ?? topScope；全链按派生 scope；
 *      dock 上下文条挂受控 ScopeSelect（不写回全局），/chat 只读展示 scope 名称且无控件；
 *      讨论请求消费只在 dock、等 readyScope 对齐、先建会话再预置引用；
 *   ③ ScopeSelect：新增 value/onChange/followLabel/onFollow 可选受控 props，不传保持全局绑定；
 *   ④ EventsPage：三分支（关闭新建 / 同库复用 / 异库切 scope+新建+提示 / 生成中拦截）。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf8');

const panel = read('src/chat/ChatPanel.tsx');
const shell = read('src/layouts/AppShell.tsx');
const storeSrc = read('src/chat/chatStore.ts');
const scopeSelect = read('src/components/ScopeSelect.tsx');
const eventsPage = read('src/pages/EventsPage.tsx');
const css = read('src/styles/ki.css');

describe('chatStore 对话 scope 与讨论请求', () => {
  it('状态初值与动作定义', () => {
    assert.match(storeSrc, /convScope: string \| null;/);
    assert.match(storeSrc, /discussRequest: ChatDiscussRequest \| null;/);
    assert.match(storeSrc, /convScope: null,/);
    assert.match(storeSrc, /discussRequest: null,/);
    assert.match(storeSrc, /type: 'setConvScope'; scope: string \| null/);
    assert.match(storeSrc, /type: 'setDiscussRequest'; request: ChatDiscussRequest \| null/);
  });

  it('reducer 行为与 reset 归零', async () => {
    const vite = await createServer({ root: webRoot, server: { middlewareMode: true }, appType: 'custom' });
    try {
      const mod = await vite.ssrLoadModule('/src/chat/chatStore.ts');
      let s = mod.INITIAL_CHAT_STATE;
      assert.equal(s.convScope, null);
      assert.equal(s.discussRequest, null);
      s = mod.chatReducer(s, { type: 'setConvScope', scope: 'kisearch' });
      assert.equal(s.convScope, 'kisearch');
      const req = { ref: { scope: 'kisearch', eventId: 'e1', shortId: '#1', title: 't' }, targetScope: 'kisearch' };
      s = mod.chatReducer(s, { type: 'setDiscussRequest', request: req });
      assert.deepEqual(s.discussRequest, req);
      s = mod.chatReducer(s, { type: 'setDiscussRequest', request: null });
      assert.equal(s.discussRequest, null);
      s = mod.chatReducer(s, { type: 'reset' });
      assert.equal(s.convScope, null);
      assert.equal(s.discussRequest, null);
    } finally {
      await vite.close();
    }
  });
});

describe('ChatPanel 生效 scope 与展示', () => {
  it('生效 scope 派生为 convScope ?? topScope，不再直吃顶栏', () => {
    assert.match(panel, /const scope = state\.convScope \?\? topScope;/);
    assert.match(panel, /const topScope = useScopeValue\(\);/);
  });

  it('dock 上下文条挂受控 ScopeSelect，切换不写回全局', () => {
    assert.match(panel, /<ScopeSelect[\s\S]{0,200}?value=\{scope\}/);
    assert.match(panel, /locked=\{streamingAny\}/);
    assert.match(panel, /type: 'setConvScope', scope: next/);
    assert.match(panel, /followLabel=/);
    assert.match(panel, /type: 'setConvScope', scope: null/);
  });

  it('/chat 独立页：scope 切换在全局栏（AppShell 对话页顶栏），ChatPanel page 分支不内嵌 scope 控件', () => {
    // 2026-12-30 布局改版：独立页铺满全屏，scope 由页面全局栏的 ScopeSelect 承担（与全站顶栏同一组件/同一全局 scope）；
    // 原「上下文条只读展示 scope 名称」已随布局移除。
    const chatBar = shell.slice(shell.indexOf('const chatTopbar = ('), shell.indexOf('const chatTopbar = (') + 2000);
    assert.match(chatBar, /<ScopeSelect[\s\S]{0,40}locked=\{chatStreaming\}[\s\S]{0,700}className="ki-chat-topbar__scope"/,
      '对话页全局栏应挂 ScopeSelect（生成中锁定，受控跟随对话实际 scope）');
    assert.doesNotMatch(panel, /ki-chat-ctx__scope--readonly/, 'page 不再内嵌只读 scope（已上提全局栏）');
    // 受控 ScopeSelect 只在 dock 的上下文条（page 主列改用 .ki-chatpage__nav，不含 ScopeSelect）
    const ctxStart = panel.indexOf('<div className="ki-chat-ctx">');
    assert.ok(ctxStart > 0, 'dock 上下文条仍存在');
    const ctxHead = panel.slice(ctxStart, ctxStart + 2000);
    assert.ok(ctxHead.indexOf('<ScopeSelect') > 0, 'dock 上下文条仍挂受控 ScopeSelect');
    const navStart = panel.indexOf('<div className="ki-chatpage__nav ki-card__head">');
    assert.ok(navStart > 0, 'page 应有自己的导航条');
    const navEnd = panel.indexOf(') : (', navStart);
    const nav = panel.slice(navStart, navEnd > navStart ? navEnd : navStart + 1500);
    assert.ok(!nav.includes('<ScopeSelect'), 'page 导航条不内嵌 scope 控件');
  });

  it('讨论请求仅 dock 消费，等 readyScope 对齐，先建会话再预置引用', () => {
    const start = panel.indexOf('const discussRunningRef = useRef(false);');
    assert.ok(start > 0, '应有讨论请求消费 effect');
    const end = panel.indexOf('if (!open) return null;', start);
    const body = panel.slice(start, end);
    assert.match(body, /if \(isPage\) return;/);
    assert.match(body, /state\.discussRequest/);
    assert.match(body, /if \(scope !== req\.targetScope\)/);
    assert.match(body, /setConvScope/);
    assert.match(body, /if \(readyScope !== req\.targetScope\) return;/);
    const iCreate = body.indexOf('createNewConversation()');
    const iRefs = body.indexOf("setEventRefs', eventRefs: [req.ref]");
    assert.ok(iCreate > 0 && iRefs > iCreate, '先建会话再预置事件引用（避免切 scope 清理抹掉引用）');
    assert.match(body, /setDiscussRequest', request: null/);
  });

  it('深链跨库按会话 scope 切换对话 scope（方案 A），生成中拒绝', () => {
    const start = panel.indexOf('const openConversationGuarded = useCallback');
    const body = panel.slice(start, start + 1200);
    assert.match(body, /d\.conv\.scope !== scopeRef\.current/);
    assert.match(body, /hasAnyStreaming\(store\.getState\(\)\)/);
    assert.match(body, /type: 'setConvScope', scope: d\.conv\.scope/);
    assert.ok(body.indexOf('setConvScope') < body.indexOf('await openConversation(id)') || !body.includes('await openConversation(id)'));
  });

  it('样式覆盖：对话 scope 控件样式仍有定义（dock / 全局栏共用类名）', () => {
    assert.ok(css.includes('.ki-chat-ctx__scope--readonly'));
    assert.ok(css.includes('.ki-chat-ctx__scopeName'));
    assert.ok(css.includes('.ki-chat-topbar__scope'), '对话页全局栏的 scope 选择器样式应存在');
  });
});

describe('ScopeSelect 受控扩展', () => {
  it('新增可选 props 且不传保持全局绑定', () => {
    assert.match(scopeSelect, /value\?: string;/);
    assert.match(scopeSelect, /onChange\?: \(nextScope: string\) => void;/);
    assert.match(scopeSelect, /followLabel\?: string;/);
    assert.match(scopeSelect, /onFollow\?: \(\) => void;/);
    assert.match(scopeSelect, /const scope = value \?\? globalScope;/);
    assert.match(scopeSelect, /if \(onChange\) onChange\(nextScope\);\s*\n\s*else setGlobalScope\(nextScope\);/);
    assert.match(scopeSelect, /followLabel && onFollow/);
  });
});

describe('EventsPage 讨论三分支', () => {
  const start = eventsPage.indexOf("onDiscuss={active ? () => {");
  const body = eventsPage.slice(start, eventsPage.indexOf('onSink={() => {', start));

  it('不跳 /chat；scope 判据 = convScope ?? topScope', () => {
    assert.ok(start > 0);
    assert.doesNotMatch(body, /navigate\(/);
    assert.match(body, /const effScope = cs\.convScope \?\? topScope;/);
    assert.match(body, /const needsSwitch = evScope !== effScope;/);
  });

  it('生成中且需切 scope → 拦截并提示', () => {
    assert.match(body, /if \(needsSwitch && hasAnyStreaming\(cs\)\)/);
    assert.match(body, /SCOPE_SWITCH_LOCKED_REASON/);
  });

  it('侧边栏开且同库 → 复用：只预置事件引用，不新建', () => {
    assert.match(body, /if \(cs\.open && !needsSwitch\)/);
    const reuse = body.slice(body.indexOf('if (cs.open && !needsSwitch)'), body.indexOf('type: \'setOpen\''));
    assert.match(reuse, /setEventRefs/);
    assert.doesNotMatch(reuse, /setDiscussRequest/);
  });

  it('关闭或异库 → 打开侧边栏 + 提示 + 下发讨论请求', () => {
    assert.match(body, /type: 'setOpen', open: true/);
    assert.match(body, /scope 与事件所属库不一致/);
    assert.match(body, /type: 'setDiscussRequest', request: \{ ref, targetScope: evScope \}/);
  });
});
