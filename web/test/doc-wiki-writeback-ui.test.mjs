/**
 * doc-wiki-writeback-ui.test.mjs —— 「回写 Wiki」按钮的静态守卫（2026-12-07）
 *
 * 交互走查在真机做（不随仓库走），这里只挡会被"顺手清理"掉的**结构性约定**：
 *   1. 按钮只在**该库配了 wiki 回写**时渲染（未配置的库不该看到永远失败的入口）
 *   2. 只读库 / 草稿中 / 结果态置灰 —— 与「编辑文档」共用同一套写门禁，另加「编辑器开着时不许回写」
 *   3. 宽工具条与窄屏「⋯」菜单**两处节点都在**（只改一处的表现是窄屏根本点不到）
 *   4. 二次确认**先预检**再让点（写到哪 / 一致不一致必须提前说清），且确认键在草稿未收口时禁用
 *   5. 前后端契约登记齐全（两条路由 / 权限 / 只读门禁 / 写锁 op / 预检走 read 通道）
 *   6. 后端**不得**复用会触发 autoBackfill 的 writeBackToWiki
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf-8');
/** 仓库根（`web/` 的上一层）：后端源码不在 web 目录里 */
const repoRoot = path.join(root, '..');
const readServer = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');

const drawer = read('src/components/ModuleDrawer.tsx');
const dialog = read('src/components/WikiWritebackDialog.tsx');
const api = read('src/api/httpApi.ts');
const serverRoute = readServer('src/lib/mcp-http-api.ts');
const routePerm = readServer('src/lib/auth/route-permissions.ts');
const scopePolicy = readServer('src/lib/scope-policy.ts');
const coordinator = readServer('src/lib/operation-coordinator.ts');
const serverModule = readServer('src/lib/doc-wiki-writeback.ts');
const wikiSync = readServer('src/lib/wiki-sync.ts');

test('按钮只在「该库配了 wiki 回写」时渲染（未配置的库不显示，不是置灰）', () => {
  assert.ok(
    drawer.includes('const wikiWritebackAvailable = wikiHint?.configured === true;'),
    '可见性必须由正文接口下发的 wiki.configured 决定（后端按真实库算，前端不得自行推算）',
  );
  // 两处渲染条件都必须带 wikiWritebackAvailable：缺失就会在没配回写的库上冒出按钮
  const renderGuards = drawer.match(/\{wikiWritebackAvailable && group && content !== null && \(/g) ?? [];
  assert.equal(renderGuards.length, 2,
    '宽工具条与「⋯」菜单两处渲染都必须以 wikiWritebackAvailable 为前提（实际命中数不符）');
});

test('只读 / 草稿 / 结果态置灰，且三者的 title 原因不同', () => {
  assert.ok(
    drawer.includes('const wikiWritebackDisabled = docWriteDisabled || editor.isOpen;'),
    '回写禁用必须与编辑共用 docWriteDisabled，并叠加「编辑器开着」',
  );
  for (const [needle, why] of [
    ['if (scopeReadonly) return SCOPE_READONLY_BLOCKED_HINT;', '只读库要给统一提示'],
    ['if (docActionsDisabled) return \'当前显示的是检索结果，没有可回写的正文\';', '结果态要说清为什么不能写'],
    ['if (editor.isOpen) return \'请先关闭编辑器再回写', '编辑器开着要给原因'],
  ]) {
    assert.ok(drawer.includes(needle), `缺少禁用原因：${why}`);
  }
});

test('窄屏「⋯」菜单必须有入口（隐藏平铺版不等于功能可达）', () => {
  const menuBlock = drawer.slice(drawer.indexOf('ki-drawer__overflow-menu'));
  assert.ok(
    menuBlock.includes('回写 Wiki</button>'),
    '窄屏菜单必须提供回写入口 —— 只加宽工具条会让窄屏彻底点不到',
  );
  assert.ok(
    menuBlock.includes('setWikiWritebackOpen(true)'),
    '菜单项必须打开同一个确认弹窗（不得另走一条路径）',
  );
});

test('二次确认先预检，且草稿未收口时不许提交', () => {
  assert.ok(dialog.includes('precheckWikiWriteback({ scope, group, relation })'),
    '弹窗打开必须先预检（写到哪 / 一致不一致）');
  assert.ok(
    dialog.includes('|| !precheck || precheck.pendingDrafts > 0'),
    '预检没跑通或有草稿时必须禁用确认键',
  );
  // 三种文件状态必须分开说：混成一句会让用户在真正该犹豫时以为"只是同步一下"
  for (const state of ['!precheck.exists', 'precheck.diverged === null', 'precheck.diverged', '<strong>一致</strong>']) {
    assert.ok(dialog.includes(state), `缺少文件状态分支：${state}`);
  }
  // diverged 是三态：读不动时必须单列一支"无法读取比对"，不得落进"已一致"分支
  assert.ok(dialog.includes('无法读取比对'), '读不动（diverged=null）必须有独立文案，不能谎报已一致');
  // 不可撤销必须显式说 —— 这是覆盖类动作唯一的兜底告知
  assert.ok(dialog.includes('无法撤销'), '必须点明覆盖不可撤销');
});

test('Esc 在捕获阶段接住（否则阅读器的 Esc 链会连文档一起关掉）', () => {
  assert.ok(
    dialog.includes("window.addEventListener('keydown', onKeyDown, true)"),
    'Esc 必须挂在捕获阶段',
  );
  assert.ok(dialog.includes('event.stopPropagation()'), 'Esc 必须阻止冒泡到阅读器');
  /*
   * ★ 真机抓到的缺陷（2026-12-07）：阅读器的 Esc 链是「浮层开着就 return」——
   *   它自己的守卫列表里没登记这个新弹窗时，按 Esc 会**同时**关掉弹窗和阅读器
   *   （实测 URL 掉回 /browse）。弹窗侧的 stopPropagation 挡不住：两个监听都在 window 上，
   *   同阶段按注册顺序执行，阅读器先注册就先跑。所以必须在阅读器的守卫里也登记。
   */
  assert.ok(
    drawer.includes('|| moveOpen || deleteOpen || wikiWritebackOpen) return;'),
    '阅读器的 Esc 守卫必须登记 wikiWritebackOpen，否则 Esc 会连文档一起关掉',
  );
  assert.ok(
    /\}, \[[^\]]*wikiWritebackOpen[^\]]*\]\);/.test(drawer),
    'Esc effect 的依赖数组必须包含 wikiWritebackOpen（否则守卫读到的是旧值）',
  );
});

test('成功回执不得复用失败条的红色（用户实测误认为报错）', () => {
  /*
   * `savedNotice` 被「文档已保存 / 跳转链接已保存 / 回写 wiki 成功」共用，
   * 它套的是 `ki-drawer__copy-failed` —— 那条的配色是红底红字（为复制失败 / 下载失败准备的）。
   * 结果：用户点完一个成功动作，弹出一条红色横幅，第一反应是"刚才报错了"。
   */
  assert.ok(
    drawer.includes('className="ki-drawer__copy-failed ki-drawer__copy-failed--ok"'),
    '成功回执必须带 --ok 修饰类（否则红底红字，用户会误认为是报错）',
  );
  // 反向锁：真正的失败三条必须保持红色 —— 别为了"统一好看"把颜色一起改掉
  const failBlocks = drawer.match(/<div className="ki-drawer__copy-failed"[^>]*>/g) ?? [];
  assert.ok(failBlocks.length >= 3, '复制失败 / 下载失败 / 选区警告必须仍是红色失败条');
  // 样式侧：--ok 必须真的改配色，不能只加个类名不生效
  const css = fs.readFileSync(path.join(root, 'src', 'styles', 'ki.css'), 'utf-8');
  const okRule = css.match(/\.ki-drawer__copy-failed--ok\s*\{([^}]*)\}/s)?.[1] ?? '';
  assert.ok(okRule.length > 0, '缺少 .ki-drawer__copy-failed--ok 规则');
  assert.ok(okRule.includes('--ki-color-success'), '--ok 必须用成功色，不得沿用 danger');
  assert.ok(!okRule.includes('danger'), '--ok 里不得出现 danger 配色');
  // 背景必须是**明确的绿系**：`--ki-color-primary-soft`(#e8f3ed) 的 G−R 只有 11，
  // 用户实测「看不出来是成功」，所以走 mix 且比例不得低于 20%
  // （先剥掉注释再找背景行，否则注释里提到的百分比会污染断言）
  const okRuleNoComment = okRule.replace(/\/\*[\s\S]*?\*\//g, '');
  const bgLine = okRuleNoComment.split('\n').find((line) => line.trim().startsWith('background:')) ?? '';
  assert.ok(bgLine.includes('color-mix') && bgLine.includes('--ki-color-success'),
    '--ok 背景必须是「成功色 + surface」的 mix（不能是中性色或 danger）');
  const pct = Number(bgLine.match(/--ki-color-success\)?\s*(\d+)%/)?.[1] ?? '0');
  assert.ok(pct >= 20, `--ok 背景混合比例过低（${pct}%），白底上读不出绿色`);
});

test('成功后回调异常不得被描述成"回写失败"（文件其实已写入）', () => {
  /*
   * `onWritten` / `onClose` 抛错时文件**已经写成功**。若与写请求共用同一个 catch，
   * 用户会看到「回写失败」并去重试 —— 而实际 wiki 已被覆盖，重试是第二次覆盖。
   */
  assert.ok(dialog.includes('let written = false;'), '必须记录"已写入"这一既成事实');
  assert.ok(dialog.includes('written = true;'), '写入成功后立即置位');
  assert.ok(dialog.includes("console.error('[wiki-writeback] 成功回执渲染失败（文件已写入）'"),
    '回调异常要单独捕获并如实说明文件已写入');
  assert.ok(/if \(!written\) setBusy\(false\)/.test(dialog), '已关闭时不再对已卸载组件 setState');
});

test('回执文案只说结果，不贴完整路径', () => {
  assert.ok(drawer.includes("showSavedNotice('✓ 回写成功')"), '回执应为「✓ 回写成功」（✓ 与全站成功态一致）');
  assert.ok(
    !drawer.includes('已回写 wiki：${result.file}'),
    '不得把完整落点路径塞进回执（长路径会把提示条撑成两行，且落点在确认弹窗已给过）',
  );
});

test('成功回执 2 秒消失（用户拍板，原 3.5s 太久）', () => {
  assert.ok(drawer.includes('const SAVED_NOTICE_MS = 2000;'), '停留时长必须是常量 2000ms');
  assert.ok(drawer.includes('}, SAVED_NOTICE_MS);'), '定时器必须引用该常量（写死字面量会让下一处漏改）');
  // 反向锁：旧的 3.5s 不得残留 —— 两条路径（字面量 / 注释）都要查
  assert.ok(!/},\s*3500\);/.test(drawer), '不得残留 3500ms 字面量');
  assert.ok(!drawer.includes('3.5s 后自动消失'), '注释也要同步改，否则下一个人会照旧值改回去');
});

test('选区提示同样收到 2 秒（与成功回执对齐）', () => {
  assert.ok(drawer.includes('const SELECTION_WARNING_MS = 2000;'), '选区提示时长必须是常量 2000ms');
  assert.ok(drawer.includes('}, SELECTION_WARNING_MS);'), '选区提示定时器必须引用该常量');
  // 反向锁：旧 3s 不得残留在 setTimeout 里
  assert.ok(!/selectionWarningTimer\.current = window\.setTimeout\([\s\S]{0,200}?\},\s*3000\);/.test(drawer),
    '选区提示不得残留 3000ms');
});

test('前端 API 封装与后端字段集对齐', () => {
  for (const field of ['file', 'exists', 'diverged', 'kbBytes', 'pendingDrafts']) {
    assert.ok(
      new RegExp(`\\b${field}\\b`).test(api.slice(api.indexOf('WikiWritebackPrecheckResponse'))),
      `预检响应类型缺字段：${field}`,
    );
  }
  // 正文响应要带 wiki 判定（旧 daemon 不返回 ⇒ 前端不显示按钮）
  const docContent = api.slice(api.indexOf('export interface DocContentResponse'), api.indexOf('export interface DocContentResponse') + 2000);
  assert.ok(docContent.includes('wiki?:'), 'DocContentResponse 缺 wiki 判定字段');
  assert.ok(
    drawer.includes('setWikiHint(res.wiki ?? null)'),
    '阅读器必须消费 fetcher 回来的 wiki 判定（否则按钮永远不出现）',
  );
});

test('后端契约登记齐全：两条路由 / 权限 / 只读门禁 / 写锁 / read 通道', () => {
  assert.ok(
    serverRoute.includes("if (p === '/doc/wiki-writeback' && req.method === 'GET')"),
    '缺预检路由',
  );
  assert.ok(
    serverRoute.includes("if (p === '/doc/wiki-writeback' && req.method === 'POST')"),
    '缺执行路由',
  );
  assert.ok(routePerm.includes("exact('GET', '/doc/wiki-writeback', 'permission', 'knowledge.read')"),
    '预检路由未登记权限（未登记即 404，按钮永远弹不出预检）');
  assert.ok(routePerm.includes("exact('POST', '/doc/wiki-writeback', 'permission', 'knowledge.write')"),
    '执行路由未登记写权限');
  assert.ok(scopePolicy.includes("'doc-wiki-writeback',"),
    '写锁 op 未进 BLOCKED_OPS（只读库就能绕过门禁覆盖文件）');
  assert.ok(coordinator.includes("'doc-wiki-writeback-read',"),
    '预检未登记为 read 通道（导入进行中会干等写锁）');
  assert.ok(serverRoute.includes("withScopeWriteLock(scope, 'doc-wiki-writeback'"),
    '执行必须持 scope 写锁');
});

test('后端不得复用会触发 autoBackfill 的 writeBackToWiki', () => {
  assert.ok(
    serverModule.includes("import { overwrite } from './wiki-sync.js';"),
    '应使用不带 autoBackfill 的 overwrite',
  );
  assert.ok(
    !serverModule.includes('writeBackToWiki'),
    '禁止调 writeBackToWiki —— 它会在 wiki 目录为空时补齐整库，点一次写出上百个文件',
  );
  assert.ok(
    wikiSync.includes('export function overwrite('),
    'overwrite 入口缺失',
  );
  // 反向锁：overwrite 的实现里不得出现 autoBackfill 字样（防止日后"统一成一个函数"时被合回去）
  const body = wikiSync.slice(wikiSync.indexOf('export function overwrite('));
  const overwriteBody = body.slice(0, body.indexOf('\n}\n') + 3);
  assert.ok(!overwriteBody.includes('autoBackfill'), 'overwrite 内部不得出现 autoBackfill');
});
