/**
 * events-range.test.mjs —— 事件页「展示范围」派生与接线（2026-12-15）
 *
 * 运行：cd web && npm run test
 *
 * 锁住的不变量：
 *   1) follow → 原样跟随顶栏（命名视图仍是 single，不分组）；
 *   2) all / custom → 只选具体库；顶栏具体库若在集合内强制排首位；顶栏是视图不插视图组；
 *   3) custom 与可访问列表取交集，全失效退回跟随；
 *   4) scope 级缓存只对账「目标库 / 顶栏库 / 顶栏命名视图自己」（noticeScopeKey），聚合值不写任何单库键；
 *   5) 多库类型筛选按类型名（typeName），新建事件 / 类型写操作落 singleWriteScope。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const {
  accessibleViewMembers,
  countViewContentUnread,
  deriveEventsRangeTarget,
  eventsRangeBadge,
  eventsRangeKey,
  noticeScopeKeyFor,
  readEventsRange,
  viewReconcilePlan,
  viewRowFloor,
  writeEventsRange,
  EVENTS_RANGE_STORAGE_KEY,
} = await vite.ssrLoadModule('/src/lib/eventsRange.ts');
after(async () => vite.close());

const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');
const page = read('src/pages/EventsPage.tsx');
const picker = read('src/components/ScopeRangePicker.tsx');
const css = read('src/styles/governance.css');

const SCOPES = ['default', 'team-docs', 'wiki', 'archive'];

describe('① 目标派生 deriveEventsRangeTarget', () => {
  it('follow：原样跟随顶栏（含命名视图），单目标不分组', () => {
    assert.deepEqual(
      deriveEventsRangeTarget({ range: { mode: 'follow' }, topScope: 'my-view', topIsView: true, concreteScopes: SCOPES }),
      { kind: 'single', scope: 'my-view', grouped: false },
    );
  });

  it('all：全部可访问具体库；顶栏具体库排首位', () => {
    assert.deepEqual(
      deriveEventsRangeTarget({ range: { mode: 'all' }, topScope: 'wiki', topIsView: false, concreteScopes: SCOPES }),
      { kind: 'multi', scopes: ['wiki', 'default', 'team-docs', 'archive'], grouped: true },
    );
  });

  it('all：顶栏是视图时不插视图组、不强制排位', () => {
    assert.deepEqual(
      deriveEventsRangeTarget({ range: { mode: 'all' }, topScope: 'my-view', topIsView: true, concreteScopes: SCOPES }),
      { kind: 'multi', scopes: SCOPES, grouped: true },
    );
  });

  it('custom：与可访问列表取交集；含顶栏具体库时排首位；单库退化为 single', () => {
    assert.deepEqual(
      deriveEventsRangeTarget({
        range: { mode: 'custom', scopes: ['team-docs', 'wiki'] },
        topScope: 'default', topIsView: false, concreteScopes: SCOPES,
      }),
      { kind: 'multi', scopes: ['team-docs', 'wiki'], grouped: true },
    );
    assert.deepEqual(
      deriveEventsRangeTarget({
        range: { mode: 'custom', scopes: ['wiki', 'default', 'gone'] },
        topScope: 'default', topIsView: false, concreteScopes: SCOPES,
      }),
      { kind: 'multi', scopes: ['default', 'wiki'], grouped: true },
    );
    assert.deepEqual(
      deriveEventsRangeTarget({
        range: { mode: 'custom', scopes: ['team-docs', 'gone'] },
        topScope: 'default', topIsView: false, concreteScopes: SCOPES,
      }),
      { kind: 'single', scope: 'team-docs', grouped: false },
    );
  });

  it('custom 全失效 / 可访问列表为空：退回跟随顶栏；列表为空时保留原始选择等后端校验', () => {
    assert.deepEqual(
      deriveEventsRangeTarget({
        range: { mode: 'custom', scopes: ['gone'] },
        topScope: 'default', topIsView: false, concreteScopes: SCOPES,
      }),
      { kind: 'single', scope: 'default', grouped: false },
    );
    assert.deepEqual(
      deriveEventsRangeTarget({
        range: { mode: 'custom', scopes: ['team-docs', 'wiki'] },
        topScope: 'default', topIsView: false, concreteScopes: [],
      }),
      { kind: 'multi', scopes: ['team-docs', 'wiki'], grouped: true },
    );
    assert.deepEqual(
      deriveEventsRangeTarget({ range: { mode: 'all' }, topScope: 'default', topIsView: false, concreteScopes: [] }),
      { kind: 'single', scope: 'default', grouped: false },
    );
  });

  it('eventsRangeKey / 徽标文案', () => {
    assert.equal(eventsRangeKey({ kind: 'single', scope: 'default', grouped: false }), 'default');
    assert.equal(
      eventsRangeKey({ kind: 'multi', scopes: ['default', 'wiki'], grouped: true }),
      'multi:default,wiki',
    );
    const all = eventsRangeBadge(
      { mode: 'all' }, { kind: 'multi', scopes: SCOPES, grouped: true }, 'default', 4,
    );
    assert.equal(all.text, '全部 4 个库');
    const custom = eventsRangeBadge(
      { mode: 'custom', scopes: ['default', 'wiki'] },
      { kind: 'multi', scopes: ['default', 'wiki'], grouped: true }, 'default', 4,
    );
    assert.equal(custom.text, '2 个库');
    assert.match(custom.title, /default、wiki/);
  });
});

describe('①.5 顶栏命名视图的多库红点对账（B-1 修复 2026-12-18）', () => {
  const VIEW_MEMBERS = ['kisearch-memory', 'kisearch-xperts', 'gone-member'];

  it('accessibleViewMembers：只保留可访问的具体库，缺失成员不参与，重复名去重', () => {
    assert.deepEqual(
      accessibleViewMembers(VIEW_MEMBERS, ['kisearch-memory', 'kisearch-xperts', 'kisearch']),
      ['kisearch-memory', 'kisearch-xperts'],
    );
    assert.deepEqual(
      accessibleViewMembers(['a', 'a', 'b'], ['a', 'b']),
      ['a', 'b'],
      '视图 members 允许重复（--members a,a）→ 去重',
    );
    assert.deepEqual(accessibleViewMembers([], ['a']), []);
    assert.deepEqual(accessibleViewMembers(null, ['a']), []);
  });

  it('viewReconcilePlan：未选视图成员有事件 / 截断 / error / 缺 buckets → null（不对账，宁可不灭不误灭）', () => {
    const members = ['kisearch-memory', 'kisearch-xperts'];
    const allClean = {
      eventsMaxUpdatedAt: 2000,
      buckets: [
        { scope: 'kisearch-memory', eventsMaxUpdatedAt: 2000, eventsOpen: 68, eventsClosed: 57 },
        { scope: 'kisearch-xperts', eventsMaxUpdatedAt: 0, eventsOpen: 0, eventsClosed: 0 },
      ],
    };
    // 截图场景：多选 [kisearch-memory, kisearch]，未选成员 kisearch-xperts 无事件 → 可对账
    assert.deepEqual(
      viewReconcilePlan(members, ['kisearch-memory', 'kisearch'], allClean),
      { seenMax: 2000, members: ['kisearch-memory'] },
      '未选视图成员无事件且 counts 完整 → 按视图聚合 max 对账',
    );
    // 未选成员有事件（更新过）→ 不能把视图水位推到 2000（会误灭）
    assert.equal(
      viewReconcilePlan(members, ['kisearch-memory', 'kisearch'], {
        eventsMaxUpdatedAt: 3000,
        buckets: [
          { scope: 'kisearch-memory', eventsMaxUpdatedAt: 2000, eventsOpen: 1, eventsClosed: 0 },
          { scope: 'kisearch-xperts', eventsMaxUpdatedAt: 3000, eventsOpen: 1, eventsClosed: 0 },
        ],
      }),
      null,
      '未选成员有新动态 → 不对账，红点照常亮',
    );
    // 未选成员有未收口事件（即便时间戳为 0）→ 不对账
    assert.equal(
      viewReconcilePlan(members, ['kisearch-memory'], {
        eventsMaxUpdatedAt: 2000,
        buckets: [
          { scope: 'kisearch-memory', eventsMaxUpdatedAt: 2000 },
          { scope: 'kisearch-xperts', eventsMaxUpdatedAt: 0, eventsOpen: 3, eventsClosed: 0 },
        ],
      }),
      null,
      '未选成员有未收口事件 → 不对账',
    );
    // 未选成员 buckets 有 error → 不对账
    assert.equal(
      viewReconcilePlan(members, ['kisearch-memory'], {
        eventsMaxUpdatedAt: 2000,
        buckets: [
          { scope: 'kisearch-memory', eventsMaxUpdatedAt: 2000 },
          { scope: 'kisearch-xperts', error: 'boom' },
        ],
      }),
      null,
      '未选成员读取失败 → 无法确认其无事件 → 不对账',
    );
    // 截断 / skipped → 聚合口径不完整 → 不对账
    assert.equal(viewReconcilePlan(members, ['kisearch-memory'], { ...allClean, truncated: true }), null);
    assert.equal(viewReconcilePlan(members, ['kisearch-memory'], { ...allClean, skipped: [{ scope: 'x', reason: 'r' }] }), null);
    // 无成员被选中 / buckets 缺失 / 聚合 max 缺失或 0 / viewMembers 空 → null
    assert.equal(viewReconcilePlan(members, ['kisearch'], allClean), null);
    assert.equal(viewReconcilePlan(members, ['kisearch-memory'], null), null);
    assert.equal(viewReconcilePlan(members, ['kisearch-memory'], { eventsMaxUpdatedAt: 0, buckets: allClean.buckets }), null);
    assert.equal(viewReconcilePlan([], ['kisearch-memory'], allClean), null);
    // 全选视图成员 → 可对账且成员为全部
    assert.deepEqual(
      viewReconcilePlan(members, ['kisearch-memory', 'kisearch-xperts'], allClean),
      { seenMax: 2000, members: ['kisearch-memory', 'kisearch-xperts'] },
    );
  });

  it('viewRowFloor / countViewContentUnread：成员库 floor=0 时兜到视图 floor，不得把未读数误写成 0', () => {
    assert.equal(viewRowFloor(1000, 0), 1000, '只用过视图的用户：成员 floor=0 → 用视图 floor');
    assert.equal(viewRowFloor(1000, 1500), 1500, '单库看过该库 → 成员 floor 更大 → 取较大值');
    assert.equal(viewRowFloor(0, 0), 0);
    const events = [
      { id: 'e1', scope: 'm1', updatedAt: 1500 },
      { id: 'e2', scope: 'm1', updatedAt: 900 },
      { id: 'e3', scope: 'other', updatedAt: 5000 },
    ];
    const memberSet = new Set(['m1']);
    const isUnread = (updatedAt, floor, seen) => {
      const base = floor > 0 ? floor : 0;
      if (base <= 0) return false;
      const s = typeof seen === 'number' && seen > 0 ? seen : base;
      return updatedAt > s;
    };
    assert.equal(
      countViewContentUnread(events, memberSet, 1000, new Map([['m1', 0]]), {}, isUnread),
      1,
      '成员 floor=0 时用视图 floor=1000：e1(1500) 未读、e2(900) 已读',
    );
    assert.equal(
      countViewContentUnread(events, memberSet, 1000, new Map([['m1', 1600]]), {}, isUnread),
      0,
      '成员 floor 更大（单库看过 m1 到 1600）→ 两条都已读',
    );
  });

  it('noticeScopeKeyFor：单库/视图=目标；多库具体库在集合内=该库；多库视图须 viewReconciled 才=视图名', () => {
    assert.equal(
      noticeScopeKeyFor({ multi: false, targetScope: 'kisearch-docs', pickedScopes: [], topScope: 'kisearch-docs', topIsView: true, viewReconciled: false }),
      'kisearch-docs',
    );
    assert.equal(
      noticeScopeKeyFor({ multi: true, targetScope: null, pickedScopes: ['default', 'wiki'], topScope: 'default', topIsView: false }),
      'default',
    );
    assert.equal(
      noticeScopeKeyFor({ multi: true, targetScope: null, pickedScopes: ['wiki', 'archive'], topScope: 'default', topIsView: false }),
      null,
    );
    assert.equal(
      noticeScopeKeyFor({ multi: true, targetScope: null, pickedScopes: ['kisearch-memory', 'kisearch'], topScope: 'kisearch-docs', topIsView: true, viewReconciled: true }),
      'kisearch-docs',
      '多库 + 视图 count 对账成立 → 视图名',
    );
    assert.equal(
      noticeScopeKeyFor({ multi: true, targetScope: null, pickedScopes: ['kisearch-memory', 'kisearch'], topScope: 'kisearch-docs', topIsView: true, viewReconciled: false }),
      null,
      '多库 + 视图 count 对账不成立（未选成员有事件 / 未加载完）→ 不动视图键',
    );
  });
});

describe('② EventsPage 接线守卫', () => {
  it('页头接入 ScopeRangePicker；多库按库分组、顶栏 scope 恒显示', () => {
    assert.match(page, /<ScopeRangePicker[\s\S]{0,420}?onChange=\{handleRangeChange\}/);
    assert.match(page, /className="gov-scopehead"/);
    assert.match(page, /className="gov-scopegroup"/);
    assert.match(page, /const forcedTop = !topIsView && rangeTarget\.scopes\.includes\(topScope\) \? topScope : null/);
    assert.match(page, /当前筛选下暂无事件/);
  });

  it('多库类型筛选走 typeName；单库/视图仍走 type', () => {
    assert.match(page, /isGrouped \? \{ typeName: typeFilter \} : \{ type: typeFilter \}/);
    assert.match(page, /多库分组下的类型筛选选项：按类型名去重/);
  });

  it('多库读请求传 requestScope；scope 级缓存只对账目标库/顶栏库/顶栏视图（B-1）', () => {
    assert.match(page, /listEvents\(requestScope,/);
    assert.match(page, /const scopeHint = eventsRef\.current\.find\(\(e\) => e\.id === id\)\?\.scope;/);
    assert.match(page, /getEventDetail\(scopeHint \?\? requestScope, id\)/);
    assert.match(page, /getEventAnalysis\(eventScope, activeId\)/);
    assert.match(page, /const cacheScope: string \| null = rangeTarget\.kind === 'multi' \? null : rangeTarget\.scope/);
    // 红点对账键走纯函数（单库/视图=目标；多库具体库在集合内=该库；多库+视图须 viewReconciled）
    assert.match(page, /const noticeScopeKey: string \| null = noticeScopeKeyFor\(\{/);
    assert.match(page, /viewReconciled: noticeViewPlan !== null,/);
    assert.match(page, /if \(noticeKeyNow && seenMax > 0\)/);
    // 多库水位：具体库取顶栏库自己的 buckets 行；顶栏视图取 viewReconcilePlan 的聚合 max（绝不用多库聚合）
    assert.match(page, /b\.scope === topScope\)\?\.eventsMaxUpdatedAt/);
    assert.match(page, /const planNow: ViewReconcilePlan \| null = noticeViewCandidate/);
    assert.match(page, /viewReconcilePlan\(topViewMembersRef\.current, rangeTarget\.scopes, viewCounts\)/);
    assert.match(page, /getGovernanceCounts\(topScope\)\.catch\(\(\) => null\)/);
    assert.match(page, /planNow\s*\n\s*\? planNow\.seenMax/);
    assert.match(page, /const noticeMemberSet = useMemo<Set<string> \| null>\(/);
    assert.match(page, /countViewContentUnread\(events, noticeMemberSet, fl, scopeFloors, seenUpdated, isContentUnread\)/);
    assert.match(page, /if \(noticeScopeKey\) \{\s*writeEventsUnreadCount\(noticeScopeKey, 0\)/);
    assert.match(page, /scopeFloors/);
    // B-2：多库集合不变时切换顶栏 scope（视图 ↔ 成员库）也要重跑水位对账 → 这些必须在 loadList 依赖里
    const m = page.match(/const loadList = useCallback\(async \(\) => \{[\s\S]*?\}, \[([^\]]*)\]\);/);
    assert.ok(m, '未能定位 loadList 的依赖数组');
    const deps = m[1]
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const dep of ['noticeViewCandidate', 'topScope', 'topIsView', 'topViewMembersKey']) {
      assert.ok(deps.includes(dep), `loadList 依赖应包含 ${dep}，实际=${deps.join(',')}`);
    }
  });

  it('新建事件 / 类型写操作落 singleWriteScope，聚合下禁用', () => {
    assert.match(page, /const singleWriteScope: string \| null =/);
    assert.match(page, /const libWriteBlocked = !canWrite \|\| isViewScope \|\| isGrouped/);
    assert.match(page, /const res = await createEvent\(targetScope,/);
    assert.match(page, /const res = await updateEventType\(singleWriteScope, latest\.id/);
    assert.match(page, /event-types\/\$\{encodeURIComponent\(target\.id\)\}\?scope=\$\{encodeURIComponent\(targetScope\)\}/);
  });

  it('分组模式下不再逐行重复库名；详情类型按 scope+id 解析', () => {
    assert.match(page, /types\.find\(\(x\) => x\.scope === event\.scope && x\.id === event\.typeId\)/);
    assert.match(page, /types\.find\(\(t\) => t\.scope === active\.scope && t\.id === active\.typeId\)/);
  });

  it('ScopeRangePicker：至少保留 1 个库 + fixed 浮层 + 未收口数', () => {
    assert.match(picker, /至少保留 1 个知识库/);
    assert.match(picker, /position/); // 样式在 css
    assert.match(css, /\.gov-range-panel \{\s*position: fixed;/);
    assert.match(picker, /未收口 \{openCount\}/);
  });

  it('触发按钮显示当前选择（刷新后也能看出选的是哪个范围）', () => {
    assert.match(picker, /展示范围：\{summary\}/);
    assert.match(page, /summary=\{rangeBadge\.text\}/);
    assert.match(css, /\.gov-range-trigger__text \{/);
  });

  it('多库不再展示「未参与 / 截断 / hasMore」说明，只保留失败库提示', () => {
    assert.match(
      page,
      /isGrouped\s*\?\s*\(viewMeta\.failed\.length > 0 \? govFailedNotice\(viewMeta\.failed\) : ''\)/,
    );
    assert.match(page, /未参与：\$\{viewMeta\.skipped/); // 单库/命名视图仍保留原提示
  });

  it('分组初始只展开第 1 个；展开只折叠下方、上方不动；展开区限高（方案 A）', () => {
    assert.match(page, /setExpandedGroups\(new Set\(\[groupedEvents\[0\]\.scope\]\)\)/);
    assert.match(page, /for \(const s of order\.slice\(idx \+ 1\)\) next\.delete\(s\)/);
    assert.match(page, /const reserve = Math\.min\(3, Math\.max\(0, groupedEvents\.length - 1\)\)/);
    assert.match(page, /--gov-scope-body-max/);
    assert.match(css, /\.gov-scopegroup__body \{[^}]*max-height: var\(--gov-scope-body-max, none\);[^}]*overflow-y: auto;/);
  });

  it('eventScope 优先取当前列表行所属库（切跨库事件时不沿用旧详情 scope）', () => {
    assert.match(page, /const activeRowScope = activeId\s*\n\s*\? eventsRef\.current\.find\(\(e\) => e\.id === activeId\)\?\.scope/);
    assert.match(page, /const matchedDetail = detail && \(!activeId \|\| detail\.event\.id === activeId\) \? detail : null/);
    assert.match(page, /const eventScope = activeRowScope\s*\n\s*\?\? matchedDetail\?\.event\?\.scope/);
  });
});

describe('③ 范围持久化 readEventsRange / writeEventsRange', () => {
  function memoryStore(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
      map,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(k, v); },
    };
  }

  it('follow / all / custom 写入后可原样读回', () => {
    const store = memoryStore();
    writeEventsRange({ mode: 'all' }, store);
    assert.deepEqual(readEventsRange(store), { mode: 'all' });
    assert.ok(store.map.has(EVENTS_RANGE_STORAGE_KEY));

    writeEventsRange({ mode: 'custom', scopes: ['team-docs', 'wiki'] }, store);
    assert.deepEqual(readEventsRange(store), { mode: 'custom', scopes: ['team-docs', 'wiki'] });

    writeEventsRange({ mode: 'follow' }, store);
    assert.deepEqual(readEventsRange(store), { mode: 'follow' });
  });

  it('脏数据 / 空自定义选择 → null；无存储 / 写入抛错不抛异常', () => {
    assert.equal(readEventsRange(memoryStore({ [EVENTS_RANGE_STORAGE_KEY]: 'not-json' })), null);
    assert.equal(readEventsRange(memoryStore({ [EVENTS_RANGE_STORAGE_KEY]: '{"mode":"custom","scopes":[]}' })), null);
    assert.equal(readEventsRange(memoryStore({ [EVENTS_RANGE_STORAGE_KEY]: '{"mode":"weird"}' })), null);
    assert.equal(readEventsRange(null), null);
    assert.doesNotThrow(() => writeEventsRange({ mode: 'all' }, null));
    const boom = { getItem() { throw new Error('boom'); }, setItem() { throw new Error('boom'); } };
    assert.equal(readEventsRange(boom), null);
    assert.doesNotThrow(() => writeEventsRange({ mode: 'all' }, boom));
  });

  it('EventsPage：初始化读持久化范围，切换时写回', () => {
    assert.match(page, /useState<EventsScopeRange>\(\(\) => readEventsRange\(\) \?\? \{ mode: 'follow' \}\)/);
    assert.match(page, /writeEventsRange\(next\)/);
  });
});
