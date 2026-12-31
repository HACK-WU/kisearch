/**
 * lifecycle-since-tabs.test.mjs —— 分类页「新增 / 变更」伪分类（REQ-20261204-002）
 *
 * 锁住结构性约定（交互与观感靠真机走查，这里只挡会被"顺手清理"掉的东西）：
 *  1) 伪分类与真分类是**两组**、互斥单选，伪分类在最左；
 *  2) 时间档位**复用浏览页那组枚举**，不在本页另写第二份；
 *  3) 伪分类视角才带 `since` / `change` 请求参数，真分类不带；
 *  4) `docs` 在伪分类视角下不再被前端二次过滤（服务端已过滤）；
 *  5) 伪分类不进入 `LifecycleKind`，不进任何分类赋值入口；
 *  6) 无时间记录提示与「变更时间」表头存在。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const lifecycle = read('src/pages/LifecyclePage.tsx');
const api = read('src/api/governanceApi.ts');
const css = read('src/styles/governance.css');

describe('伪分类：类型与分组', () => {
  it('Filter 扩了 new / updated，但不混入 LifecycleKind', () => {
    assert.match(lifecycle, /type TimeFilter = 'new' \| 'updated'/);
    assert.match(lifecycle, /type Filter = 'all' \| LifecycleKind \| TimeFilter/);
    // 伪分类不得成为 LifecycleKind 的成员：那会让它被写进 rel.lifecycle
    assert.ok(
      !/LifecycleKind\s*=[^;]*'new'/.test(api),
      'LifecycleKind 不得包含 new（伪分类不可赋值）',
    );
  });

  it('两组 tab 各自成组，且有分隔线', () => {
    assert.match(lifecycle, /aria-label="按时间筛选"/, '伪分类组需独立 aria-label');
    assert.match(lifecycle, /aria-label="按生命周期分类筛选"/, '真分类组需独立 aria-label');
    assert.match(lifecycle, /gov-seg__divider/, '两组之间要有视觉分隔');
  });

  it('伪分类渲染在真分类之前（排在最左）', () => {
    const timeIdx = lifecycle.indexOf('aria-label="按时间筛选"');
    const lifeIdx = lifecycle.indexOf('aria-label="按生命周期分类筛选"');
    assert.ok(timeIdx > 0 && lifeIdx > 0, '两组都需存在');
    assert.ok(timeIdx < lifeIdx, '伪分类必须排在真分类之前');
  });
});

describe('时间档位：复用浏览页枚举', () => {
  it('从 browseFilters 引入，不另写一份', () => {
    assert.match(lifecycle, /from '@\/lib\/browseFilters'/);
    assert.match(lifecycle, /SINCE_OPTIONS/);
    // 本页不得自带第二份档位表（复制即漂移）
    assert.ok(
      !/\[['"]1h['"],\s*['"]6h['"]/.test(lifecycle),
      '不得在本页硬编码第二份时间档位表',
    );
  });

  it('默认 24 小时', () => {
    assert.match(lifecycle, /SINCE_DEFAULT: SinceKey = '24h'/);
  });
});

describe('请求参数：since 常带、change 只在伪分类下发', () => {
  it('since 无条件下发（否则切到 wiki 时两个计数会消失）', () => {
    assert.match(lifecycle, /limit: 200,\s*\n\s*since,/,
      'since 必须无条件传给后端，用户要求切分类时统计不消失');
  });

  it('change 只在伪分类视角下发（否则 wiki 列表会被时间窗收窄）', () => {
    assert.match(lifecycle, /const timeScoped = isTimeFilter\(filter\)/);
    assert.match(lifecycle, /\.\.\.\(timeScoped\s*\n?\s*\? \{ change: filter \}/);
  });

  it('load 的依赖包含 filter 与 since（否则切 tab 不重取）', () => {
    assert.match(lifecycle, /\}, \[scope, group, keyword, filter, since\]\)/);
  });

  it('前端接口声明了两个可选参数并真正拼进 query', () => {
    assert.match(api, /since\?: '1h' \| '6h' \| '24h' \| '7d'/);
    assert.match(api, /change\?: 'new' \| 'updated'/);
    assert.match(api, /params\.set\('since', opts\.since\)/);
    assert.match(api, /params\.set\('change', opts\.change\)/);
  });

  it('响应声明了 changeCounts 与 undatedExcluded（均可选）', () => {
    assert.match(api, /changeCounts\?: GovernanceChangeCounts/);
    assert.match(api, /undatedExcluded\?: number/);
  });
});

describe('tab 条：已移除「全部」，默认停在「新增」', () => {
  it('不再渲染「全部」tab', () => {
    assert.ok(
      !/\['all', `全部 \$\{counts\.all\}`\]/.test(lifecycle),
      '「全部」与 wiki 数字重复、点了没变化，应移除',
    );
  });

  it('默认 filter 为「新增」（tab 条第一个，2026-12-07 用户要求）', () => {
    // 曾经是 'wiki'（移除「全部」后的补位）。改回 'wiki' 会让页面一进来就摊开全库，
    // 改回 'all' 则六个 tab 全不选中 —— 两个方向都锁住。
    assert.match(lifecycle, /useState<Filter>\('new'\)/);
    assert.ok(!/useState<Filter>\('wiki'\)/.test(lifecycle), '默认不得退回 wiki');
    assert.ok(!/useState<Filter>\('all'\)/.test(lifecycle), '默认不得退回 all（会出现六个 tab 都不选中）');
  });

  it('默认时间窗仍是 24h（与默认视角配套）', () => {
    assert.match(lifecycle, /SINCE_DEFAULT: SinceKey = '24h'/);
  });

  it('三个真分类 tab 仍在', () => {
    assert.match(lifecycle, /\['event', `事件 \$\{counts\.event\}`\]/);
    assert.match(lifecycle, /\['temp', `临时 \$\{counts\.temp\}`\]/);
    assert.match(lifecycle, /\['wiki', `wiki \$\{counts\.wiki\}`\]/);
  });
});

describe('过滤归属：真分类也走服务端，前端不再二次筛', () => {
  it('伪分类与主路径都直接取 docs，不做二次筛', () => {
    assert.match(lifecycle, /const list = lifecycleUnsupported/);
    assert.ok(
      !/\? docs\s*\n\s*: docs\.filter\(\(d\) => d\.lifecycle === filter\)/.test(lifecycle),
      '主路径不得再在前端 filter：服务端只回前 200 条，会把没加载到的分类筛成 0',
    );
  });

  it('真分类下下发 `lifecycle` 参数，伪分类下下发 `change`（两者互斥）', () => {
    // 缺陷现场（2026-12-07 真机）：库里事件 7 篇、时间戳比大量 wiki 旧，
    // 带 since 时服务端按时间倒序切片，事件全被挤出前 200 条 → tab 写 7、列表 0 条。
    assert.match(lifecycle, /listGovernanceDocs\(scope, \{/);
    assert.match(lifecycle, /\.\.\.\(timeScoped\s*\n?\s*\? \{ change: filter \}/);
    assert.match(lifecycle, /filter === 'all' \? \{\} : \{ lifecycle: filter \}/);
    assert.ok(
      !/\{ lifecycle: filter as /.test(lifecycle),
      '`all` 是内部状态，不能强转后下发给服务端',
    );
  });

  it('前端接口声明并拼进 query', () => {
    assert.match(api, /lifecycle\?: 'wiki' \| 'temp' \| 'event'/);
    assert.match(api, /params\.set\('lifecycle', opts\.lifecycle\)/);
  });

  /*
   * 旧 daemon 防护（2026-12-07 审查发现的自引入缺陷）。
   *
   * 第一版修复只删掉了前端筛选、没管旧后端：而旧后端不认识 `lifecycle` 会静默忽略，
   * 返回**整库**列表 —— 于是点「事件」会列出全库所有文档（类别都不对）。
   * 这比修复前「筛出 0 条」更糟。现在必须有 `lifecycleUnsupported` 兜底分支。
   */
  it('旧后端不认识 lifecycle → 退回前端筛，不得把整库当成事件列表', () => {
    assert.match(lifecycle, /const \[lifecycleUnsupported, setLifecycleUnsupported\] = useState\(false\)/);
    assert.match(lifecycle, /setLifecycleUnsupported\(backendNoLifecycle\)/);
    // 兜底分支必须真的按分类筛（且只在旧后端 + 真分类时才走）
    assert.match(
      lifecycle,
      /lifecycleUnsupported && docsFilter !== 'all' && !isTimeFilter\(docsFilter\)\s*\n\s*\? docs\.filter\(\(d\) => d\.lifecycle === docsFilter\)/,
      '旧后端下必须前端兜底筛，否则会把整库文档列在「事件」tab 下',
    );
    // sortByRemain 之后仍要能重新触发（依赖数组不能漏 lifecycleUnsupported）
    assert.match(lifecycle, /\}, \[docs, docsFilter, sortByRemain, lifecycleUnsupported\]\)/);
  });

  it('截断提示不再说「未加载的部分不参与筛选」（分类已由服务端筛完）', () => {
    // 旧文案会让人以为 tab 上的分类判定不可信；实际只有"只渲染前 N 篇"这一层限制
    assert.ok(
      !lifecycle.includes('未加载的部分不参与下面的筛选与搜索'),
      '分类筛选已下沉到服务端，旧文案与事实不符',
    );
    assert.match(lifecycle, /分类计数按整库统计，不受此限制/);
  });

  it('底部说明块截断分支用 docs.length，不能混用整库口径的 counts.all', () => {
    // total 自本次起是「当前分类」口径，counts.all 是整库口径；
    // 混用会写出「已加载 247 篇（共 300 篇）」甚至 247 > 300 的矛盾
    const notice = lifecycle.slice(lifecycle.indexOf('<div className="gov-notice">'));
    const truncatedBranch = notice.slice(0, notice.indexOf(') : ('));
    assert.match(truncatedBranch, /本视角已加载 <strong>\{docs\.length\}<\/strong> 篇（共 \{total\} 篇）/);
    assert.ok(
      !/已加载 <strong>\{counts\.all\}<\/strong> 篇（共 \{total\} 篇）/.test(notice),
      '不得把整库口径 counts.all 与分类口径 total 拼在同一句里',
    );
  });

  it('计数优先用服务端全量值，缺失才回退按已加载统计', () => {
    assert.match(lifecycle, /if \(changeCounts\) return changeCounts/);
    assert.match(lifecycle, /base\[docChangeKind\(doc\)\] \+= 1/, '回退路径需与后端同口径');
  });
});

describe('不可赋值：伪分类不进分类入口', () => {
  it('编辑分类下拉只列 wiki / temp / event', () => {
    const modal = lifecycle.slice(lifecycle.indexOf('编辑分类 ·'));
    const select = modal.slice(0, modal.indexOf('</select>'));
    assert.ok(!select.includes('new'), '编辑分类下拉不得出现伪分类');
    assert.ok(!select.includes('updated'), '编辑分类下拉不得出现伪分类');
  });

  it('批量条只提交真分类', () => {
    assert.ok(
      !/submitBatch\('new'/.test(lifecycle),
      '批量改分类不得提交伪分类',
    );
  });
});

describe('旧 daemon 兼容：伪分类视角自动回落 wiki，不把全库当成筛选结果', () => {
  it('响应无 changeCounts 即认定后端不支持时间参数', () => {
    assert.match(lifecycle, /const backendNoTime = !list\.changeCounts/);
    assert.match(lifecycle, /backendNoTime && timeScoped/);
  });

  it('伪分类视角下回落 wiki（2026-12-07 拍板：默认 tab 就是新增，不能一进页面就报错）', () => {
    const branch = lifecycle.slice(
      lifecycle.indexOf('if (backendNoTime && timeScoped) {'),
      lifecycle.indexOf('} else {', lifecycle.indexOf('if (backendNoTime && timeScoped) {')),
    );
    assert.ok(branch.length > 0, '应存在「旧后端 + 伪分类」分支');
    assert.match(branch, /setFilter\('wiki'\)/, '旧后端下必须回落 wiki，而不是留在伪分类');
    // 不能退回「清空列表 + 红字报错」的老形态：默认视角下它等于每次进页都是空表
    assert.ok(!branch.includes('setDocs([])'), '不得再清空列表（回落时该响应就是全库列表）');
    assert.ok(!/tone: 'err'/.test(branch), '回落是能力降级不是故障，不该用红色错误横幅');
    // 回落瞬间先把本次响应当 wiki 列表用，避免闪一帧空表
    assert.match(branch, /setDataView\(\{ items: list\.items, filter: 'wiki' \}\)/);
  });

  it('wiki/临时/事件 视角不因后端不支持而回落（那些视角本来就是全库）', () => {
    // 闸门条件是 backendNoTime && timeScoped，缺了 timeScoped 会把正常视角也切走
    assert.match(lifecycle, /backendNoTime && timeScoped/);
  });

  it('不支持时禁用时间档位与两个伪分类 tab（避免点了被弹回）', () => {
    assert.match(lifecycle, /const \[timeUnsupported, setTimeUnsupported\] = useState\(false\)/);
    /*
     * 两处都要禁用，但两处**不能写同一个断言**：原实现两条都写
     * `/disabled=\{timeUnsupported\}/`，等于只校验了"至少有一处"，
     * 删掉伪分类 tab 的禁用也照样绿。这里按位置分别锚定。
     */
    const tabGroup = lifecycle.slice(
      lifecycle.indexOf('aria-label="按时间筛选"'),
      lifecycle.indexOf('aria-label="按生命周期分类筛选"'),
    );
    assert.match(tabGroup, /disabled=\{timeUnsupported\}/, '伪分类 tab 自身要禁用（默认视角，可点却点不动比禁用更困惑）');
    const timebar = lifecycle.slice(lifecycle.indexOf('className="gov-timebar"'), lifecycle.indexOf('刷新</button>'));
    assert.match(timebar, /disabled=\{timeUnsupported\}/, '时间档位按钮要禁用');
  });

  it('load 开头清掉上一条提示（否则旧报错会挂在新视角上）', () => {
    assert.match(lifecycle, /const load = useCallback\(async \(\) => \{\s*\n\s*try \{\s*\n(?:\s*\/\*[\s\S]*?\*\/\s*\n)?\s*setMessage\(null\);/,
      '换视角时必须先清 message');
  });

  it('后端不支持时，时间窗提示条不渲染（否则与回落说明互相矛盾）', () => {
    assert.match(lifecycle, /isTimeFilter\(docsFilter\) && !timeUnsupported \?/,
      '不支持时时间窗提示条应整条隐藏');
  });

  it('回落说明走常驻提示，不走 message（message 每次 load 开头都会被清）', () => {
    // 原因：setFilter('wiki') 立刻触发下一次 load，而 load 第一句就是 setMessage(null)
    assert.match(
      lifecycle,
      /\{timeUnsupported \? \(\s*\n\s*<p className="gov-hint">/,
      '回落说明必须是派生状态的常驻块，否则会把自己擦掉',
    );
    assert.match(lifecycle, /已显示 <strong>wiki 全量列表<\/strong>/);
  });

  it('空态不得把"读不到"说成"没有"，也不能再说"无法列出结果"（回落会马上出列表）', () => {
    assert.match(lifecycle, /'当前后端不支持按时间筛选，已切换为 wiki 全量列表。'/);
    assert.ok(
      !lifecycle.includes('无法列出结果'),
      '回落模式下这句话与事实相反（列表马上就有）',
    );
  });

  it('回退计数排除无时间记录的文档（与后端 undefined 口径一致）', () => {
    assert.match(
      lifecycle,
      /if \(typeof doc\.createdAt !== 'number' && typeof doc\.updatedAt !== 'number'\) continue/,
      '无时间文档不得被算进「变更」',
    );
  });
});

describe('计数常驻：切分类时「新增/变更」数字不消失（用户反馈）', () => {
  it('timeCounts 不再因视角切换而返回 null', () => {
    // 旧实现开头是 `if (!isTimeFilter(filter)) return null`，切到 wiki 数字就消失
    assert.ok(
      !/const timeCounts = useMemo\(\(\) => \{\s*\n\s*if \(!isTimeFilter\(filter\)\) return null;/m.test(lifecycle),
      '计数不得按视角丢弃（用户要求切分类时仍显示）',
    );
    assert.match(lifecycle, /if \(changeCounts\) return changeCounts/);
  });

  it('回退路径仍只在伪分类视角成立（wiki 下 docs 是全库，算出来是假数字）', () => {
    assert.match(
      lifecycle,
      /if \(!isTimeFilter\(docsFilter\)\) return null;/,
      '无服务端计数时，非伪分类视角宁可不显示数字也不显示错的',
    );
  });
});

describe('时间选择器位置：占用排序按钮的位置，伪分类下隐藏排序', () => {
  it('时间条与排序按钮互斥渲染', () => {
    assert.match(lifecycle, /isTimeFilter\(filter\) \? \(\s*\n\s*<div className="gov-timebar"/,
      '伪分类视角渲染时间条');
    assert.match(lifecycle, /\) : \(\s*\n\s*<button className="gov-btn gov-btn--sm" onClick=\{\(\) => \{ setSortByRemain/,
      '非伪分类视角渲染排序按钮');
  });

  it('时间条在工具条内（不再独立成行）', () => {
    const toolbarIdx = lifecycle.indexOf('<div className="gov-toolbar">');
    const timebarIdx = lifecycle.indexOf('className="gov-timebar"');
    const refreshIdx = lifecycle.indexOf('onClick={() => void load()}>刷新');
    assert.ok(toolbarIdx > 0 && timebarIdx > 0 && refreshIdx > 0, '三处锚点都要存在');
    // 工具条从开到闭之间夹着「时间条」和「刷新」，即时间条已在工具条内部
    assert.ok(toolbarIdx < timebarIdx && timebarIdx < refreshIdx,
      '时间条必须在工具条内部、刷新按钮之前');
    // 独立成行的旧结构特征：时间条渲染在 </div>（工具条闭合）之后
    assert.ok(!/<\/div>\s*\n\s*\{\/\*[\s\S]{0,200}?className="gov-timebar"/.test(lifecycle),
      '时间条不应再作为工具条后的独立块渲染');
  });

  it('伪分类视角下不渲染「按剩余天数排序」', () => {
    // 两种排序会打架：时间维度自带"按变更时间倒序"
    const timeBranch = lifecycle.slice(
      lifecycle.indexOf('isTimeFilter(filter) ? ('),
      lifecycle.indexOf(') : (', lifecycle.indexOf('isTimeFilter(filter) ? (')),
    );
    assert.ok(!timeBranch.includes('按剩余天数排序'), '伪分类分支内不得出现剩余天数排序按钮');
  });
});

describe('呈现：表头与提示', () => {
  it('表头跟着已加载数据的伪分类走：新增 →「新增时间」、变更 →「变更时间」', () => {
    assert.match(lifecycle, /isTimeFilter\(docsFilter\) \? \(docsFilter === 'new' \? '新增时间' : '变更时间'\) : '最后活跃'/);
  });

  it('真分类视角仍是「最后活跃」（本次未动）', () => {
    assert.match(lifecycle, /: '最后活跃'/);
  });

  it('时间格显示绝对日期时间，取哪个字段跟着已加载数据视角变', () => {
    assert.match(lifecycle, /formatDateTime\(docsFilter === 'new' \? doc\.createdAt : doc\.updatedAt\)/);
  });

  it('切 tab 防闪帧：docs 与所属视角 docsFilter 同一 state 同帧提交，表格展示层全部跟 docsFilter', () => {
    assert.match(lifecycle, /const \[dataView, setDataView\] = useState<\{ items: GovernanceDocItem\[\]; filter: Filter \}>/);
    assert.match(lifecycle, /const \{ items: docs, filter: docsFilter \} = dataView;/);
    assert.equal((lifecycle.match(/setDataView\(\{ items: list\.items, filter \}\)/g) || []).length, 1);
    assert.doesNotMatch(lifecycle, /setDocs\(/);
    assert.match(lifecycle, /const kind = isTimeFilter\(docsFilter\) \? docsFilter : docChangeKind\(doc\);/);
    assert.match(lifecycle, /\}, \[docsFilter, rowWatermark\]\);/);
    assert.match(lifecycle, /isTimeFilter\(docsFilter\) && !timeUnsupported \?/);
    assert.match(lifecycle, /内没有\{docsFilter === 'new' \? '新增' : '变更'\}的文档/);
  });

  it('时间格不再带「新增 / 更新」徽标（表头已说明是哪类时间，徽标只是重复列名）', () => {
    const cell = lifecycle.slice(
      lifecycle.indexOf('{isTimeFilter(docsFilter) ? (\n                    <span className="gov-days'),
      lifecycle.indexOf('<td>\n                  <button\n                    className="gov-btn gov-btn--ghost'),
    );
    assert.ok(cell.length > 0, '应能截出时间格');
    assert.ok(!cell.includes('docChangeKind(doc)'), '时间格不得再用 docChangeKind 渲染徽标');
    assert.ok(!cell.includes("'更新'"), '时间格不得再出现「更新」文字');
  });

  it('无时间记录提示存在（存量 87% 老文档的真实兜底）', () => {
    assert.match(lifecycle, /篇历史文档没有时间记录，已排除/);
    assert.match(lifecycle, /undatedExcluded/);
  });

  it('空态区分「时间窗内没有」与泛化的「没有匹配」', () => {
    assert.match(lifecycle, /内没有\{docsFilter === 'new' \? '新增' : '变更'\}的文档/);
  });

  it('时间选择器有独立样式类', () => {
    assert.match(lifecycle, /className="gov-timebar"/);
    assert.match(css, /\.gov-timebar\s*\{/);
    assert.match(css, /\.gov-seg__divider\s*\{/);
    assert.match(css, /\.gov-seg__group\s*\{/);
  });
});
