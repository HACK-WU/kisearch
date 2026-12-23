/**
 * wiki-sync-column.test.mjs —— 总览主表「Wiki 回写」列渲染模型与行内入口守卫（REQ-20261223-001）
 *
 * 锁住的契约：
 *   1. 状态口径复用 `describeWikiSync`（tone / 未开启 / 旧 daemon 的 `—`）
 *   2. 权限只认「管理员本人」（authContext.isAdmin → source==='local' 或 user.role==='admin'），
 *      不得用 `can('ops.write')`（Token 身份不该看到入口）
 *   3. 有数据源的 scope：入口可见但置灰 + 互斥原因
 *   4. 前端接入点齐全（主表第 8 列、弹窗来自 preview、开启后 invalidate scopeList）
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
const read = (...segments) => fs.readFileSync(path.join(webRoot, ...segments), 'utf8');
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const { wikiColumnModelOf } = await vite.ssrLoadModule('/src/lib/wikiSyncColumn.ts');
after(async () => vite.close());

const DIR = '/data/wiki/demo';

describe('wikiColumnModelOf（主表第 8 列）', () => {
  it('已显式配置 wikiSync → 路径缩略 + hover 完整路径，无开启按钮', () => {
    const m = wikiColumnModelOf({ ws: { enabled: true, writableDir: DIR, writableFrom: 'wiki-sync' }, isAdmin: true, hasDatasource: false });
    assert.equal(m.tone, 'ok');
    assert.equal(m.label, DIR);
    assert.equal(m.showPath, true);
    assert.match(m.title, new RegExp(DIR.replace(/\//g, '\\/')));
    assert.equal(m.showEnableButton, false);
  });

  it('导入源落点 → 显示路径并说明来源差异', () => {
    const m = wikiColumnModelOf({ ws: { enabled: true, writableDir: DIR, writableFrom: 'source' }, isAdmin: true, hasDatasource: false });
    assert.equal(m.showPath, true);
    assert.match(m.title, /导入源/);
    assert.equal(m.showEnableButton, false);
  });

  it('开启但无可用目录 → 显示 ⚠ 无可用目录，不给入口', () => {
    const m = wikiColumnModelOf({ ws: { enabled: true, writableDir: null, writableFrom: null }, isAdmin: true, hasDatasource: false });
    assert.equal(m.label, '⚠ 无可用目录');
    assert.equal(m.showEnableButton, false);
  });

  it('旧 daemon 无 wikiSync 字段 → `—`，不误显示「未开启」', () => {
    const m = wikiColumnModelOf({ ws: null, isAdmin: true, hasDatasource: false });
    assert.equal(m.label, '—');
    assert.equal(m.showEnableButton, false);
  });

  it('未开启 + 管理员 + 无数据源 → 未开启 + 可点一键开启', () => {
    const m = wikiColumnModelOf({ ws: { enabled: false, writableDir: null, writableFrom: null }, isAdmin: true, hasDatasource: false });
    assert.equal(m.label, '未开启');
    assert.equal(m.showEnableButton, true);
    assert.equal(m.enableDisabled, false);
  });

  it('未开启 + 管理员 + 有数据源 → 按钮置灰并给互斥原因', () => {
    const m = wikiColumnModelOf({ ws: { enabled: false, writableDir: null, writableFrom: null }, isAdmin: true, hasDatasource: true });
    assert.equal(m.showEnableButton, true);
    assert.equal(m.enableDisabled, true);
    assert.match(String(m.enableDisabledReason), /数据源/);
  });

  it('未开启 + 非管理员 → 不显示入口', () => {
    const m = wikiColumnModelOf({ ws: { enabled: false, writableDir: null, writableFrom: null }, isAdmin: false, hasDatasource: false });
    assert.equal(m.showEnableButton, false);
    assert.match(String(m.note), /仅管理员/);
  });
});

describe('接入点守卫', () => {
  const page = read('src', 'pages', 'DashboardPage.tsx');
  const auth = read('src', 'lib', 'authContext.tsx');
  const dialog = read('src', 'components', 'WikiSyncEnableDialog.tsx');
  const api = read('src', 'api', 'httpApi.ts');

  it('authContext.isAdmin 按 source==="local" 或 session+admin 判定，不用 can("ops.write")', () => {
    assert.match(auth, /state\.source === 'local'/);
    assert.match(auth, /state\.source === 'session' && state\.user\?\.role === 'admin'/);
    // 只查实现行（注释中解释「不要用 ops.write」是允许的）：isAdmin 赋值行里不得出现 can('ops.write')
    const isAdminAssign = auth.split('\n').filter((line) => /const isAdmin\s*=/.test(line) || /^\s*isAdmin:/.test(line));
    assert.ok(isAdminAssign.length > 0, '未找到 isAdmin 定义');
    assert.ok(isAdminAssign.every((line) => !line.includes("can('ops.write')") && !line.includes('can("ops.write")')),
      'isAdmin 不得由 ops.write 能力推导');
  });

  it('主表渲染 Wiki 回写列（第 8 列）与 WikiSyncCell，且不拼在第二张表', () => {
    assert.ok(page.includes('label="Wiki 回写"'), '主表表头缺可排序的「Wiki 回写」（SortTh）');
    assert.ok(page.includes('sortKey="wiki"'), '主表「Wiki 回写」表头应可排序（sortKey="wiki"）');
    assert.equal((page.match(/<WikiSyncCell/g) ?? []).length, 2, '主表与「显示注册 scope」表都应复用同一 WikiSyncCell');
    assert.ok(page.includes('colSpan={8}'), '主表空态 colSpan 应为 8');
    assert.ok(page.includes('wikiColumnModelOf'), '应消费纯函数列模型');
  });

  it('按 Wiki 回写排序：已开启（enabled+writableDir）排最上；升序反转；同值按文档数次键', async () => {
    const { buildScopeRows } = await vite.ssrLoadModule('/src/lib/scopeUsageTable.ts');
    const list = [
      { scope: 'off-a', kb: true, vector: true, wikiCount: 5, wikiSync: { enabled: false, writableDir: null, writableFrom: null } },
      { scope: 'on-a', kb: true, vector: true, wikiCount: 2, wikiSync: { enabled: true, writableDir: '/w/a', writableFrom: 'wiki-sync' } },
      { scope: 'on-b', kb: true, vector: true, wikiCount: 9, wikiSync: { enabled: true, writableDir: '/w/b', writableFrom: 'wiki-sync' } },
      { scope: 'off-b', kb: true, vector: true, wikiCount: 1, wikiSync: { enabled: false, writableDir: null, writableFrom: null } },
      { scope: 'legacy', kb: true, vector: true, wikiCount: 3, wikiSync: undefined },
    ];
    const desc = buildScopeRows(list, { sortKey: 'wiki', sortDir: 'desc' }).map((r) => r.scope);
    assert.deepEqual(desc.slice(0, 2).sort(), ['on-a', 'on-b'], '已开启的两个应排在最上面');
    assert.ok(desc.indexOf('off-a') > desc.indexOf('on-b'));
    assert.ok(desc.indexOf('off-b') > desc.indexOf('on-b'));
    // 同值次键：文档数降序（on-b 9 > on-a 2）
    assert.deepEqual(desc.slice(0, 2), ['on-b', 'on-a']);
    const asc = buildScopeRows(list, { sortKey: 'wiki', sortDir: 'asc' }).map((r) => r.scope);
    assert.deepEqual(asc.slice(0, 3).sort(), ['legacy', 'off-a', 'off-b'], '升序时未开启的排上面（已开启的两个在末尾）');
    assert.equal(asc[asc.length - 1], 'on-a');
  });

  it('弹窗先调用 preview 端点，再调用 enable；确认前展示目标路径与副作用', () => {
    assert.ok(api.includes('/api/wiki-sync/preview?'), 'httpApi 缺 preview 封装');
    assert.ok(api.includes("'/api/wiki-sync/enable'"), 'httpApi 缺 enable 封装');
    assert.ok(api.includes("'/api/wiki-sync/export'"), 'httpApi 缺重试导出封装');
    assert.ok(dialog.includes('previewWikiSyncEnable'), '弹窗应先预检');
    assert.ok(dialog.includes('enableWikiSync'), '弹窗应调用开启');
    assert.ok(dialog.includes('已存在的同名文件不会覆盖'), '弹窗应说明导出不覆盖同名文件');
    assert.ok(dialog.includes('自动解除该库的只读状态'), '弹窗应提示只读解除副作用');
  });

  it('开启成功后刷新 scopeList 与 tasks', () => {
    assert.match(page, /invalidateQueries\(\{ queryKey: \['scopeList'\] \}\)/);
    assert.match(page, /invalidateQueries\(\{ queryKey: \['tasks'\] \}\)/);
    assert.ok(page.includes('onEnabled'), '弹窗需回传开启结果');
  });
});
