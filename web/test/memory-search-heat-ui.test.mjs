/**
 * memory-search-heat-ui.test.mjs —— 记忆冷热 + 搜索来源分区 前端契约（REQ-20261225-003）
 *
 * 锁：
 *  ① memoryModel：MemoryListView.heat 可选、filterMemoryList 支持 heatFilter（精确匹配，unused 参与）；
 *  ② HeatLegend：新增 showScopeSelect（默认 true 保持浏览页），记忆页传 false；
 *  ③ 记忆页：冷热过滤行（HeatLegend）+ 标题前徽标（ki-heat-<heat>，unused 不渲染）+ 筛选 chips 含「冷热 = X」+ 空态判定含 heatFilter；
 *  ④ 搜索页：来源分段（全部/wiki/记忆）→ kiSearch 传 source；记忆分区只渲染 title/anchor/content（无 keywords）；
 *  ⑤ mcpClient：kiSearch 支持 source / memory_limit，SearchResult 有 memories/memoryTotal。
 *
 * 运行：cd web && node --test test/memory-search-heat-ui.test.mjs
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
const mod = await vite.ssrLoadModule('/src/lib/memoryModel.ts');
after(async () => { await vite.close(); });

const read = (p) => fs.readFileSync(path.join(webRoot, p), 'utf-8');
const memoryPage = read('src/pages/MemoryPage.tsx');
const searchPage = read('src/pages/SearchPage.tsx');
const legend = read('src/components/HeatLegend.tsx');
const mcpClient = read('src/api/mcpClient.ts');

const NOW = 1_700_000_000_000;
const item = (id, heat) => ({
  id, title: id, anchor: 'A', content: 'c', keywords: [],
  associations: [], unresolved: 0, associationTotal: 0,
  createdAt: NOW - 1000, updatedAt: NOW, scope: 's', source: 'Web', history: [],
  ...(heat !== undefined ? { heat } : {}),
});

describe('① memoryModel：冷热字段与筛选', () => {
  const list = [item('em', 'emerging'), item('hot', 'hot'), item('warm', 'warm'), item('cold', 'cold'), item('none', undefined)];
  const f = (heatFilter) => ({
    tab: 'all', anchor: '', query: '', unresolvedOnly: false, windowKey: 'all', now: NOW, heatFilter,
  });

  it('不传 heatFilter → 全部返回', () => {
    assert.equal(mod.filterMemoryList(list, f(undefined)).length, 5);
  });

  it('各档位精确匹配（热 不含 新兴热）', () => {
    assert.deepEqual(mod.filterMemoryList(list, f('hot')).map((m) => m.id), ['hot']);
    assert.deepEqual(mod.filterMemoryList(list, f('emerging')).map((m) => m.id), ['em']);
    assert.deepEqual(mod.filterMemoryList(list, f('warm')).map((m) => m.id), ['warm']);
    assert.deepEqual(mod.filterMemoryList(list, f('cold')).map((m) => m.id), ['cold']);
  });

  it('无 heat 字段按 unused 处理（仍可被「无调用」筛出）', () => {
    assert.deepEqual(mod.filterMemoryList(list, f('unused')).map((m) => m.id), ['none']);
  });
});

describe('② HeatLegend：范围切换可隐藏（默认保持浏览页行为）', () => {
  it('showScopeSelect 默认 true，为 false 时不渲染 HeatScopeSelect', () => {
    assert.match(legend, /showScopeSelect = true/);
    assert.match(legend, /\{showScopeSelect \? <HeatScopeSelect/);
  });
});

describe('③ 记忆页：冷热过滤行 + 徽标 + 筛选联动', () => {
  it('冷热过滤与搜索栏同一行渲染 HeatLegend（隐藏范围切换），位于右操作组之前', () => {
    assert.match(memoryPage, /<HeatLegend[\s\S]{0,200}showScopeSelect=\{false\}/);
    assert.match(memoryPage, /className="mem-heat-row"/);
    const iHeat = memoryPage.indexOf('className="mem-heat-row"');
    const iRight = memoryPage.indexOf('className="mem-toolbar-right"');
    assert.ok(iHeat > 0 && iRight > iHeat, '冷热行应位于搜索栏内、右操作组之前（同一行）');
  });

  it('混合正常态不再常驻「混合检索 · 内置标签限定」提示（降级提示保留）', () => {
    assert.doesNotMatch(memoryPage, /混合检索 · 内置标签限定/);
    assert.match(memoryPage, /全文检索（已降级）· 标签限定/);
  });

  it('标题前按 heat 渲染徽标（unused 不渲染）', () => {
    assert.match(memoryPage, /const heatBadge = \(m: MemoryListView\)/);
    assert.match(memoryPage, /if \(h === 'unused'\) return null;/);
    assert.match(memoryPage, /ki-doc-heat-badge ki-heat-\$\{h\}/);
    assert.match(memoryPage, /<div className="mem-title-row">\s*\{heatBadge\(m\)\}/);
  });

  it('筛选 chips 含「冷热 = X」且可移除；空态判定 / resetFilters 含 heatFilter', () => {
    assert.match(memoryPage, /if \(heatFilter\) filterChips\.push\(\{ key: 'heat'/);
    assert.match(memoryPage, /else if \(c\.key === 'heat'\) \{ setHeatFilter\(undefined\); setPage\(1\); \}/);
    assert.match(memoryPage, /unresolvedOnly \|\| heatFilter !== undefined/);
    assert.match(memoryPage, /const resetFilters = \(\): void => \{\s*setHeatFilter\(undefined\);/);
  });

  it('深链 ?scope&id：切换 scope 并在 items 加载后打开详情（找不到则提示）', () => {
    assert.match(memoryPage, /searchParams\.get\('id'\)/);
    assert.match(memoryPage, /pendingDeepIdRef/);
    assert.match(memoryPage, /该记忆不存在或已删除/);
  });
});

describe('④ 搜索页：来源切换与记忆分区', () => {
  it('来源分段三段（全部 / wiki / 记忆）并随请求传 source', () => {
    assert.match(searchPage, /aria-label="检索来源"/);
    assert.match(searchPage, /\['all', '全部'\][\s\S]{0,120}\['memory', '记忆'\]/);
    assert.match(searchPage, /\.\.\.\(source !== 'all' \? \{ source \} : \{\}\)/);
  });

  it('记忆分区只展示 title / 锚点 / 正文（不展示 keywords）', () => {
    assert.match(searchPage, /aria-label="记忆结果"/);
    assert.match(searchPage, /ki-qr-item--mem/);
    assert.match(searchPage, /ki-mem-anchor/);
    assert.doesNotMatch(searchPage, /m\.keywords/);
  });

  it('source=memory 时 Tags 区禁用（tags 只作用 wiki 分区）', () => {
    assert.match(searchPage, /source === 'memory' \? \{ opacity: 0\.45 \}/);
  });

  it('两区皆空才显示「未找到相关内容」', () => {
    assert.match(searchPage, /results\.length === 0 && memories\.length === 0 && !loading/);
  });
});

describe('⑤ mcpClient：search 契约扩展', () => {
  it('SearchResult 含 memories / memoryTotal，kiSearch 支持 source / memory_limit', () => {
    assert.match(mcpClient, /export interface MemorySearchHit/);
    assert.match(mcpClient, /memories\?: MemorySearchHit\[\]/);
    assert.match(mcpClient, /memoryTotal\?: number/);
    assert.match(mcpClient, /source\?: SearchSource/);
    assert.match(mcpClient, /memoryLimit\?: number/);
    assert.match(mcpClient, /source: opts\.source/);
    assert.match(mcpClient, /memory_limit: opts\.memoryLimit/);
  });
});
