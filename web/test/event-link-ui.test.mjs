/**
 * event-link-ui.test.mjs —— 阅读工具栏收纳与「关联事件」（REQ-20261224-001）
 *
 * 三层证据：
 *   1. 纯函数（eventLinkRules / buildEventOptionsQueryKey）：类型可选矩阵、载荷与回执边界、五元组 queryKey 隔离；
 *   2. Vite SSR 渲染（EventLinkDialogView）：默认参考文档、跨库禁关联、只读/未就绪禁确认、固定高度 modifier；
 *   3. 源码结构门禁（ModuleDrawer / BrowsePage / EventLinkModal / governance.css）：锁定内联态专属边界、Esc 链与提交时序。
 *
 * 运行：cd web && node --test test/event-link-ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
after(async () => vite.close());

const {
  getLinkModeMatrix,
  buildRefDocInput,
  buildMemberDocInput,
  formatRefLinkReceipt,
  formatMemberLinkReceipt,
} = await vite.ssrLoadModule('/src/lib/eventLinkRules.ts');
const { buildEventOptionsQueryKey, PER_SCOPE_LIMIT } = await vite.ssrLoadModule('/src/lib/useEventOptions.ts');
const { EventLinkDialogView } = await vite.ssrLoadModule('/src/components/governance/EventLinkModal.tsx');

const baseGate = {
  docScope: 'kb-a',
  eventId: 'evt_1',
  eventScope: 'kb-a',
  eventClosed: false,
  targetReadonly: false,
  targetReadonlyKnown: true,
  currentBoundEventId: null,
};

describe('eventLinkRules · 关联方式可选矩阵', () => {
  it('未选事件时两种方式都禁选', () => {
    const m = getLinkModeMatrix({ ...baseGate, eventScope: undefined, eventId: undefined });
    assert.equal(m.ref.enabled, false);
    assert.equal(m.member.enabled, false);
  });

  it('同库未收口且目标库可写时两种方式都可选', () => {
    const m = getLinkModeMatrix(baseGate);
    assert.equal(m.ref.enabled, true);
    assert.equal(m.member.enabled, true);
  });

  it('跨库事件只允许参考文档，关联文档禁用并说明同库限制', () => {
    const m = getLinkModeMatrix({ ...baseGate, eventScope: 'kb-b' });
    assert.equal(m.ref.enabled, true, '跨库参考文档必须可用');
    assert.equal(m.member.enabled, false, '跨库关联文档必须禁用（后端只支持同库 docs）');
    assert.match(m.member.reason, /同库/);
  });

  it('跨库参考在目标库只读状态未就绪时禁确认（防只读状态未知写 refs）', () => {
    const m = getLinkModeMatrix({ ...baseGate, eventScope: 'kb-b', targetReadonlyKnown: false });
    assert.equal(m.ref.enabled, false);
    assert.equal(m.member.enabled, false);
  });

  it('目标事件库只读时两种方式都禁选', () => {
    const m = getLinkModeMatrix({ ...baseGate, targetReadonly: true });
    assert.equal(m.ref.enabled, false);
    assert.equal(m.member.enabled, false);
    assert.match(m.ref.reason, /只读/);
  });

  it('已收口事件两种方式都禁选', () => {
    const m = getLinkModeMatrix({ ...baseGate, eventClosed: true });
    assert.equal(m.ref.enabled, false);
    assert.equal(m.member.enabled, false);
    assert.match(m.ref.reason, /已收口/);
  });

  it('文档真实来源库未解析完成时禁提交', () => {
    const m = getLinkModeMatrix({ ...baseGate, docScope: '' });
    assert.equal(m.ref.enabled, false);
    assert.equal(m.member.enabled, false);
  });

  it('当前文档已是本事件的关联文档时禁重复提交（防 REF_ALREADY_ASSOCIATED）', () => {
    const m = getLinkModeMatrix({ ...baseGate, currentBoundEventId: 'evt_1' });
    assert.equal(m.ref.enabled, false);
    assert.equal(m.member.enabled, false);
  });
});

describe('eventLinkRules · 请求载荷与回执', () => {
  it('跨库参考载荷带 sourceScope、不带 visibility；同库不带 sourceScope', () => {
    const cross = buildRefDocInput({ docScope: 'kb-a', eventScope: 'kb-b', group: 'g1', name: 'n1' });
    assert.deepEqual(cross, { sourceScope: 'kb-a', group: 'g1', name: 'n1' });
    assert.equal('visibility' in cross, false, 'refs 不得传非 stage visibility（后端会拒 REF_VISIBILITY_NOT_ALLOWED）');

    const same = buildRefDocInput({ docScope: 'kb-a', eventScope: 'kb-a', group: 'g1', name: 'n1' });
    assert.deepEqual(same, { group: 'g1', name: 'n1' });
  });

  it('根散文件 group 保持 __root__，绝不转空串（分片路径拒绝空段）', () => {
    assert.equal(buildRefDocInput({ docScope: 'a', eventScope: 'b', group: '__root__', name: 'r' }).group, '__root__');
    const m = buildMemberDocInput({ group: '__root__', name: 'r' });
    assert.deepEqual(m, { group: '__root__', name: 'r' });
    assert.equal('visibility' in m, false, '关联文档可见性走接口缺省 stage');
  });

  it('refs HTTP 200 但 added=0 时如实报跳过，不报新加入成功', () => {
    const s = formatRefLinkReceipt({ added: 1, skipped: [] });
    assert.equal(s.tone, 'success');
    assert.equal(s.autoDismiss, true);

    const skip = formatRefLinkReceipt({ added: 0, skipped: ['g/n'] });
    assert.notEqual(skip.tone, 'success', '纯跳过不能报 success 新加入');
    assert.match(skip.text, /未重复添加/);

    const empty = formatRefLinkReceipt({ added: 0, skipped: [] });
    assert.equal(empty.autoDismiss, false);
  });

  it('docs HTTP 200 但 failed 非空时必须按失败提示且常驻', () => {
    const fail = formatMemberLinkReceipt({ bound: [], skipped: [], failed: [{ error: '已属于事件 #9' }] });
    assert.equal(fail.tone, 'danger');
    assert.equal(fail.autoDismiss, false);
    assert.match(fail.text, /已属于事件 #9/);
  });

  it('docs visibilityFailed 非空时必须提示索引未摘除并常驻', () => {
    const warn = formatMemberLinkReceipt({
      bound: [{ group: 'g', name: 'n' }],
      skipped: [],
      failed: [],
      visibilityFailed: [{ group: 'g', name: 'n' }],
    });
    assert.equal(warn.tone, 'warn');
    assert.equal(warn.autoDismiss, false);
    assert.match(warn.text, /索引未能摘除/);
  });

  it('docs 纯成功回执明确告知分类与阶段语义', () => {
    const ok = formatMemberLinkReceipt({ bound: [{ group: 'g', name: 'n' }], skipped: [], failed: [] });
    assert.equal(ok.tone, 'success');
    assert.equal(ok.autoDismiss, true);
    assert.match(ok.text, /阶段/);
  });
});

describe('useEventOptions · 五元组 queryKey 隔离', () => {
  it('不同 status / limit 绝不共用 queryKey，相同参数 queryKey 稳定', () => {
    const open20 = buildEventOptionsQueryKey([], 'kb-a', '', 'open', 20);
    const all100 = buildEventOptionsQueryKey([], 'kb-a', '', 'all', PER_SCOPE_LIMIT);
    assert.notDeepEqual(open20, all100, 'open/20 与 all/100 共用 key 会与筛选面板串缓存');
    assert.deepEqual(open20, buildEventOptionsQueryKey([], 'kb-a', '', 'open', 20));
    assert.equal(open20.length, 5, 'queryKey 必须是统一五元组');
  });

  it('memberScopes 顺序不同不影响缓存键，keyword 参与缓存键', () => {
    const k1 = buildEventOptionsQueryKey(['b', 'a'], 'view-x', 'foo', 'all', 100);
    const k2 = buildEventOptionsQueryKey(['a', 'b'], 'view-x', 'foo', 'all', 100);
    const k3 = buildEventOptionsQueryKey(['a', 'b'], 'view-x', 'bar', 'all', 100);
    assert.deepEqual(k1, k2);
    assert.notDeepEqual(k2, k3);
  });

  it('useEventOptions 默认 status=\'all\' 与 limit=PER_SCOPE_LIMIT（筛选面板既有语义不变）', () => {
    const src = read('src/lib/useEventOptions.ts');
    assert.match(src, /options\.status \?\? 'all'/);
    assert.match(src, /options\.limit \?\? PER_SCOPE_LIMIT/);
    assert.match(src, /status === 'all' \? 'all' : status === 'open' \? 'open' : 'closed'/);
  });
});

describe('EventLinkDialogView · SSR 渲染契约', () => {
  const baseViewProps = {
    group: '__root__',
    docName: '根文档',
    docScope: 'kb-a',
    currentEvent: null,
    keyword: '',
    includeClosed: false,
    isFetching: false,
    pending: false,
    listEnabled: true,
    queryError: null,
    groups: [{
      scope: 'kb-b',
      options: [{ key: 'kb-b::evt_1', id: 'evt_1', shortId: 3, title: '库B同名3号', stage: '排查中', closed: false }],
    }],
    selected: { scope: 'kb-b', id: 'evt_1', shortId: 3, title: '库B同名3号', closed: false },
    mode: 'ref',
    matrix: getLinkModeMatrix({ ...baseGate, eventScope: 'kb-b' }),
    canSubmit: true,
    onKeywordChange: () => {},
    onIncludeClosedChange: () => {},
    onSelect: () => {},
    onClearSelected: () => {},
    onModeChange: () => {},
    onClose: () => {},
    onConfirm: () => {},
  };
  const renderView = (overrides = {}) => renderToStaticMarkup(
    createElement(EventLinkDialogView, { ...baseViewProps, ...overrides }),
  );

  const modeInputs = (html) => html.match(/<input[^>]*name="event-link-mode"[^>]*>/g) ?? [];
  const primaryBtn = (html) => html.match(/<button[^>]*gov-btn--primary[^>]*>/g)?.[0] ?? '';

  it('跨库选中：默认参考文档 checked、关联文档 radio disabled、固定高度 modifier 存在', () => {
    const html = renderView();
    assert.ok(html.includes('gov-cand-list--event-link'), '必须使用专用固定高度列表 modifier');
    assert.ok(html.includes('关联文档仅限事件同库文档'), '必须给出跨库不可选原因');
    assert.ok(html.includes('根目录 / 根文档'), '__root__ 展示为根目录但不影响真实 group 参数');
    const inputs = modeInputs(html);
    assert.equal(inputs.length, 2);
    assert.ok(inputs[0].includes('checked=""'), '默认关联方式必须是参考文档');
    assert.ok(!inputs[0].includes('disabled=""'), '参考文档在跨库时应可选');
    assert.ok(inputs[1].includes('disabled=""'), '跨库时关联文档 radio 必须禁用');
    assert.ok(!primaryBtn(html).includes('disabled=""'));
  });

  it('目标库只读：确认按钮禁用且显示只读原因', () => {
    const matrix = getLinkModeMatrix({ ...baseGate, targetReadonly: true });
    const html = renderView({ mode: 'member', matrix, canSubmit: false });
    assert.ok(primaryBtn(html).includes('disabled=""'), '只读目标库确认按钮必须禁用');
    assert.ok(html.includes('只读库'), '必须显示目标库只读原因');
  });

  it('已选快照与未选择空态：已选事件栏展示库名，清空按钮可用', () => {
    const withSel = renderView();
    assert.ok(withSel.includes('库：kb-b'), '已选事件栏必须带所属库消歧');
    const noSel = renderView({ selected: null, matrix: getLinkModeMatrix({ ...baseGate, eventId: undefined, eventScope: undefined }), canSubmit: false });
    assert.ok(noSel.includes('gov-cand-list--event-link'), '无已选态同样保持固定高度 modifier');
    assert.ok(primaryBtn(noSel).includes('disabled=""'), '未选事件时确认按钮必须禁用');
  });

  it('全部成员库加载失败时显示真实失败原因（role=alert），绝不落入「没有事件」假空态', () => {
    const html = renderView({
      groups: [
        { scope: 'kb-a', options: [], error: '403 FORBIDDEN_SCOPE' },
        { scope: 'kb-b', options: [], error: '500 服务异常' },
      ],
    });
    assert.ok(html.includes('role="alert"'), '全失败应渲染 role=alert 错误块');
    assert.ok(html.includes('403 FORBIDDEN_SCOPE') && html.includes('500 服务异常'), '各失败库原因必须完整透出');
    assert.ok(!html.includes('当前范围内没有可关联的未收口事件'), '全失败时不得显示无事件空态文案');
  });

  it('视图成员范围未就绪（listEnabled=false）时不显示永久「正在加载事件列表」假转圈', () => {
    const html = renderView({ listEnabled: false, pending: false, groups: [] });
    assert.ok(html.includes('正在确认事件所属范围'), '未就绪范围应显示范围确认文案');
    assert.ok(!html.includes('正在加载事件列表'), '范围未就绪且未发请求时不得显示请求加载文案');
  });

  it('当前文档已有绑定事件摘要时显示「当前已关联到事件」提示；缺省则不显示', () => {
    const withCur = renderView({ currentEvent: { id: 'evt_9', shortId: 9, title: '原事件' } });
    assert.ok(withCur.includes('当前已关联到事件 #9'), '有 event 摘要时必须提示已挂事件');
    assert.ok(!renderView({ currentEvent: null }).includes('当前已关联到事件'), '旧 daemon 不返回 event 时不显示该提示');
  });
});

describe('源码与 CSS 结构门禁', () => {
  const drawer = read('src/components/ModuleDrawer.tsx');
  const browse = read('src/pages/BrowsePage.tsx');
  const modal = read('src/components/governance/EventLinkModal.tsx');
  const css = read('src/styles/governance.css');

  it('内联态平铺仅撤下添加链接/回写 Wiki（编辑文档仍直排），关联事件按钮位于 ⋯ 左侧', () => {
    assert.ok(drawer.includes('{!inlineBarMode && editable && group && content !== null && (\n              <button\n                className={`ki-drawer__copy ki-drawer__copy--link'), '添加链接直排必须仅在非 inlineBarMode 渲染');
    assert.ok(drawer.includes('{!inlineBarMode && wikiWritebackAvailable'), '回写 Wiki 直排必须仅在非 inlineBarMode 渲染');
    assert.ok(!drawer.includes('{!inlineBarMode && editable && group && content !== null && (\n              <button\n                className="ki-drawer__copy ki-drawer__copy--edit"'), '编辑文档在宽屏内联态必须继续直排');

    const linkIdx = drawer.indexOf('ki-drawer__copy--link');
    const eventBtnIdx = drawer.indexOf('ki-drawer__copy--event-link');
    const overflowIdx = drawer.indexOf('ref={overflowRef}');
    assert.ok(linkIdx > 0 && eventBtnIdx > linkIdx && overflowIdx > eventBtnIdx, '「关联事件」必须位于平铺文档动作之后、⋯ 之前');
    assert.ok(drawer.slice(drawer.lastIndexOf('{inlineBarMode && (', eventBtnIdx), eventBtnIdx).includes('{inlineBarMode && ('), '关联事件按钮必须包在 inlineBarMode 条件内');
  });

  it('菜单内 link / wiki 在内联态去 --narrow 常驻、非内联保持 --narrow，避免窄屏出现两份', () => {
    assert.ok(drawer.includes("ki-drawer__overflow-item${inlineBarMode ? '' : ' ki-drawer__overflow-item--narrow'}"), '菜单内添加链接需按 inlineBarMode 切换 --narrow');
    assert.ok(drawer.includes("inlineBarMode ? 'ki-drawer__overflow-item' : 'ki-drawer__overflow-item ki-drawer__overflow-item--narrow'"), '菜单内回写 Wiki 需按 inlineBarMode 切换 --narrow');
  });

  it('内联态菜单顺序严格对齐确认图：link → wiki → 常驻分隔线 → 管理动作，窄屏补位在最后', () => {
    const menuIdx = drawer.indexOf('<div className="ki-drawer__overflow-menu"');
    const block = drawer.slice(menuIdx, menuIdx + 1200);
    const inlineBranchStart = block.indexOf('{inlineBarMode ? (');
    assert.ok(inlineBranchStart > 0, '菜单必须区分内联分支');
    const inlineSeg = block.slice(inlineBranchStart, block.indexOf(') : (', inlineBranchStart));
    const iLink = inlineSeg.indexOf('{overflowLinkNode}');
    const iWiki = inlineSeg.indexOf('{overflowWikiNode}');
    const iSep = inlineSeg.indexOf('role="separator"');
    const iManage = inlineSeg.indexOf('{overflowManageNodes}');
    assert.ok(iLink > 0 && iWiki > iLink && iSep > iWiki && iManage > iSep,
      `内联菜单顺序必须为 link→wiki→sep→管理动作，实测位置 ${[iLink, iWiki, iSep, iManage]}`);
    assert.ok(!inlineSeg.includes('ki-drawer__overflow-item--narrow" role="separator"') || inlineSeg.indexOf('ki-drawer__overflow-item--narrow" role="separator"') > iManage,
      '窄屏补位分隔线必须在管理动作之后，不得插在上段 link/wiki 与分隔线之间');
  });

  it('Esc 由弹窗捕获阶段接住并 stopPropagation，阅读器守卫登记 eventLinkOpen 且依赖数组完整', () => {
    assert.ok(modal.includes("window.addEventListener('keydown', onKeyDown, true)"), '弹窗必须在 window 捕获阶段监听 Esc');
    assert.ok(modal.includes('event.stopPropagation()'), '弹窗 Esc 必须阻止传播到阅读器全局链');
    const escMarker = "if (e.key !== 'Escape') return;";
    const escStart = drawer.indexOf(escMarker) + escMarker.length;
    const escEnd = drawer.indexOf('window.removeEventListener', escStart);
    const block = drawer.slice(escStart, escEnd);
    const guardLine = block.split('\n').find((l) => l.includes('if (') && l.includes('return;')) ?? '';
    assert.ok(guardLine.includes('eventLinkOpen'), '阅读器 Esc 守卫必须包含 eventLinkOpen（防关弹窗连带关阅读器）');
    assert.ok(block.indexOf('eventLinkOpen') < block.indexOf('if (overflowOpen)'), 'eventLinkOpen 守卫必须在 overflowOpen 分支之前生效');
    assert.match(drawer, /\}, \[[^\]]*eventLinkOpen[^\]]*\]\);/, 'Esc effect 依赖数组必须包含 eventLinkOpen');
  });

  it('「⋯」入口仅在菜单有动作时渲染：只读抽屉（如事件详情）不出现空菜单按钮', () => {
    assert.ok(drawer.includes('const hasOverflowActions ='), '⋯ 入口必须按是否有动作做门禁');
    assert.match(drawer, /\{hasOverflowActions && \(\s*<div className="ki-drawer__overflow"/, '⋯ 容器必须包在 hasOverflowActions 条件内');
    assert.match(drawer, /const hasOverflowActions = inlineBarMode\s*\n\s*\|\| \(editable && group && content !== null && Boolean\(onMoved \|\| \(onBlocked && !blocked\) \|\| onDeleted\)\);/,
      '非内联态仅在存在管理动作（移动/屏蔽/删除）时显示 ⋯，内联态保持常驻');
  });

  it('ModuleDrawer 新 props 可选，BrowsePage 传入 viewMembers 与 handleEventLinked 回调', () => {
    assert.ok(drawer.includes('memberScopes?: string[];'), 'memberScopes 必须可选（其它 7 个接入方不传）');
    assert.ok(drawer.includes('onEventLinked?: (info: EventLinkResultInfo) => void;'), 'onEventLinked 必须可选');
    assert.ok(browse.includes('memberScopes={viewMembers}'), 'BrowsePage 必须把 viewMembers 传给阅读器');
    assert.ok(browse.includes('onEventLinked={handleEventLinked}'), 'BrowsePage 必须传 handleEventLinked');
    assert.match(browse, /if \(info\.mode !== 'member' \|\| info\.boundCount <= 0\) return;/, '仅 docs 实际绑定成功才刷列表缓存');
  });

  it('弹窗通过 portal 挂 body，确认时先 onClose 再 onSubmit，候选查询默认 limit=20 且绑定 enabled', () => {
    assert.ok(modal.includes('createPortal(') && modal.includes('document.body'), '弹窗必须 portal 到 document.body 避免受抽屉层叠上下文影响');
    const confirmIdx = modal.indexOf('onConfirm={() => {');
    const block = modal.slice(confirmIdx, confirmIdx + 600);
    const closeIdx = block.indexOf('props.onClose();');
    const submitIdx = block.indexOf('props.onSubmit(payload);');
    assert.ok(closeIdx > 0 && submitIdx > closeIdx, '必须先关弹窗释放 1200 遮罩再发请求');
    assert.ok(modal.includes('limit: 20'), '弹窗事件候选单库上限必须为 20');
    assert.match(modal, /status: includeClosed \? 'all' : 'open'/, '默认只查 open，勾选含已收口后切 all');
    assert.match(modal, /enabled: listEnabled/, '弹窗关闭或视图成员未就绪时不得发候选请求');
  });

  it('窄容器断点已校准为实测 952px，且不再对 link/wiki 平排做重复隐藏', () => {
    const kcss = read('src/styles/ki.css');
    const idx = kcss.indexOf('@container reader-drawer (max-width: 952px)');
    assert.ok(idx > 0, '必须存在实测校准后的 952px 容器断点');
    assert.ok(!kcss.includes('@container reader-drawer (max-width: 942px)') && !kcss.includes('@container reader-drawer (max-width: 980px)'), '旧断点应已被替换');
    const block = kcss.slice(idx, kcss.indexOf('}', kcss.indexOf('min-width: 230px', idx)) + 1);
    assert.ok(!block.includes('ki-drawer__copy--link'), '内联态 link 直排已移除，952 块不再重复处理 --link');
    assert.ok(!block.includes('ki-drawer__copy--wiki'), '内联态 wiki 直排已移除，952 块不再重复处理 --wiki');
    assert.ok(block.includes('ki-drawer__copy--edit') && block.includes('ki-drawer__copy--download'), '952 块仍需收起编辑/下载');
  });

  it('固定高度只加在专用 modifier 上，不改全局 .gov-cand-list', () => {
    assert.match(css, /\.gov-cand-list--event-link\s*\{[^}]*height:\s*260px[^}]*max-height:\s*260px/);
    const globalRule = css.match(/^\.gov-cand-list\s*\{[^}]*\}/m)?.[0] ?? '';
    assert.ok(!/(?<!max-)height\s*:/.test(globalRule), '不得把固定 height 加到全局 .gov-cand-list 上');
  });
});
