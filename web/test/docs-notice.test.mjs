/**
 * docs-notice.test.mjs —— 侧栏「分类」红点 + tab 未读点（2026-12-07）
 *
 * 需求：库里有新文档或文档正文变更 → 侧栏「分类」亮红点、对应 tab 挂未读点；
 * 进页面看到该 tab 就熄灭（用户拍板"看到即灭"，不像事件那样要逐条点开）。
 *
 * 这里锁两类东西：
 *  ① **判据本身**（纯函数真值表）—— 最容易被"顺手改一下"改坏，且改坏了没人发现；
 *  ② **接线的结构性约定** —— 后端两个时间戳字段、侧栏与页面共用同一套判据与存储键。
 *
 * 交互与观感靠真机走查，不在这里断言。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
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
after(async () => { await vite.close(); });

const {
  hasDocsNotice, isDocsKindUnread, pickInitialDocsTab,
} = await vite.ssrLoadModule('/src/lib/docsNotice.ts');

const notice = read('src/lib/docsNotice.ts');
const shell = read('src/layouts/AppShell.tsx');
const lifecycle = read('src/pages/LifecyclePage.tsx');
const api = read('src/api/governanceApi.ts');
const css = read('src/styles/governance.css');

describe('isDocsKindUnread：单路未读判据', () => {
  it('时间戳晚于已读水位 → 未读', () => {
    assert.equal(isDocsKindUnread(1000, 100, 500), true);
  });

  it('时间戳等于或早于水位 → 已读（相等算已读，否则推水位后仍亮着）', () => {
    assert.equal(isDocsKindUnread(500, 100, 500), false);
    assert.equal(isDocsKindUnread(400, 100, 500), false);
  });

  it('没有这类文档（0）→ 未读不成立', () => {
    assert.equal(isDocsKindUnread(0, 100, 0), false);
    assert.equal(isDocsKindUnread(null, 100, 0), false);
    assert.equal(isDocsKindUnread(undefined, 100, 0), false);
  });

  it('还没有基线（floor=0）→ 一律不判未读（全新浏览器不许把整库标红）', () => {
    assert.equal(isDocsKindUnread(9999, 0, 0), false);
    assert.equal(isDocsKindUnread(9999, null, null), false);
  });

  it('没有已读记录时以基线为默认水位', () => {
    // 基线 100、最新 200、没看过 → 未读
    assert.equal(isDocsKindUnread(200, 100, 0), true);
    // 基线 100、最新 100（历史就到这里）→ 已读
    assert.equal(isDocsKindUnread(100, 100, 0), false);
  });

  it('已读水位低于基线时按基线算（水位被手工清掉不会把历史翻成未读）', () => {
    assert.equal(isDocsKindUnread(150, 200, 50), false);
  });
});

describe('hasDocsNotice：两路取或', () => {
  const base = { floor: { new: 100, updated: 100 }, seenNew: 500, seenUpdated: 500 };

  it('只有新增未读 → 亮', () => {
    assert.equal(hasDocsNotice({ ...base, maxCreatedAt: 900, maxUpdatedAt: 500 }), true);
  });

  it('只有变更未读 → 亮', () => {
    assert.equal(hasDocsNotice({ ...base, maxCreatedAt: 500, maxUpdatedAt: 900 }), true);
  });

  it('两路都看过 → 灭', () => {
    assert.equal(hasDocsNotice({ ...base, maxCreatedAt: 500, maxUpdatedAt: 500 }), false);
  });

  it('空库 / 旧 daemon（两个都是 0）→ 灭', () => {
    assert.equal(hasDocsNotice({ ...base, maxCreatedAt: 0, maxUpdatedAt: 0 }), false);
    assert.equal(hasDocsNotice({ floor: { new: 100, updated: 100 }, seenNew: 0, seenUpdated: 0 }), false);
  });

  /**
   * 回归（2026-12-07 真机抓到）：基线一度取 `max(新增, 变更)` 合成一个值。
   *
   * 库里只要有一篇「创建后又改过」的文档，它的 updatedAt 必然晚于所有 createdAt，
   * 于是合成基线一落地就把「新增」永久判成已读 —— 新文档进来也不亮、seen-new 永不写入。
   * 这条用例锁住「两条基线必须分开」。
   */
  it('两路基线分开：变更时间晚于新增时间时，新增仍能判未读', () => {
    const mergedFloor = 2000; // 旧实现：max(1000, 2000)
    assert.equal(isDocsKindUnread(1500, mergedFloor, 0), false, '合成基线会把新增永久判成已读（旧缺陷）');
    assert.equal(
      hasDocsNotice({
        floor: { new: 1000, updated: 2000 }, // 新实现：两路分开
        seenNew: 0, seenUpdated: 2000,
        maxCreatedAt: 1500, maxUpdatedAt: 2000,
      }),
      true,
      '分开后新增 1500 > 基线 1000，应判未读',
    );
  });
});

/**
 * 进页默认落点（2026-12-07 用户要求）：**从左起第一个带未读点的 tab**，都没有则第一个。
 *
 * 红点只挂「新增 / 变更」两个伪分类（`事件 / 临时 / wiki` 是真实分类，没有"未读"概念），
 * 所以这条规则实际是「新增 vs 变更」二选一 —— 不要被"从左起"误导成要遍历六个 tab。
 */
describe('pickInitialDocsTab：进页落点', () => {
  const base = { floor: { new: 1000, updated: 1000 }, seenNew: 1000, seenUpdated: 1000 };

  it('新增有未读 → 落「新增」（左起第一个有红点的）', () => {
    assert.equal(pickInitialDocsTab({ ...base, maxCreatedAt: 2000, maxUpdatedAt: 2000 }), 'new');
  });

  it('只有变更有未读 → 落「变更」', () => {
    assert.equal(
      pickInitialDocsTab({ ...base, maxCreatedAt: 1000, maxUpdatedAt: 2000 }),
      'updated',
    );
  });

  it('两个都有未读 → 仍落「新增」（左起第一个）', () => {
    assert.equal(
      pickInitialDocsTab({ ...base, seenNew: 1000, seenUpdated: 1000, maxCreatedAt: 3000, maxUpdatedAt: 2000 }),
      'new',
    );
  });

  it('都没有未读 → 落第一个「新增」', () => {
    assert.equal(
      pickInitialDocsTab({ ...base, maxCreatedAt: 1000, maxUpdatedAt: 1000 }),
      'new',
    );
  });

  it('旧 daemon（两个时间戳都 0）→ 返回 null，交给调用方回落 wiki', () => {
    // 此时两个伪分类是 disabled 的，硬选会停在一个点不动的 tab 上
    assert.equal(pickInitialDocsTab({ ...base, maxCreatedAt: 0, maxUpdatedAt: 0 }), null);
    assert.equal(pickInitialDocsTab({ floor: base.floor, seenNew: 0, seenUpdated: 0 }), null);
  });

  it('永远不会返回真实分类（红点只存在于两个伪分类上）', () => {
    for (const input of [
      { ...base, maxCreatedAt: 2000, maxUpdatedAt: 2000 },
      { ...base, maxCreatedAt: 0, maxUpdatedAt: 2000 },
      { ...base, maxCreatedAt: 1000, maxUpdatedAt: 1000 },
    ]) {
      const pick = pickInitialDocsTab(input);
      assert.ok(pick === 'new' || pick === 'updated' || pick === null,
        `不得返回真实分类：${pick}`);
    }
  });
});

describe('存储键：与「事件」那套完全分开', () => {
  it('三个水位键各有独立前缀', () => {
    assert.match(notice, /DOCS_SEEN_NEW_KEY = 'ki-web:docs:seen-new'/);
    assert.match(notice, /DOCS_SEEN_UPDATED_KEY = 'ki-web:docs:seen-updated'/);
    assert.match(notice, /DOCS_FLOOR_KEY = 'ki-web:docs:floor'/);
  });

  it('不借用事件的键（两套水位各推各的，混用会互相清掉）', () => {
    assert.ok(!notice.includes('ki-web:events:'), '分类红点不得复用事件那套键');
    assert.ok(!notice.includes('EVENTS_UNREAD_CHANGED_EVENT'), '广播事件也要分开');
  });

  it('水位只增不减（并发下旧值不能把时间拉回去）', () => {
    assert.match(notice, /if \(typeof map\[scope\] === 'number' && map\[scope\] >= at\) return;/,
      'writeWatermark 必须拒绝回退');
  });
});

describe('后端契约：两个「全库最大值」字段', () => {
  it('两个响应类型都声明了这两个可选字段', () => {
    assert.match(api, /docsMaxCreatedAt\?: number;/);
    assert.match(api, /docsMaxUpdatedAt\?: number;/);
  });

  it('分类页把它存进 state（而不是只用来渲染一次）', () => {
    assert.match(lifecycle, /setDocsTime\(\{/);
    assert.match(lifecycle, /maxCreatedAt: typeof list\.docsMaxCreatedAt === 'number'/);
  });

  it('文档注释里写明「不受时间窗约束」（与 changeCounts 的区别是这个功能成立的前提）', () => {
    assert.match(api, /\*\*不受时间窗约束\*\*/);
  });
});

describe('侧栏红点接线', () => {
  it('分类与事件各判各的，不能合成一个布尔', () => {
    assert.match(shell, /item\.to === '\/governance\/events' && eventNotice/);
    assert.match(shell, /item\.to === '\/governance\/lifecycle' && docsNotice/);
  });

  it('红点复用同一个样式类（同一件事在两处必须是同一种标记）', () => {
    const block = shell.slice(shell.indexOf('item.to === \'/governance/events\' && eventNotice'));
    const end = block.indexOf(') : null}');
    assert.match(block.slice(0, end), /ki-nav-item__notice/);
  });

  it('判据来自 counts 的两个时间戳，不发额外请求', () => {
    // 事件红点要另问 /events/running（分析完成不写 updatedAt）；
    // 分类红点不该有这类请求 —— 判据全在 govCounts 里。
    const effect = shell.slice(shell.indexOf('「分类」红点'), shell.indexOf('const displayName'));
    assert.ok(effect.length > 0, '应存在分类红点的 effect');
    assert.match(effect, /govCounts\?\.docsMaxCreatedAt/);
    assert.match(effect, /govCounts\?\.docsMaxUpdatedAt/);
    assert.ok(!effect.includes('listRunningAnalyses'), '分类红点不需要另发请求');
  });

  it('存储不可用时直接不亮（与事件红点同一条底线）', () => {
    const effect = shell.slice(shell.indexOf('「分类」红点'), shell.indexOf('const displayName'));
    assert.match(effect, /if \(!isStorageAvailable\(\)\) \{/);
    assert.match(effect, /setDocsNotice\(false\)/);
  });

  it('首访要确立基线（否则全新浏览器把整库历史算成未读）', () => {
    const effect = shell.slice(shell.indexOf('「分类」红点'), shell.indexOf('const displayName'));
    assert.match(effect, /ensureDocsFloor\(scope, \{ new: maxCreatedAt, updated: maxUpdatedAt \}\)/);
  });

  it('基线是两路分开的，不能合成一个 max（否则「新增」永久判成已读）', () => {
    // 真机 2026-12-07 抓到的缺陷：合成基线 = max(新增, 变更)，而变更时间必然更晚
    assert.match(notice, /DOCS_FLOOR_KEY = 'ki-web:docs:floor'/);
    assert.match(notice, /const next = \{\s*\n\s*new: typeof fallback\.new/);
    assert.ok(
      !/const base = Math\.max\(fallback\.new, fallback\.updated\)/.test(notice),
      '不得再合成单一基线值',
    );
    // 判据侧也必须按路取各自基线
    const effect = shell.slice(shell.indexOf('「分类」红点'), shell.indexOf('const displayName'));
    assert.match(effect, /const floor = readDocsFloor\(scope\);/);
    assert.match(effect, /floor,$/m);
  });

  it('监听广播即时重算（不靠 30s 轮询）', () => {
    const effect = shell.slice(shell.indexOf('「分类」红点'), shell.indexOf('const displayName'));
    assert.match(effect, /window\.addEventListener\(DOCS_UNREAD_CHANGED_EVENT, onRead\)/);
    assert.match(effect, /window\.removeEventListener\(DOCS_UNREAD_CHANGED_EVENT, onRead\)/, '必须解绑');
  });
});

describe('分类页 tab 未读点', () => {
  it('两个伪分类 tab 都渲染未读点', () => {
    const tabGroup = lifecycle.slice(
      lifecycle.indexOf('aria-label="按时间筛选"'),
      lifecycle.indexOf('aria-label="按生命周期分类筛选"'),
    );
    assert.match(tabGroup, /className="gov-tab-dot"/);
    assert.match(tabGroup, /tabUnread\[key\]/, '按 key 分别取未读态');
  });

  it('点必须带 aria-label（圆点是纯视觉，读屏用户只能靠这里）', () => {
    assert.match(lifecycle, /aria-label=\{`有未看过的\$\{label\}文档`\}/);
  });

  it('看到即灭：只清当前 tab 那一路', () => {
    // 落「新增」不该顺手清掉「变更」的未读 —— 否则用户永远不知道错过了几篇变更
    const effect = lifecycle.slice(lifecycle.indexOf('ensureDocsFloor(scope, { new: docsTime'), lifecycle.indexOf('}, [scope, filter, docsTime.maxCreatedAt'));
    assert.match(effect, /if \(filter === 'new' && unread\.new\)/);
    assert.match(effect, /else if \(filter === 'updated' && unread\.updated\)/);
    assert.match(effect, /markDocsKindSeen\(scope, 'new'/);
    assert.match(effect, /markDocsKindSeen\(scope, 'updated'/);
  });

  it('推完水位要广播，侧栏才能实时熄灭', () => {
    assert.match(lifecycle, /notifyDocsReadChanged\(scope\)/);
  });

  it('切 tab 会重算（依赖 filter；initialTabState 也必须在，否则首屏决定后不重跑）', () => {
    assert.match(lifecycle, /\}, \[scope, filter, docsTime\.maxCreatedAt, docsTime\.maxUpdatedAt, initialTabState\]\);/);
  });

  it('两个时间戳都是 0（旧 daemon）时不显示点', () => {
    assert.match(lifecycle, /if \(docsTime\.maxCreatedAt <= 0 && docsTime\.maxUpdatedAt <= 0\) \{[\s\S]{0,120}?setTabUnread\(\{ new: false, updated: false \}\)/);
  });

  it('未读点有样式，且禁用态降透明（旧 daemon 下不该还亮着）', () => {
    assert.match(css, /\.gov-tab-dot\s*\{/);
    assert.match(css, /\.gov-seg button:disabled \.gov-tab-dot \{ opacity: \.45; \}/);
  });
});

describe('不能靠 changeCounts 判未读', () => {
  it('分类页未读判据读的是全库时间戳，不是窗口内计数', () => {
    const effect = lifecycle.slice(lifecycle.indexOf('ensureDocsFloor(scope, { new: docsTime'), lifecycle.indexOf('}, [scope, filter, docsTime.maxCreatedAt'));
    assert.ok(!effect.includes('changeCounts'),
      'changeCounts 受时间窗约束：用户调到 1h 看到 0 会以为"没有新的"，实际只是窗口太窄');
  });
});
