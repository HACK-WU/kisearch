/**
 * 浏览页左树状态持久化单测
 *
 * 锁住四条不变量：
 *   1) 展开态可无损往返：collectOpenPaths → applyOpenPaths 得到同一组展开节点；
 *   2) applyOpenPaths 是「集合即真相」：集合外的节点一律折叠，且无变更时返回原引用（React 跳过渲染）；
 *   3) localStorage 读取容错：无记录 / 损坏 JSON / 字段类型不对 → 默认值（不是「全部折叠」）；
 *      显式保存的空数组仍是有效状态（全部折叠），与「从未保存」(null) 语义不同；
 *   4) 展开路径写入前截断到上限，且按 scope 分桶互不干扰。
 *
 * 运行：cd web && npm run test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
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
const { applyOpenPaths, buildGroupTree, collectOpenPaths, withDefaultOpen } =
  await vite.ssrLoadModule('/src/lib/groupTree.ts');
const {
  MAX_OPEN_PATHS, browseTreeStateKey, defaultBrowseTreeState, readBrowseTreeState, treeStateFromTree,
  writeBrowseTreeState,
} = await vite.ssrLoadModule('/src/lib/browseTreeState.ts');
after(async () => vite.close());

/** 最小 localStorage 桩（Node 环境没有；被测模块运行时读全局） */
const store = new Map();
beforeEach(() => {
  store.clear();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
});

/** 三层知识库：a / a/x / a/x/m / b */
const groups = [
  { name: 'a', count: 1 },
  { name: 'a/x', count: 2 },
  { name: 'a/x/m', count: 3 },
  { name: 'b', count: 4 },
];

describe('collectOpenPaths / applyOpenPaths', () => {
  it('默认树（一级展开）往返后展开态不变', () => {
    const tree = withDefaultOpen(buildGroupTree(groups));
    const restored = applyOpenPaths(tree, collectOpenPaths(tree));
    assert.equal(restored, tree, '无变更时应返回原引用');
  });

  it('集合即真相：集合外的节点被折叠', () => {
    const tree = withDefaultOpen(buildGroupTree(groups));
    const restored = applyOpenPaths(tree, ['a', 'a/x/m']);
    const open = collectOpenPaths(restored).sort();
    assert.deepEqual(open, ['a', 'a/x/m']);
  });

  it('空集合 = 全部折叠（合法状态，不是 null 语义）', () => {
    const tree = withDefaultOpen(buildGroupTree(groups));
    assert.deepEqual(collectOpenPaths(applyOpenPaths(tree, [])), []);
  });

  it('忽略树中不存在的路径', () => {
    const tree = withDefaultOpen(buildGroupTree(groups));
    const restored = applyOpenPaths(tree, ['不存在/的组', 'a']);
    assert.deepEqual(collectOpenPaths(restored).sort(), ['a']);
  });

  it('收集顺序为先根后子（同层保持树序）', () => {
    const tree = withDefaultOpen(buildGroupTree(groups));
    assert.deepEqual(collectOpenPaths(applyOpenPaths(tree, ['a', 'a/x', 'a/x/m', 'b'])),
      ['a', 'a/x', 'a/x/m', 'b']);
  });
});

describe('readBrowseTreeState / writeBrowseTreeState', () => {
  it('无记录 → 默认值，且 openPaths 为 null（区别于空数组）', () => {
    const state = readBrowseTreeState('kisearch');
    assert.deepEqual(state, defaultBrowseTreeState());
    assert.equal(state.openPaths, null);
  });

  it('写入后可读回（含显式空数组 = 全部折叠）', () => {
    assert.equal(writeBrowseTreeState('kisearch', { collapsed: true, activeGroup: 'a/x', openPaths: [] }), true);
    assert.deepEqual(readBrowseTreeState('kisearch'), { collapsed: true, activeGroup: 'a/x', openPaths: [] });
  });

  it('损坏 JSON / 字段类型不对 → 逐字段回退默认，不让目录变全折叠', () => {
    localStorage.setItem(browseTreeStateKey('kisearch'), '{不是 JSON');
    assert.deepEqual(readBrowseTreeState('kisearch'), defaultBrowseTreeState());
    localStorage.setItem(browseTreeStateKey('kisearch'), JSON.stringify({ collapsed: 'yes', activeGroup: 7, openPaths: 'a' }));
    assert.deepEqual(readBrowseTreeState('kisearch'), defaultBrowseTreeState());
    localStorage.setItem(browseTreeStateKey('kisearch'), JSON.stringify({ openPaths: ['a', 3, null] }));
    assert.deepEqual(readBrowseTreeState('kisearch').openPaths, ['a']);
  });

  it('按 scope 分桶：两个 scope 互不干扰', () => {
    writeBrowseTreeState('scope-a', { collapsed: true, activeGroup: 'a', openPaths: ['a'] });
    writeBrowseTreeState('scope-b', { collapsed: false, activeGroup: 'b', openPaths: ['b'] });
    assert.equal(readBrowseTreeState('scope-a').collapsed, true);
    assert.equal(readBrowseTreeState('scope-b').collapsed, false);
    assert.deepEqual(readBrowseTreeState('scope-a').openPaths, ['a']);
  });

  it('localStorage 不可用时（隐私模式）读写都不抛异常', () => {
    globalThis.localStorage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    assert.deepEqual(readBrowseTreeState('kisearch'), defaultBrowseTreeState());
    assert.equal(writeBrowseTreeState('kisearch', defaultBrowseTreeState()), false);
  });
});

describe('treeStateFromTree', () => {
  it('从当前树收集展开路径，并带上布局与选中项', () => {
    const tree = applyOpenPaths(withDefaultOpen(buildGroupTree(groups)), ['a', 'a/x']);
    assert.deepEqual(treeStateFromTree(tree, true, 'a/x'),
      { collapsed: true, activeGroup: 'a/x', openPaths: ['a', 'a/x'] });
  });

  it('展开路径截断到上限（「展开全部」不会把 localStorage 撑爆）', () => {
    const many = Array.from({ length: MAX_OPEN_PATHS + 20 }, (_, i) => ({ name: `g${i}`, count: 1 }));
    const state = treeStateFromTree(withDefaultOpen(buildGroupTree(many)), false, 'g0');
    assert.equal(state.openPaths.length, MAX_OPEN_PATHS);
  });
});

/**
 * 「目录点不开」回归锚点（2026-11-20 修）。
 *
 * 真实缺陷：`GroupTreePanel` 在渲染期裸调 `normalizeDocData(rawDocList)`，视图 scope 下
 * 该函数每次返回**新对象** ⇒ `data.groups` 引用每次渲染都变 ⇒ 同步 effect 的
 * `groupsChanged` 恒为 true ⇒ 每次重渲染都把树重置成 `withDefaultOpen`（根开、子目录关）
 * ⇒ 用户点目录一律被弹回（真机复现：点子目录 aria-expanded 始终 false、点根始终 true）。
 *
 * 单库模式因归一直接返回原引用而不受影响，所以只有视图 scope 暴露。
 * 修法是 `useMemo(..., [rawDocList])`；这条断言防止有人把它"简化"回裸调用。
 */
describe('GroupTreePanel 视图适配（归一 memo + 成员库身份）', () => {
  const panelSrc = fs.readFileSync(path.join(webRoot, 'src/components/GroupTreePanel.tsx'), 'utf8');

  it('normalizeDocData 包在 useMemo 里，且依赖是 rawDocList', () => {
    assert.match(
      panelSrc,
      /useMemo\(\(\) => normalizeDocData\(rawDocList\), \[rawDocList\]\)/,
      '归一结果必须 memo 到 rawDocList：裸调用会让 data.groups 每帧换引用，把用户展开的目录弹回默认态',
    );
    assert.doesNotMatch(panelSrc, /^  const data = normalizeDocData\(rawDocList\);$/m, '不得回退为渲染期裸调用');
  });

  /**
   * 视图模式（多库）下树里的 `group` 带「库名/」前缀，仅供展示与树路径；
   * 拿去 `ki_get_module_info` 会报「未匹配到有效路径」⇒ 右侧永远「无法显示目标文档正文」。
   * 所以 `onOpenDoc` 必须把成员库 `scope` 与真实 `rawGroup` 一并交出去。
   */
  it('onOpenDoc 必须交出成员库 scope 与真实 rawGroup', () => {
    assert.match(
      panelSrc,
      /onOpenDoc: \(doc: \{ group: string; name: string; path\?: string; scope\?: string; rawGroup\?: string \}\) => void;/,
      '回调类型必须声明 scope / rawGroup',
    );
    const calls = [...panelSrc.matchAll(/onOpenDoc\(\{ group: doc\.group, name: doc\.name, path: doc\.path, scope: doc\.scope, rawGroup: doc\.rawGroup \}\)/g)];
    assert.equal(calls.length, 2, `两处文档叶子（组内 / 根散）都必须带身份，实际 ${calls.length} 处`);
  });
});

describe('冷热标记展示范围（heatScope）持久化', () => {
  it('读写往返：heatScope 随树状态保存，缺省/非法值回退不报错', () => {
    writeBrowseTreeState('kisearch', { collapsed: false, activeGroup: 'a', openPaths: ['a'], heatScope: 'doc' });
    assert.equal(readBrowseTreeState('kisearch').heatScope, 'doc');
    localStorage.setItem(browseTreeStateKey('kisearch'), JSON.stringify({ heatScope: 'bogus' }));
    assert.equal(readBrowseTreeState('kisearch').heatScope, undefined);
    localStorage.removeItem(browseTreeStateKey('kisearch'));
    assert.equal(readBrowseTreeState('kisearch').heatScope, undefined);
  });

  it('treeStateFromTree 透传 heatScope', () => {
    const tree = withDefaultOpen(buildGroupTree(groups));
    assert.equal(treeStateFromTree(tree, false, 'a', 'all').heatScope, 'all');
    assert.equal(treeStateFromTree(tree, false, 'a').heatScope, undefined);
  });
});

describe('冷热展示辅助（heatDisplay）', () => {
  it('默认范围=分组，文档/全部分别只显示对应目标', async () => {
    const { docHeatIconClass, groupHeatIconClass, showDocHeat, showGroupHeat } = await vite.ssrLoadModule('/src/lib/heatDisplay.ts');
    assert.equal(showGroupHeat('group'), true);
    assert.equal(showDocHeat('group'), false);
    assert.equal(showGroupHeat('doc'), false);
    assert.equal(showDocHeat('doc'), true);
    assert.equal(showGroupHeat('all') && showDocHeat('all'), true);
    assert.equal(groupHeatIconClass('hot', 'group'), 'ki-tree-icon ki-heat-hot');
    assert.equal(groupHeatIconClass('hot', 'doc'), 'ki-tree-icon');
    assert.equal(docHeatIconClass('cold', 'all'), 'ki-icon ki-icon--sm ki-doc-heat ki-heat-cold');
    assert.equal(docHeatIconClass('unused', 'all'), 'ki-icon ki-icon--sm');
  });
});

describe('目录冷热过滤（只影响目录展示）', () => {
  it('filterTreeByHeat 保留命中节点与祖先链，非命中且无命中后代的节点被裁掉', async () => {
    const { filterTreeByHeat } = await vite.ssrLoadModule('/src/lib/heatDisplay.ts');
    const tree = [
      { name: 'a', path: 'a', count: 1, heat: 'hot', open: true, children: [
        { name: 'a/x', path: 'a/x', count: 1, heat: 'cold', open: true, children: [] },
      ] },
      { name: 'b', path: 'b', count: 0, heat: undefined, open: true, children: [
        { name: 'b/y', path: 'b/y', count: 1, heat: 'hot', open: true, children: [] },
      ] },
      { name: 'c', path: 'c', count: 1, heat: 'warm', open: true, children: [] },
    ];
    const onlyHot = filterTreeByHeat(tree, 'hot');
    assert.deepEqual(onlyHot.map((n) => n.path), ['a', 'b']);
    assert.deepEqual(onlyHot[0].children.map((n) => n.path), [], 'a/x 是冷档，不得随热的父节点保留');
    assert.deepEqual(onlyHot[1].children.map((n) => n.path), ['b/y'], '合成父节点因命中后代保留');
    assert.equal(filterTreeByHeat(tree, 'warm').length, 1);
  });

  it('filterDocsByHeat 只文档级精确匹配，不把热当新兴热', async () => {
    const { filterDocsByHeat } = await vite.ssrLoadModule('/src/lib/heatDisplay.ts');
    const docs = [
      { name: 'd1', heat: 'hot' },
      { name: 'd2', heat: 'emerging' },
      { name: 'd3', heat: 'cold' },
      { name: 'd4' },
    ];
    assert.deepEqual(filterDocsByHeat(docs, 'hot').map((d) => d.name), ['d1']);
    assert.deepEqual(filterDocsByHeat(docs, 'emerging').map((d) => d.name), ['d2']);
    assert.deepEqual(filterDocsByHeat(docs, 'unused').map((d) => d.name), ['d4']);
  });

  it('BrowsePage 图例过滤使用独立 dirHeat 状态，与顶部筛选条件 filters.heat 互不写入', () => {
    const pageSrc = fs.readFileSync(path.join(webRoot, 'src/pages/BrowsePage.tsx'), 'utf8');
    assert.match(pageSrc, /const \[dirHeat, setDirHeat\] = useState<HeatFilter \| undefined>\(undefined\)/);
    assert.match(pageSrc, /<HeatLegend[\s\S]{0,120}activeHeat=\{dirHeat\}[\s\S]{0,120}onScopeChange=\{setHeatScope\}/);
    assert.doesNotMatch(
      pageSrc,
      /<HeatLegend[\s\S]{0,200}(filters\.heat|setFilters)/,
      '目录图例只看 dirHeat，不得读取 / 写入顶部筛选条件 filters',
    );
    assert.doesNotMatch(
      pageSrc,
      /setDirHeat\((?![^)]*(dirHeat|undefined))[^)]*\)/,
      '点击目录图例只改 dirHeat，不得顺带改 filters',
    );
  });
});
