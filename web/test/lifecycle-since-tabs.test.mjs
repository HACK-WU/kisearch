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
    assert.match(lifecycle, /\.\.\.\(timeScoped \? \{ change: filter \} : \{\}\)/);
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

describe('tab 条：已移除「全部」，默认停在 wiki', () => {
  it('不再渲染「全部」tab', () => {
    assert.ok(
      !/\['all', `全部 \$\{counts\.all\}`\]/.test(lifecycle),
      '「全部」与 wiki 数字重复、点了没变化，应移除',
    );
  });

  it('默认 filter 为 wiki（否则三个 tab 都没选中）', () => {
    assert.match(lifecycle, /useState<Filter>\('wiki'\)/);
  });

  it('三个真分类 tab 仍在', () => {
    assert.match(lifecycle, /\['event', `事件 \$\{counts\.event\}`\]/);
    assert.match(lifecycle, /\['temp', `临时 \$\{counts\.temp\}`\]/);
    assert.match(lifecycle, /\['wiki', `wiki \$\{counts\.wiki\}`\]/);
  });
});

describe('过滤归属：服务端过滤后不再前端二次筛', () => {
  it('伪分类视角直接取 docs，不再 filter(lifecycle)', () => {
    assert.match(lifecycle, /filter === 'all' \|\| isTimeFilter\(filter\)/);
    assert.match(lifecycle, /\? docs\s*\n\s*: docs\.filter\(\(d\) => d\.lifecycle === filter\)/);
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

describe('旧 daemon 兼容：不支持时不得把全库列表当成筛选结果', () => {
  it('响应无 changeCounts 即认定后端不支持时间参数', () => {
    assert.match(lifecycle, /const backendNoTime = !list\.changeCounts/);
    assert.match(lifecycle, /if \(backendNoTime && timeScoped\) \{[\s\S]{0,200}?setDocs\(\[\]\)/,
      '旧后端会静默忽略 since，伪分类视角下必须清空列表而不是展示全库');
    assert.match(lifecycle, /当前后端版本不支持按时间筛选文档/);
  });

  it('wiki/临时/事件 视角不因后端不支持而清空（那些视角本来就是全库）', () => {
    // 闸门条件是 backendNoTime && timeScoped，缺了 timeScoped 会把正常视角也清空
    assert.match(lifecycle, /backendNoTime && timeScoped/);
  });

  it('不支持时禁用时间档位按钮（避免反复点击只弹同一句报错）', () => {
    assert.match(lifecycle, /const \[timeUnsupported, setTimeUnsupported\] = useState\(false\)/);
    assert.match(lifecycle, /disabled=\{timeUnsupported\}/);
  });

  it('load 开头清掉上一条提示（否则旧报错会挂在新视角上）', () => {
    assert.match(lifecycle, /const load = useCallback\(async \(\) => \{\s*\n\s*try \{\s*\n(?:\s*\/\*[\s\S]*?\*\/\s*\n)?\s*setMessage\(null\);/,
      '换视角时必须先清 message');
  });

  it('后端不支持时，提示条与空态不得出现"共 0 篇 / 没有"这类矛盾说法', () => {
    // 提示条：不支持时整条不渲染
    assert.match(lifecycle, /isTimeFilter\(filter\) && !timeUnsupported \?/,
      '不支持时提示条应整条隐藏，否则与红色错误并列互相矛盾');
    // 空态：不支持时改口为"无法列出结果"
    assert.match(lifecycle, /timeUnsupported\s*\n?\s*\? '当前后端不支持按时间筛选，无法列出结果。'/,
      '空态不能把"读不到"说成"没有"');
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
      /if \(!isTimeFilter\(filter\)\) return null;/,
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
  it('伪分类视角表头改为「变更时间」', () => {
    assert.match(lifecycle, /isTimeFilter\(filter\) \? '变更时间' : '最后活跃'/);
  });

  it('无时间记录提示存在（存量 87% 老文档的真实兜底）', () => {
    assert.match(lifecycle, /篇历史文档没有时间记录，已排除/);
    assert.match(lifecycle, /undatedExcluded/);
  });

  it('空态区分「时间窗内没有」与泛化的「没有匹配」', () => {
    assert.match(lifecycle, /内没有\{filter === 'new' \? '新增' : '变更'\}的文档/);
  });

  it('时间选择器有独立样式类', () => {
    assert.match(lifecycle, /className="gov-timebar"/);
    assert.match(css, /\.gov-timebar\s*\{/);
    assert.match(css, /\.gov-seg__divider\s*\{/);
    assert.match(css, /\.gov-seg__group\s*\{/);
  });
});