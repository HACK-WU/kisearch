/**
 * event-refs-ui.test.mjs —— 前端事件引用入口与事件页入口（REQ-20261217-003 · S-04）
 *
 * 断言（源码静态断言 + 纯函数直测，沿用 chat-refs-clear-on-send.test.mjs 风格）：
 *   ① `checkEventRefAdd` / `refTotalCount`：总数上限 / 事件上限 / 去重 / 文案；
 *   ② `EventPickerModal` 复用 gov-modal* 壳、含搜索框与「已选事件 N / M」、调 listEvents；
 *   ③ `ChatPanel`：`+ 事件` 按钮、`pendingEventRefs.map` 事件 chip、已发送回显读 `message.eventRefs`；
 *      `handleSend` 同批清空 `setEventRefs` 与回填 `restoreEventRefs`；`RefPreview` 仍恰好 2 处；
 *   ④ `EventSummaryCard`：`在对话中讨论` 位于 AI 组内、`onAnalyze` 之后；`AI 沉淀` 仍在 `AI 分析` 之前；
 *   ⑤ `EventsPage` 传 `onDiscuss` 并预置事件引用（setEventRefs + setOpen + navigate('/chat')）。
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
const store = read('src/chat/chatStore.ts');
const picker = read('src/chat/EventPickerModal.tsx');
const summaryCard = read('src/components/governance/event-detail/EventSummaryCard.tsx');
const eventsPage = read('src/pages/EventsPage.tsx');
const chatApi = read('src/api/chatApi.ts');

/** 取 `handleSend` 函数体（与 chat-refs-clear-on-send 同口径） */
function handleSendBody() {
  const start = panel.indexOf('const handleSend = (): void => {');
  assert.ok(start > 0, '找不到 handleSend');
  const end = panel.indexOf('/** 停止生成', start);
  assert.ok(end > start, '找不到 handleSend 的结尾');
  return panel.slice(start, end);
}

describe('事件引用守卫（纯函数）', () => {
  let checkEventRefAdd;
  let refTotalCount;
  let constants;
  it('加载 refSelection 与常量', async () => {
    const vite = await createServer({ root: webRoot, server: { middlewareMode: true }, appType: 'custom' });
    try {
      const mod = await vite.ssrLoadModule('/src/chat/refSelection.ts');
      const c = await vite.ssrLoadModule('/src/api/chatContract.ts');
      checkEventRefAdd = mod.checkEventRefAdd;
      refTotalCount = mod.refTotalCount;
      constants = c;
    } finally {
      await vite.close();
    }
    assert.equal(typeof checkEventRefAdd, 'function');
    assert.equal(typeof refTotalCount, 'function');
  });

  it('总数上限 5 / 事件上限 2 / 去重 三态与文案', () => {
    const e = (id, scope = 'default') => ({ scope, eventId: id, shortId: `#${id}`, title: `标题${id}` });
    // 正常加入
    let r = checkEventRefAdd([], [], e('a'));
    assert.equal(r.ok, true);
    assert.equal(r.ref.eventId, 'a');
    assert.match(r.message, /已加入事件引用/);
    // 去重（scope + eventId）
    r = checkEventRefAdd([], [e('a')], e('a'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'duplicate');
    // 事件上限 2
    r = checkEventRefAdd([], [e('a'), e('b')], e('c'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'event-max');
    // 文档 + 事件合计 5
    const docs = Array.from({ length: 5 }, (_, i) => ({ group: 'g', doc: `d${i}`, text: 'x' }));
    r = checkEventRefAdd(docs, [], e('a'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'max-count');
    // 3 文档 + 1 事件 → 还可加第 2 个事件（合计 5）；4 文档 + 1 事件（合计 5）→ 再加被拦
    r = checkEventRefAdd(docs.slice(0, 3), [e('a')], e('b'));
    assert.equal(r.ok, true);
    assert.equal(refTotalCount(docs.slice(0, 3), [e('a'), e('b')]), 5);
    r = checkEventRefAdd(docs.slice(0, 4), [e('a')], e('b'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'max-count');
    // 合计已 5 时再加第 6 条被拦
    r = checkEventRefAdd(docs.slice(0, 3), [e('a'), e('b')], e('c'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'max-count');
    assert.ok(constants.CHAT_EVENT_REF_MAX_COUNT === 2);
  });
});

describe('EventPickerModal 结构', () => {
  it('复用 gov-modal* 壳、含搜索框 / listEvents / 已选事件计数 / 加入引用', () => {
    assert.match(picker, /gov-modal-mask/);
    assert.match(picker, /gov-modal__head/);
    assert.match(picker, /gov-modal__body/);
    assert.match(picker, /gov-modal__foot/);
    assert.match(picker, /listEvents\(scope/);
    assert.match(picker, /搜索：#编号 \/ 标题|搜索: #编号/);
    assert.match(picker, /已选事件 \{picked\.length\} \/ \{maxPickable\}/);
    assert.match(picker, /加入引用/);
    assert.match(picker, /CHAT_EVENT_REF_MAX_COUNT/);
    assert.match(picker, /已关闭（只读）/);
  });
});

describe('ChatPanel / chatStore 事件引用接入', () => {
  it('chatStore 有 pendingEventRefs 与 setEventRefs action', () => {
    assert.match(store, /pendingEventRefs: ChatEventRef\[\];/);
    assert.match(store, /type: 'setEventRefs'; eventRefs: ChatEventRef\[\]/);
    assert.match(store, /case 'setEventRefs':/);
  });

  it('引用栏有 + 事件 按钮、事件 chip 渲染、事件选择器挂载', () => {
    // 2026-12-30 布局改版：dock 按钮文字仍是「+ 事件」；page 工具行改为「事件」+ 图标（按 isPage 分支）
    assert.match(panel, /'\+ 事件'/);
    assert.match(panel, /state\.pendingEventRefs\.map/);
    assert.match(panel, /ki-chat-refbar__chip--event/);
    assert.match(panel, /<EventPickerModal/);
    assert.match(panel, /setEventPickerOpen\(true\)/);
  });

  it('按钮顺序按已确认基线：+ 加入引用 → + 整篇 → + 事件 → + 图片；EventPickerModal 经 createPortal 挂 body', () => {
    // 按钮节点拆为 refAddDocNodes（引用 / 整篇）+ refAddEventNodes（事件 / 图片），两段在源码中保持基线顺序
    const iRef = panel.indexOf("'+ 加入引用'");
    const iWhole = panel.indexOf("'+ 整篇'");
    const iEvent = panel.indexOf("'+ 事件'");
    const iImage = panel.indexOf("'+ 图片'");
    assert.ok(iRef > 0 && iWhole > 0 && iEvent > 0 && iImage > 0, '四个按钮都要在');
    assert.ok(iRef < iWhole, '整篇在 引用 之后');
    assert.ok(iWhole < iEvent, '+ 整篇 在 + 事件 之前（S-04 §3.3 基线）');
    assert.ok(iEvent < iImage, '+ 事件 在 + 图片 之前');
    assert.match(panel, /<EventPickerModal[\s\S]*document\.body/, 'EventPickerModal 必须 createPortal 到 document.body');
  });

  it('挂载时不清 pendingEventRefs（仅 scopeChanged 清空，保留事件页预置）', () => {
    const mountStart = panel.indexOf('const scopeChanged = !isFirstMount');
    const mountEnd = panel.indexOf('}, [scope, store, stream, clearConvError]);', mountStart);
    const body = panel.slice(mountStart, mountEnd);
    const iClear = body.indexOf("store.dispatch({ type: 'setEventRefs', eventRefs: [] })");
    assert.ok(iClear > 0, '切 scope 分支内应清空事件引用');
    const iScopeChanged = body.indexOf('if (scopeChanged) {');
    const iScopeClose = body.indexOf('\n    }', iScopeChanged);
    assert.ok(iClear > iScopeChanged && iClear < iScopeClose, 'setEventRefs([]) 必须在 if (scopeChanged) 块内（首次挂载不执行）');
  });

  it('文档引用入口计入事件引用总数（checkRefAdd 传 pendingEventRefs；按钮 disabled 用 refTotalCount）', () => {
    assert.match(panel, /checkRefAdd\(cur, candidate, store\.getState\(\)\.pendingEventRefs\)/);
    assert.match(panel, /refTotalCount\(cur, store\.getState\(\)\.pendingEventRefs\) >= CHAT_REF_MAX_COUNT/);
    assert.equal(panel.includes('state.pendingRefs.length >= CHAT_REF_MAX_COUNT'), false, '不再只按文档引用数判上限');
  });

  it('EventPickerModal 搜索结果变化时剪掉不可见的已选键', () => {
    assert.match(picker, /const visible = new Set\(events\.map\(\(e\) => eventKey\(e\)\)\);/);
    assert.match(picker, /prev\.filter\(\(k\) => visible\.has\(k\)\)/);
  });

  it('RefPreview 仍恰好 2 处（事件 chip 不使用 RefPreview）', () => {
    assert.equal([...panel.matchAll(/<RefPreview item=\{r\}/g)].length, 2);
  });

  it('handleSend：快照 reqEventRefs 早于清空；同批清空 setEventRefs；两处失败分支回填 restoreEventRefs；stream.send 带 reqEventRefs', () => {
    const body = handleSendBody();
    const iSnap = body.indexOf('const reqEventRefs = store.getState().pendingEventRefs;');
    const iClear = body.indexOf("store.dispatch({ type: 'setEventRefs', eventRefs: [] })");
    assert.ok(iSnap > 0, '必须快照 reqEventRefs');
    assert.ok(iClear > 0, '必须清空事件引用');
    assert.ok(iSnap < iClear, '快照早于清空');
    assert.match(body, /if \(reqEventRefs\.length > 0\) store\.dispatch\(\{ type: 'setEventRefs', eventRefs: \[\] \}\)/);
    assert.match(body, /setEventPickerOpen\(false\)/);
    assert.match(body, /restoreEventRefs\(\)/);
    const iRestore1 = body.indexOf('restoreEventRefs();');
    const iRejected = body.indexOf("getStreamError(convId)?.accepted === false");
    assert.ok(iRejected > 0 && iRejected < iRestore1, 'accepted===false 分支必须回填事件引用');
    const iCatch = body.indexOf('} catch (err) {');
    assert.ok(iCatch > 0 && body.indexOf('restoreEventRefs();', iCatch) > iCatch, 'catch 分支必须回填事件引用');
    assert.match(body, /reqEventRefs\.length > 0 \? reqEventRefs : undefined/);
    assert.match(body, /const restoreEventRefs = \(\): void => \{/);
    assert.match(body.slice(body.indexOf('const restoreEventRefs = (): void => {')), /pendingEventRefs\.length > 0\) return;/);
  });

  it('切 scope / 切会话同批清空待发事件引用', () => {
    assert.equal([...panel.matchAll(/store\.dispatch\(\{ type: 'setEventRefs', eventRefs: \[\] \}\)/g)].length >= 3, true,
      'scope effect / openConversation / handleSend 三处清空');
  });

  it('已发送回显读 message.eventRefs；chatApi.streamMessage 透传 eventRefs 且非空才写', () => {
    assert.match(panel, /message\.eventRefs && message\.eventRefs\.length > 0/);
    assert.match(panel, /事件 · \{r\.shortId \?\? r\.eventId\} \{r\.title \?\? ''\}/);
    assert.match(chatApi, /eventRefs\?: readonly ChatEventRef\[\]/);
    assert.match(chatApi, /if \(eventRefs && eventRefs\.length > 0\) body\.eventRefs = eventRefs;/);
  });
});

describe('事件页「在对话中讨论」入口', () => {
  it('EventSummaryCard：按钮在 AI 组内、onAnalyze 之后；AI 沉淀 仍在 AI 分析 之前；onDiscuss 可选', () => {
    const analyze = summaryCard.indexOf('onClick={onAnalyze}');
    const discuss = summaryCard.indexOf('onClick={onDiscuss}');
    const sink = summaryCard.indexOf('onClick={onSink}');
    assert.ok(sink > 0 && sink < analyze, 'AI 沉淀 在 AI 分析 之前');
    assert.ok(discuss > analyze, '在对话中讨论 在 AI 分析 之后');
    const groupStart = summaryCard.lastIndexOf('<span className="gov-btn-group--ai">', discuss);
    const groupEnd = summaryCard.indexOf('</span>', analyze);
    assert.ok(groupStart > 0 && discuss < groupEnd, '在对话中讨论 在 AI 组内');
    assert.match(summaryCard, /在对话中讨论/);
    assert.match(summaryCard, /\{onDiscuss \? \(/);
  });

  it('EventsPage：传入 onDiscuss，三分支（复用 / 新建 + 讨论请求），不跳 /chat（REQ-20261224-003）', () => {
    assert.match(eventsPage, /onDiscuss=\{active \? \(\) => \{/);
    assert.match(eventsPage, /type: 'setEventRefs',/);
    assert.match(eventsPage, /eventId: active\.id/);
    assert.match(eventsPage, /title: active\.title/);
    assert.match(eventsPage, /scope: evScope/);
    assert.match(eventsPage, /type: 'setOpen', open: true/);
    assert.match(eventsPage, /type: 'setDiscussRequest'/);
    assert.doesNotMatch(eventsPage, /navigate\('\/chat'\)/);
    assert.match(eventsPage, /useChatStore/);
  });
});
