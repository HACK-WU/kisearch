/**
 * events-notice.test.mjs —— 侧栏「事件」红点 + 行级未读的判据与接线
 *
 * 2026-11-25 首版（红点只看“有没有未看的分析 + 水位”）；2026-11-30 改为按条已读：
 * 进事件页不再假清，内容/分析/追问三类都按条记已读，逐条点开才熄灭。
 *
 * 分两段：
 *   ① **真值表**：直接 import `src/lib/eventsNotice.ts`（node 22 的类型擦除）跑 `hasEventNotice`，
 *      把「什么时候该亮、什么时候不该亮」钉死。判据写反会要么红点永不灭、要么该提示时不提示。
 *   ② **接线守卫**：判据对了但没接进 AppShell / 事件页没记已读，功能照样是死的，
 *      故对源码做静态断言（本项目 web 侧没有组件测试环境，沿用 `sidebar-nav-groups.test.mjs` 的写法）。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const {
  hasEventNotice, finishedAskSeenKey, isContentUnread, hasEventUnread, EVENT_NOTICE_POLL_MS,
  isNoticeSinkStatus,
  SEEN_ANALYSIS_KEY, SEEN_ASK_KEY, SEEN_SINK_KEY, SEEN_UPDATED_KEY,
  EVENTS_SEEN_AT_KEY, EVENTS_FLOOR_KEY, EVENTS_UNREAD_KEY, EVENTS_UNREAD_CHANGED_EVENT,
} = await import(pathToFileURL(path.join(webRoot, 'src/lib/eventsNotice.ts')).href);

const shellSrc = readFileSync(path.join(webRoot, 'src/layouts/AppShell.tsx'), 'utf8');
const eventsPageSrc = readFileSync(path.join(webRoot, 'src/pages/EventsPage.tsx'), 'utf8');
const cssSrc = readFileSync(path.join(webRoot, 'src/styles/ki.css'), 'utf8');
const govCssSrc = readFileSync(path.join(webRoot, 'src/styles/governance.css'), 'utf8');
const httpSrc = readFileSync(path.join(webRoot, '../src/lib/governance-http.ts'), 'utf8');
const mcpDeleteSrc = readFileSync(path.join(webRoot, '../src/lib/mcp-tools/event-delete.ts'), 'utf8');

const finished = (eventId, runId, status) => ({ eventId, runId, status });
const ask = (eventId, turnId, at = 10) => ({ eventId, turnId, at });
const sinkDone = (eventId, runId, status) => ({ eventId, runId, status });

describe('hasEventNotice 真值表', () => {
  it('三路都没有 → 不亮', () => {
    assert.equal(hasEventNotice({ maxUpdatedAt: 100, seenAt: 100, finished: [], seenAnalysis: {} }), false);
  });

  it('没有已读水位（首次打开 / 隐私模式）+ 有历史改动 → 不亮（不误报历史）', () => {
    assert.equal(hasEventNotice({ maxUpdatedAt: 9e12, seenAt: 0, finished: [], seenAnalysis: {} }), false);
    assert.equal(hasEventNotice({ maxUpdatedAt: 9e12, finished: [], seenAnalysis: {} }), false);
  });

  it('改动晚于「上次进页面时间」→ 亮（离开期间的新变化）', () => {
    assert.equal(hasEventNotice({ maxUpdatedAt: 101, seenAt: 100, finished: [], seenAnalysis: {} }), true);
  });

  it('改动等于 / 早于「上次进页面时间」→ 不亮', () => {
    assert.equal(hasEventNotice({ maxUpdatedAt: 100, seenAt: 100, finished: [], seenAnalysis: {} }), false);
    assert.equal(hasEventNotice({ maxUpdatedAt: 99, seenAt: 100, finished: [], seenAnalysis: {} }), false);
  });

  it('旧 daemon 不返回 eventsMaxUpdatedAt → 不据此点亮，但仍看分析那一路', () => {
    assert.equal(hasEventNotice({ seenAt: 100, finished: [], seenAnalysis: {} }), false);
    assert.equal(
      hasEventNotice({ seenAt: 100, finished: [finished('evt_1', 'run_1', 'ready')], seenAnalysis: {} }),
      true,
    );
  });

  it('未看的分析结论（ready / partial / failed）→ 亮', () => {
    for (const status of ['ready', 'partial', 'failed']) {
      assert.equal(
        hasEventNotice({ finished: [finished('evt_1', 'run_1', status)], seenAnalysis: {} }),
        true,
        `${status} 未看时应提示（失败也要人处理）`,
      );
    }
  });

  it('同一个 runId 已看过 → 不亮；重新分析换了 runId → 再亮', () => {
    assert.equal(
      hasEventNotice({ finished: [finished('evt_1', 'run_1', 'ready')], seenAnalysis: { evt_1: 'run_1' } }),
      false,
    );
    assert.equal(
      hasEventNotice({ finished: [finished('evt_1', 'run_2', 'ready')], seenAnalysis: { evt_1: 'run_1' } }),
      true,
    );
  });

  it('cancelled 不算动态（用户主动取消，不该留点）', () => {
    assert.equal(
      hasEventNotice({ finished: [finished('evt_1', 'run_1', 'cancelled')], seenAnalysis: {} }),
      false,
    );
  });

  it('旧记录缺 runId：按「这条看过就算」降级，否则会永久点亮', () => {
    assert.equal(hasEventNotice({ finished: [finished('evt_1', '', 'ready')], seenAnalysis: {} }), true);
    assert.equal(
      hasEventNotice({ finished: [finished('evt_1', '', 'ready')], seenAnalysis: { evt_1: 'run_x' } }),
      false,
    );
  });

  it('未看的追问 → 亮；看过同一 turn → 不亮；换 turn → 再亮', () => {
    assert.equal(hasEventNotice({ finishedAsks: [ask('evt_1', 'turn_1')], seenAsk: {} }), true);
    assert.equal(
      hasEventNotice({ finishedAsks: [ask('evt_1', 'turn_1')], seenAsk: { evt_1: 'turn_1' } }),
      false,
    );
    assert.equal(
      hasEventNotice({ finishedAsks: [ask('evt_1', 'turn_2')], seenAsk: { evt_1: 'turn_1' } }),
      true,
    );
  });

  it('失败的追问没有 turnId：用 failed:<at> 当已读键，否则永远消不掉', () => {
    assert.equal(finishedAskSeenKey({ turnId: null, at: 7 }), 'failed:7');
    assert.equal(
      hasEventNotice({ finishedAsks: [ask('evt_1', null, 7)], seenAsk: { evt_1: 'failed:7' } }),
      false,
    );
    assert.equal(
      hasEventNotice({ finishedAsks: [ask('evt_1', null, 7)], seenAsk: {} }),
      true,
    );
  });

  it('未看的沉淀（ready / failed）→ 亮；看过同一 runId → 不亮；skipped / cancelled 不算', () => {
    assert.equal(hasEventNotice({ finishedSinks: [sinkDone('evt_1', 'sink_1', 'ready')], seenSink: {} }), true);
    assert.equal(
      hasEventNotice({ finishedSinks: [sinkDone('evt_1', 'sink_1', 'ready')], seenSink: { evt_1: 'sink_1' } }),
      false,
    );
    assert.equal(hasEventNotice({ finishedSinks: [sinkDone('evt_1', 'sink_1', 'failed')], seenSink: {} }), true);
    for (const status of ['skipped', 'cancelled']) {
      assert.equal(
        hasEventNotice({ finishedSinks: [sinkDone('evt_1', 'sink_1', status)], seenSink: {} }),
        false,
        `${status} 不应点亮侧栏红点`,
      );
    }
  });

  it('内容未读数 > 0 → 亮；0 / 缺省 → 不亮（与「上次进页面时间」无关）', () => {
    assert.equal(hasEventNotice({ maxUpdatedAt: 100, seenAt: 100, unreadCount: 2 }), true);
    assert.equal(hasEventNotice({ maxUpdatedAt: 100, seenAt: 100, unreadCount: 0 }), false);
    assert.equal(hasEventNotice({ maxUpdatedAt: 100, seenAt: 100 }), false);
  });

  it('水位滞后 + 分析已看完 + 追问已看完 + 内容未读 0 → 仍亮（任一来源成立即提示）', () => {
    assert.equal(
      hasEventNotice({
        maxUpdatedAt: 200, seenAt: 100,
        finished: [finished('evt_1', 'run_1', 'ready')], seenAnalysis: { evt_1: 'run_1' },
        finishedAsks: [ask('evt_1', 'turn_1')], seenAsk: { evt_1: 'turn_1' },
        unreadCount: 0,
      }),
      true,
    );
  });
});

describe('isContentUnread / hasEventUnread（行级未读）', () => {
  it('内容未读 = updatedAt 晚于 max(已看版本, 基线)；没有基线时不判未读', () => {
    assert.equal(isContentUnread(150, 100), true, '基线之后有改动 → 未读');
    assert.equal(isContentUnread(100, 100), false, '等于基线 → 已读');
    assert.equal(isContentUnread(150, 0), false, '基线未建立 → 不判未读（不淹历史）');
    assert.equal(isContentUnread(150, 100, 200), false, '已看到更新版本 → 已读');
    assert.equal(isContentUnread(200, 100, 150), true, '比已看版本更新 → 未读');
    assert.equal(isContentUnread(undefined, 100), false, '老数据无 updatedAt → 不误报');
  });

  it('分析未读：终态 ready/partial/failed 且 runId 未看过；cancelled 不算', () => {
    const base = { updatedAt: 100, floor: 100 };
    assert.equal(hasEventUnread({ ...base, analysis: { runId: 'run_1', status: 'ready' } }), true);
    assert.equal(
      hasEventUnread({ ...base, analysis: { runId: 'run_1', status: 'ready' }, seenAnalysisRunId: 'run_1' }),
      false,
    );
    assert.equal(
      hasEventUnread({ ...base, analysis: { runId: 'run_2', status: 'ready' }, seenAnalysisRunId: 'run_1' }),
      true,
      '重新分析换了 runId → 再读',
    );
    assert.equal(hasEventUnread({ ...base, analysis: { runId: 'run_1', status: 'cancelled' } }), false);
  });

  it('追问未读：turnId / failed:<at> 未看过即未读，看过即消', () => {
    const base = { updatedAt: 100, floor: 100 };
    assert.equal(hasEventUnread({ ...base, ask: { turnId: 'turn_1', at: 1 } }), true);
    assert.equal(hasEventUnread({ ...base, ask: { turnId: 'turn_1', at: 1 }, seenAskKey: 'turn_1' }), false);
    assert.equal(hasEventUnread({ ...base, ask: { turnId: null, at: 9 } }), true);
    assert.equal(hasEventUnread({ ...base, ask: { turnId: null, at: 9 }, seenAskKey: 'failed:9' }), false);
  });

  it('沉淀未读：ready / failed 且 runId 未看过；skipped / cancelled 不算', () => {
    const base = { updatedAt: 100, floor: 100 };
    assert.equal(hasEventUnread({ ...base, sink: { runId: 'sink_1', status: 'ready' } }), true);
    assert.equal(
      hasEventUnread({ ...base, sink: { runId: 'sink_1', status: 'ready' }, seenSinkRunId: 'sink_1' }),
      false,
    );
    assert.equal(
      hasEventUnread({ ...base, sink: { runId: 'sink_2', status: 'failed' }, seenSinkRunId: 'sink_1' }),
      true,
      '重新沉淀换了 runId → 再读',
    );
    for (const status of ['skipped', 'cancelled']) {
      assert.equal(hasEventUnread({ ...base, sink: { runId: 'sink_1', status } }), false);
    }
  });

  it('四路全已读 → 行未读为 false（红点与行圆点同口径）', () => {
    assert.equal(hasEventUnread({
      updatedAt: 100, floor: 100,
      analysis: { runId: 'run_1', status: 'failed' }, seenAnalysisRunId: 'run_1',
      ask: { turnId: 'turn_1', at: 1 }, seenAskKey: 'turn_1',
      sink: { runId: 'sink_1', status: 'ready' }, seenSinkRunId: 'sink_1',
    }), false);
  });
});

describe('存储键与常量', () => {
  it('四类已读键 + 两个 scope 级时间戳 + 未读计数键各自独立', () => {
    assert.equal(SEEN_ANALYSIS_KEY, 'ki-web:analysis-seen');
    assert.equal(SEEN_ASK_KEY, 'ki-web:events:seen-ask');
    assert.equal(SEEN_SINK_KEY, 'ki-web:events:seen-sink');
    assert.equal(SEEN_UPDATED_KEY, 'ki-web:events:seen-updated');
    assert.equal(EVENTS_SEEN_AT_KEY, 'ki-web:events-seen-at');
    assert.equal(EVENTS_FLOOR_KEY, 'ki-web:events:floor');
    assert.equal(EVENTS_UNREAD_KEY, 'ki-web:events:unread');
    assert.equal(EVENTS_UNREAD_CHANGED_EVENT, 'ki-events-unread-changed');
    assert.ok(EVENT_NOTICE_POLL_MS >= 10_000, '轮询不能比 10s 更密：counts 在视图下要扫事件目录');
  });

  it('沉淀终态判据：ready / failed 才算，skipped / cancelled 不算', () => {
    assert.equal(isNoticeSinkStatus('ready'), true);
    assert.equal(isNoticeSinkStatus('failed'), true);
    assert.equal(isNoticeSinkStatus('skipped'), false);
    assert.equal(isNoticeSinkStatus('cancelled'), false);
  });
});

describe('侧栏接线（AppShell）', () => {
  it('事件红点无文字无数字，且无障碍标签说明有新动态', () => {
    assert.match(
      shellSrc,
      /item\.to === '\/governance\/events' && eventNotice/,
      '事件红点仍按自己的判据渲染',
    );
    /*
     * 2026-12-07 起「分类」也挂红点（同一种标记，不同判据），aria-label 因此从字面量
     * 改成分支表达式。这里锁两件事：事件那支的文案仍要说明"有新动态"、红点内不得出数字。
     */
    const block = shellSrc.slice(shellSrc.indexOf('ki-nav-item__notice'), shellSrc.indexOf('ki-nav-item__count'));
    assert.match(block, /item\.to === '\/governance\/events' \? '事件有新的动态'/, '事件那支的无障碍标签要说明有新动态');
    assert.ok(!/\{eventNotice\s*\?/.test(block), '红点内不得输出文字 / 计数');
    assert.ok(!/\{docsNotice\s*\?/.test(block), '分类红点同样不得输出文字 / 计数');
  });

  it('判据与轮询来自 lib，且逐条已读靠广播即时重算', () => {
    assert.ok(shellSrc.includes('hasEventNotice('), '必须走 lib 的纯函数判据，避免侧栏与列表各算一套');
    assert.ok(shellSrc.includes('EVENT_NOTICE_POLL_MS'), '轮询间隔必须用共享常量');
    assert.ok(shellSrc.includes("readEventsSeenAt(scope) || bootAtRef.current"), '无记录时用挂载时刻兜底（否则首次打开误亮）');
    assert.ok(shellSrc.includes('readSeenAnalysis()'), '已读必须现读存储：事件页写入后本组件收不到通知');
    assert.ok(shellSrc.includes('readSeenAsk()'), '追问已读也要现读');
    assert.ok(shellSrc.includes('readSeenSink()'), '沉淀已读也要现读');
    assert.ok(shellSrc.includes('readEventsUnreadCount(scope)'), '内容未读计数由事件页算好缓存');
    assert.ok(shellSrc.includes('finishedAsks: running?.finishedAsks ?? []'), '追问完成必须参与红点');
    assert.ok(shellSrc.includes('finishedSinks: running?.finishedSinks ?? []'), '沉淀完成必须参与红点');
    assert.ok(
      shellSrc.includes('window.addEventListener(EVENTS_UNREAD_CHANGED_EVENT, onReadChanged)'),
      '事件页点开一条后要即时重算（否则 30s 才灭，看起来像卡住）',
    );
  });

  it('事件页内也显示红点（不再早退隐藏）', () => {
    assert.ok(!shellSrc.includes('onEventsPage'), '事件页不应再早退隐藏红点：红点语义是“还有未读”');
    assert.ok(!shellSrc.includes('if (onEventsPage)'), '旧早退分支必须删干净');
  });

  it('useLocation 只声明一次且在计数 effect 之前', () => {
    assert.equal(shellSrc.split('useLocation()').length - 1, 1, '重复声明会让 effect 引用到不正确的作用域');
    const locAt = shellSrc.indexOf('const location = useLocation();');
    const effectAt = shellSrc.indexOf('window.setInterval(load, EVENT_NOTICE_POLL_MS)');
    assert.ok(locAt > 0 && effectAt > 0, '计数 effect 与 location 都必须存在');
    assert.ok(locAt < effectAt, 'location 必须早于两个轮询 effect 声明');
  });
});

describe('事件页接线（EventsPage）', () => {
  it('loadList 仍记录「上次进页面时间」，但不再把内容当已读', () => {
    const loadAt = eventsPageSrc.indexOf('const loadList = useCallback');
    const writeAt = eventsPageSrc.indexOf('writeEventsSeenAt(noticeKeyNow, seenMax)');
    assert.ok(loadAt > 0 && writeAt > loadAt, '「上次进页面时间」必须在 loadList 内推进（自己的写操作走后 run(fn) → loadList）');
    assert.ok(
      eventsPageSrc.includes('ensureEventsFloor(noticeKeyNow, priorVisit > 0 ? priorVisit : seenMax)'),
      '首次访问基线必须用「推进前的上次访问时间」兜底，否则升级后看不到上次访问以来的变更',
    );
    assert.ok(
      eventsPageSrc.includes('if (noticeKeyNow && seenMax > 0)'),
      'scope 级水位只对账 noticeKeyNow（B-1：单库/视图=目标库；多库具体库=顶栏库且仅当其在所选集合内；多库+顶栏命名视图=仅 viewReconcilePlan 成立时对账视图名）；聚合值不得写任何单库键（会污染顶栏 scope 的侧栏红点）',
    );
    assert.ok(
      eventsPageSrc.includes('viewReconcilePlan(topViewMembersRef.current, rangeTarget.scopes, viewCounts)'),
      '多库+顶栏命名视图：必须先取视图自身 counts 并由 viewReconcilePlan 确认「未选视图成员无事件、无截断、无 error」才允许对账',
    );
    assert.ok(
      eventsPageSrc.includes('viewReconciled: noticeViewPlan !== null,'),
      'noticeScopeKeyFor 必须收到视图对账是否成立（不成立时不动视图键）',
    );
  });

  it('内容已读按条记：seenUpdated + persistSeenUpdated，且只增不减', () => {
    assert.ok(eventsPageSrc.includes('readSeenUpdated()'), '初始化要走 lib');
    assert.ok(eventsPageSrc.includes('persistSeenUpdated(next)'), '落盘要走 lib');
    assert.ok(
      eventsPageSrc.includes('(seenUpdated[eventId] ?? 0) >= activeUpdatedAt'),
      '已读只增不减：旧版本不得覆盖新版本',
    );
  });

  it('行首圆点、提示带、全部标记已读均已接线', () => {
    assert.ok(eventsPageSrc.includes('unread.ids.has(event.id)'), '行必须按未读集合渲染圆点');
    assert.ok(eventsPageSrc.includes('className="gov-ev__unread"'), '缺少行首未读圆点');
    assert.ok(eventsPageSrc.includes('className="gov-pane__unread"'), '缺少列表上方提示带');
    assert.ok(eventsPageSrc.includes('onClick={markAllRead}'), '缺少「全部标记已读」入口');
    assert.ok(eventsPageSrc.includes('writeEventsUnreadCount(noticeScopeKey, content)'), '内容未读数必须缓存给侧栏（键=noticeScopeKey，多库只对账顶栏库自己）');
    assert.ok(eventsPageSrc.includes('notifyEventsReadChanged(noticeScopeKey)'), '写完已读必须广播');
  });

  it('点击「N 条有更新」跳到第一条未读（按显示顺序），重复点击逐条前进', () => {
    assert.ok(eventsPageSrc.includes('const nextUnreadId = useMemo('), '缺少「下一条未读」计算');
    assert.ok(eventsPageSrc.includes('onClick={goToNextUnread}'), '计数必须可点击');
    assert.ok(eventsPageSrc.includes('className="gov-pane__unread-jump"'), '计数按钮缺少样式钩子');
    assert.ok(eventsPageSrc.includes('scrollIntoView'), '跳转后必须滚动到该行');
    assert.ok(govCssSrc.includes('.gov-pane__unread-jump'), '缺少计数按钮样式');
  });

  it('分析 / 追问 / 沉淀 / 内容四类已读都在「打开该条」时写入', () => {
    assert.ok(eventsPageSrc.includes('persistSeenAnalysis(next)'), '分析已读未落盘');
    assert.ok(eventsPageSrc.includes('persistSeenAsk(next)'), '追问已读未落盘');
    assert.ok(eventsPageSrc.includes('persistSeenSink(next)'), '沉淀已读未落盘');
    assert.ok(!/const SEEN_ASK_KEY\s*=/.test(eventsPageSrc), '键必须留在 lib，两处各定义一份会分叉');
    assert.ok(!/const SEEN_SINK_KEY\s*=/.test(eventsPageSrc), '沉淀键也必须留在 lib');
  });

  it('沉淀活动态 / 终态都来自同一次 /events/running 轮询', () => {
    assert.ok(eventsPageSrc.includes('setSinkIds(new Set(res.sinkIds ?? []))'), '运行中未接线');
    assert.ok(eventsPageSrc.includes('for (const f of res.finishedSinks ?? [])'), '终态未接线');
    assert.ok(eventsPageSrc.includes('isNoticeSinkStatus(sinkDone.status)'), 'skipped 不得显示为已沉淀');
  });
});

describe('样式与后端字段', () => {
  it('侧栏红点用 danger 语义（区分「AI 对话生成中」的 primary 点）', () => {
    const rule = cssSrc.match(/\.ki-nav-item__notice \{[^}]*\}/)?.[0] ?? '';
    assert.notEqual(rule, '', 'ki.css 缺少 .ki-nav-item__notice 规则');
    assert.match(rule, /var\(--ki-color-danger\)/, '红点必须用 danger：primary 点已被「生成中」占用');
    assert.match(rule, /border-radius: 50%/, '必须是圆点');
  });

  it('窄轨（≤959px）有覆盖：点必须脱离 flex 流，不能挤偏图标', () => {
    const mediaAt = cssSrc.indexOf('@media (max-width: 959px)');
    assert.ok(mediaAt > 0);
    const narrow = cssSrc.slice(mediaAt);
    assert.match(
      narrow,
      /\.ki-nav-item__notice,\s*\.ki-nav-item__running \{[^}]*position: absolute/,
      '窄轨 gap:0 + justify-content:center 下，行内点会把图标推偏（实测 26.5 → 23），必须绝对定位',
    );
    assert.ok(
      narrow.includes('.ki-nav-item { position: relative; }'),
      '绝对定位需要 .ki-nav-item 作为定位上下文',
    );
    assert.ok(
      !/\.ki-nav-item__notice \{ margin-left: 0; margin-right: 0; \}/.test(narrow),
      '旧的 margin 归零方案会让点仍占 flex 流位（图标错位），不得回退',
    );
  });

  it('行圆点与提示带样式存在，且沿用 danger 语义', () => {
    const rowDot = govCssSrc.match(/\.gov-ev__unread \{[^}]*\}/)?.[0] ?? '';
    assert.notEqual(rowDot, '', 'governance.css 缺少 .gov-ev__unread 规则');
    assert.match(rowDot, /var\(--ki-color-danger\)/, '行圆点必须用 danger');
    assert.match(rowDot, /border-radius: 50%/, '必须是圆点');
    assert.ok(govCssSrc.includes('.gov-pane__unread {'), '缺少列表上方提示带样式');
    assert.ok(govCssSrc.includes('.gov-pane__unread-action'), '缺少「全部标记已读」文字按钮样式');
  });

  it('后端两个分支都下发 eventsMaxUpdatedAt（视图取 max 不是 sum）', () => {
    assert.ok(httpSrc.includes('function maxUpdatedAt('), '两个分支必须共用 helper，各写一份算法迟早算得不一样');
    assert.match(
      httpSrc,
      /eventsMaxUpdatedAt: maxUpdatedAt\(events\),/,
      '单库与视图的 row 都要带上该字段',
    );
    assert.ok(
      httpSrc.includes('sum.eventsMaxUpdatedAt = Math.max(sum.eventsMaxUpdatedAt, row.eventsMaxUpdatedAt)'),
      '视图必须取 max',
    );
    assert.ok(!httpSrc.includes('sum.eventsMaxUpdatedAt +='), '视图不得求和（求和后无法与时间点比较，红点永不灭）');
  });
});

/**
 * 红点的死穴是「亮起来之后没有路可清」：一旦出现这种状态，用户只能重启 daemon，
 * 那就不是提醒而是骚扰了。这两条守的是两条清零路。
 */
describe('红点必须可清（防常亮）', () => {
  it('删除事件时清掉进程内「已结束分析」登记（否则点不进任何地方）', () => {
    /*
     * 2026-12-08：DELETE 分支新增 `dryRun` 预览出口（REQ-20261207-001），
     * 两者之间多了注释与预览分支 —— 原来固定 400 字符的窗口必然失效。
     * 这里改为锁「删 → 先判 dryRun（预览不清登记）→ 真删后才 forget」的结构。
     */
    assert.match(
      httpSrc,
      /const outcome = await deleteEvent\([\s\S]{0,600}?outcome\.dryRun === true[\s\S]{0,600}?forgetFinishedAnalysis\(scope, id\);/,
      'DELETE 事件分支必须 forgetFinishedAnalysis：事件没了，红点却还认这份「没看过的结论」',
    );
  });

  it('删除事件同时清掉分析与追问登记（HTTP + MCP 两条删除路径）', () => {
    assert.match(
      httpSrc,
      /forgetFinishedAnalysis\(scope, id\);[\s\S]{0,200}?forgetFinishedAskForEvent\(scope, id\);/,
      'HTTP DELETE 必须同时清追问：红点会把它算成“没看过的追问”，而事件已不存在',
    );
    assert.ok(
      mcpDeleteSrc.includes('forgetFinishedAnalysis(args.scope, outcome.event.id)'),
      'MCP 删除也要清分析登记（此前只有 HTTP 清，靠 MCP 删的事件会留下常亮红点）',
    );
    assert.ok(
      mcpDeleteSrc.includes('forgetFinishedAskForEvent(args.scope, outcome.event.id)'),
      'MCP 删除也要清追问登记',
    );
  });

  it('存储不可用时整只红点关掉（已读记不住 = 永远清不掉）', () => {
    assert.ok(
      shellSrc.includes('if (!isStorageAvailable())'),
      '隐私模式 / 禁用存储下必须在 tick 里直接熄灭，否则「未看分析」永久成立',
    );
    assert.ok(
      shellSrc.includes('isStorageAvailable, ') || shellSrc.includes('isStorageAvailable,'),
      'AppShell 必须从 lib 引入该探测',
    );
    assert.ok(eventsPageSrc.includes('isStorageAvailable()'), '事件页的行标记也必须走同一探测');
  });

  it('失败成员清单也做相等守卫，避免 30s 无谓重渲染', () => {
    assert.match(
      shellSrc,
      /prev\.length === failed\.length && prev\.every\(\(s, i\) => s === failed\[i\]\)/,
      '`map()` 每次都是新数组，不守卫就等于「值没变也 setState」',
    );
  });
});
