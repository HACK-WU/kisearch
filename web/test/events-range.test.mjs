/**
 * events-range.test.mjs —— 事件页「展示范围」派生与接线（2026-12-15）
 *
 * 运行：cd web && npm run test
 *
 * 锁住的不变量：
 *   1) follow → 原样跟随顶栏（命名视图仍是 single，不分组）；
 *   2) all / custom → 只选具体库；顶栏具体库若在集合内强制排首位；顶栏是视图不插视图组；
 *   3) custom 与可访问列表取交集，全失效退回跟随；
 *   4) scope 级缓存只对账「目标库/顶栏库自己」（noticeScopeKey），聚合值不写任何单库键；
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
  deriveEventsRangeTarget,
  eventsRangeBadge,
  eventsRangeKey,
  readEventsRange,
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

  it('多库读请求传 requestScope；scope 级缓存只对账目标库/顶栏库自己（B-1）', () => {
    assert.match(page, /listEvents\(requestScope,/);
    assert.match(page, /const scopeHint = eventsRef\.current\.find\(\(e\) => e\.id === id\)\?\.scope;/);
    assert.match(page, /getEventDetail\(scopeHint \?\? requestScope, id\)/);
    assert.match(page, /getEventAnalysis\(eventScope, activeId\)/);
    assert.match(page, /const cacheScope: string \| null = rangeTarget\.kind === 'multi' \? null : rangeTarget\.scope/);
    // 红点对账键：多库时=顶栏库（仅当它在所选集合内），单库/视图=目标 scope
    assert.match(page, /const noticeScopeKey: string \| null = rangeTarget\.kind === 'multi'/);
    assert.match(page, /if \(noticeScopeKey && seenMax > 0\)/);
    // 多库水位只取顶栏库自己的 buckets 行，绝不用聚合 max
    assert.match(page, /b\.scope === topScope\)\?\.eventsMaxUpdatedAt/);
    assert.match(page, /if \(noticeScopeKey\) \{\s*writeEventsUnreadCount\(noticeScopeKey, 0\)/);
    assert.match(page, /scopeFloors/);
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
