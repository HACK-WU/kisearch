/**
 * 待发引用「发送即清空」（2026-12-01 用户拍板，推翻 2026-10-09 需求 B 的 Q3「会话级持续携带」）
 *
 * 为什么需要这条守卫：清空只有一行且**删掉也照样编译、其它测试也不红**，
 * 而它正是用户报告的缺陷（"发送完成后对话窗不自动清除引用"）。锁定五条不变量：
 *   1. `handleSend` 在快照 `reqRefs` 之后、发请求之前 dispatch `setRefs([])`；
 *   2. 快照必须早于清空（否则清完再快照 = 这一轮发出去的引用是空的）；
 *   3. 划选态 `setRefArmed(false)` 与轻提示 `setRefToast('')` 同批清掉
 *      （否则鼠标一划又加回来，用户看到"清不干净"）；
 *   4. 回填只在**消息未落盘**时发生：`accepted === false` 分支 + catch 分支各一处，
 *      且都带 scope/operation 令牌守卫（防止把 A scope 的引用回填进 B scope）；
 *   5. 「中止 / 落盘后上游失败」不回填 —— 消息已带 refs 落盘，重试走「重新生成」。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const panel = fs.readFileSync(path.join(webRoot, 'src/chat/ChatPanel.tsx'), 'utf8');
const store = fs.readFileSync(path.join(webRoot, 'src/chat/chatStore.ts'), 'utf8');

/** 截取 `handleSend` 函数体（到下一个同缩进的方法注释为止） */
function handleSendBody() {
  const start = panel.indexOf('const handleSend = (): void => {');
  assert.ok(start > 0, '找不到 handleSend');
  const end = panel.indexOf('/** 停止生成', start);
  assert.ok(end > start, '找不到 handleSend 的结尾');
  return panel.slice(start, end);
}

describe('待发引用 · 发送即清空', () => {
  const body = handleSendBody();

  it('快照 reqRefs 早于清空，且清空发生在发起请求之前', () => {
    const iSnapshot = body.indexOf('const reqRefs = store.getState().pendingRefs;');
    const iClear = body.indexOf("store.dispatch({ type: 'setRefs', refs: [] })");
    const iSend = body.indexOf('await stream.send(');
    assert.ok(iSnapshot >= 0, '必须从 store 快照 reqRefs');
    assert.ok(iClear >= 0, 'handleSend 必须清空待发引用（发送即清空）');
    assert.ok(iSend > iClear, '清空应在 stream.send 之前完成（与 draft / images 同一时序）');
    assert.ok(iSnapshot < iClear, '快照必须早于清空，否则本轮发出去的引用为空');
  });

  it('清空用空数组而非过滤，且不受 pendingRefs 当前值影响', () => {
    // 用 `reqRefs.length > 0` 做条件是为了避免空引用时的无谓重渲染，但不能退化成
    // `filter(...)` 或 `slice(1)` 之类的"只删一部分"
    assert.match(body, /if \(reqRefs\.length > 0\) store\.dispatch\(\{ type: 'setRefs', refs: \[\] \}\)/,
      '必须整包清空（refs: []）');
    assert.doesNotMatch(body, /setRefs', refs: (?:store\.getState\(\)\.pendingRefs\.)?(?:filter|slice)/,
      '不得只删一部分');
  });

  it('发送后退出划选态、清掉轻提示、收起选择器', () => {
    const iClear = body.indexOf("store.dispatch({ type: 'setRefs', refs: [] })");
    assert.ok(iClear > 0, '找不到清空点');
    for (const [call, why] of [
      ['setRefArmed(false)', '清空引用后必须退出划选态，否则鼠标一划又加回来'],
      ["setRefToast('')", '清空引用后必须清掉轻提示，否则提示挂在空引用区上方'],
      ['setRefPickerOpen(false)', '清空引用后必须收起选择器，否则其「已引用 N/5」计数与新状态不一致'],
    ]) {
      assert.ok(body.indexOf(call, iClear) > iClear, why);
    }
  });

  it('回填只出现在「消息未落盘」的两条分支，且带令牌守卫', () => {
    // accepted === false 分支：请求被拒 / 服务端未接受 → 消息没进会话
    const iRejected = body.indexOf("getStreamError(convId)?.accepted === false");
    assert.ok(iRejected > 0, '必须保留 accepted === false 判据');
    const rejectedSeg = body.slice(iRejected, body.indexOf('void refreshConversations()', iRejected));
    assert.match(rejectedSeg, /restoreRefs\(\)/, 'accepted === false 时必须回填引用');
    assert.match(rejectedSeg, /scopeRef\.current === reqScope && operationSeqRef\.current === operation/,
      'accepted === false 的回填必须带 scope/operation 令牌守卫');

    // catch 分支：fetch 抛错 = 消息肯定没落盘
    const iCatch = body.indexOf('} catch (err) {');
    assert.ok(iCatch > 0, '必须有 catch 分支');
    const catchSeg = body.slice(iCatch);
    assert.match(catchSeg, /restoreRefs\(\)/, 'catch 分支必须回填引用（此时消息未落盘）');
    assert.match(catchSeg, /scopeRef\.current === reqScope && operationSeqRef\.current === operation/,
      'catch 分支的回填必须在令牌守卫之内');
  });

  it('回填与图片同口径：用户新加的优先，不整包覆盖', () => {
    // 回填抽成 restoreRefs（两处失败分支共用，避免复制粘贴走形）
    assert.match(body, /const restoreRefs = \(\): void => \{/, '回填必须抽成 restoreRefs');
    const iDef = body.indexOf('const restoreRefs = (): void => {');
    const iEnd = body.indexOf('};', iDef);
    const defSeg = body.slice(iDef, iEnd);
    assert.match(defSeg, /if \(reqRefs\.length === 0\) return;/, '无引用时应早退');
    assert.match(defSeg, /if \(store\.getState\(\)\.pendingRefs\.length > 0\) return;/,
      '用户等待期间新加了引用时必须保留用户的，不得整包覆盖');
    assert.match(defSeg, /store\.dispatch\(\{ type: 'setRefs', refs: reqRefs \}\)/, '未覆盖时应回填快照');
  });

  it('中止路径不得回填（aborted 不算"未落盘"）', () => {
    // handleStop 只 abort 流；中止时 user 消息已带 refs 落盘，
    // 若在此处回填，下一问就会重复携带已进上下文的内容（正是本次要消除的问题）
    const start = panel.indexOf('const handleStop = (): void => {');
    assert.ok(start > 0, '找不到 handleStop');
    const seg = panel.slice(start, panel.indexOf('}', panel.indexOf('stream.abort(', start)));
    // REQ-20261202-004 起带上 convId（只停当前会话，后台会话不受影响）
    assert.match(seg, /stream\.abort\(/, 'handleStop 应只调用 stream.abort(...)');
    assert.doesNotMatch(seg, /setRefs/, '中止路径不得回填引用（消息已落盘）');
  });

  it('store 注释已标注 Q3 口径被推翻，避免后人按旧结论改回去', () => {
    assert.match(store, /被推翻的旧判断/, 'chatStore 必须记录被推翻的旧判断');
    assert.match(store, /发送即清空/, 'chatStore 生命周期说明必须写"发送即清空"');
  });
});

describe('整篇读取中不得发送', () => {
  it('docRefBusy 纳入 blocked（与 imageUploading 同构）', () => {
    const start = panel.indexOf('const blocked = useMemo(');
    assert.ok(start > 0, '找不到 blocked');
    const seg = panel.slice(start, panel.indexOf('const hint =', start));
    assert.match(seg, /if \(docRefBusy\) return/, '整篇正文读取中必须阻塞发送，否则引用会补进已清空的待发区');
    assert.match(seg, /\}, \[[^\]]*docRefBusy[^\]]*\]\)/, 'docRefBusy 必须进依赖数组，否则 blocked 不随状态更新');
  });

  it('addWholeDoc 的异步回调带双令牌守卫（blocked 挡不住同一事件循环内的竞态）', () => {
    const start = panel.indexOf('const addWholeDoc = (): void => {');
    assert.ok(start > 0, '找不到 addWholeDoc');
    const seg = panel.slice(start, panel.indexOf('/** 移除一条待发送引用', start));
    assert.match(seg, /const operation = operationSeqRef\.current;/, '必须取 operation 令牌（覆盖"已发出"）');
    assert.match(seg, /const selection = selectionSeqRef\.current;/, '必须取 selection 令牌（覆盖"已切走"）');
    const thenSeg = seg.slice(seg.indexOf('.then('), seg.indexOf('.finally('));
    assert.match(thenSeg, /if \(stale\(\)\) return;/,
      '正文回来后必须校验令牌，否则会把引用写进已清空的待发区');
    // 切会话只递增 selectionSeqRef，不递增 operationSeqRef —— 只守后者会漏
    assert.match(seg, /operationSeqRef\.current !== operation \|\| selectionSeqRef\.current !== selection/,
      'stale() 必须同时比对两个令牌');
  });
});