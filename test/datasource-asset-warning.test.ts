/**
 * datasource-asset-warning.test.ts —— 同步结果必须暴露「图片未入库」（2026-12-03）
 *
 * 背景：monitor-memory 同步后文档进去了、图全是占位块，但页面显示「成功」无任何提示。
 * 根因是导入侧把附件缺失只写进 daemon 日志，`lastSync.warnings` 里看不到。
 *
 * 覆盖：
 *   1. 源目录缺图 → `lastSync.warnings` 出现 `ASSET_MISSING`，文案带条数与路径
 *   2. 缺图**不得**把 state 改成 failed/partial（文档本体已入库，属降级而非失败）
 *   3. 图齐全时没有 ASSET_MISSING 告警（不误报）
 *
 * 运行：npx jiti test/datasource-asset-warning.test.ts
 * ★ 全程 FTS-only（vector: false），离线可跑。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, resetConfigCache } from '../src/lib/config.js';
import { addDataSource, readDataSource, syncDataSource } from '../src/lib/datasource.js';
import { closeFtsEngine } from '../src/lib/fts-client.js';
import { closeEngine } from '../src/lib/vector-client.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let root: string;
let scope: string;
let savedConfigPath: string | undefined;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-ds-asset-warn-'));
  scope = `ds-asset-warn-${process.pid}-${Math.floor(Math.random() * 1e4)}`;
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    dataDir: path.join(root, 'kb'),
    vectorDir: path.join(root, 'vector'),
    backupDir: path.join(root, 'backup'),
    scopeMode: 'default',
    scopes: { [scope]: {} },
  }), 'utf8');
  savedConfigPath = process.env.KI_CONFIG_PATH;
  process.env.KI_CONFIG_PATH = configPath;
  resetConfigCache();
});

after(async () => {
  try { await closeFtsEngine(); } catch { /* best effort */ }
  try { await closeEngine(); } catch { /* best effort */ }
  if (savedConfigPath === undefined) delete process.env.KI_CONFIG_PATH;
  else process.env.KI_CONFIG_PATH = savedConfigPath;
  resetConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function lastSyncOf() {
  const read = readDataSource(scope);
  assert.equal(read.ok, true);
  if (!read.ok) throw new Error(read.error);
  return read.record.lastSync;
}

describe('数据源同步：附件缺失可见化', () => {
  it('源目录缺图 → lastSync.warnings 出现 ASSET_MISSING 且 state 仍成功', async () => {
    // 复刻 monitor-memory/teach 的形态：md 引用了 ./assets/x.svg，但目录里只有 md
    const srcDir = path.join(root, 'src-missing');
    fs.mkdirSync(path.join(srcDir, 'teach'), { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, 'teach', '00-能力大纲.md'),
      '# 大纲\n\n![一封长信与一叠卡片的对照](./assets/intuition-overview.svg)\n',
      'utf8',
    );

    const added = await addDataSource({
      scope, dir: srcDir, type: 'directory', vector: false, config: loadConfig(),
    });
    assert.equal(added.ok, true, `登记数据源应成功：${JSON.stringify(added)}`);

    const result = await syncDataSource({ scope, config: loadConfig() });
    assert.equal(result.ok, true, `同步应成功：${JSON.stringify(result)}`);

    const sync = lastSyncOf();
    // ① 告警可见：这是本需求的核心——不再静默
    const assetWarning = (sync?.warnings ?? []).find((item) => item.code === 'ASSET_MISSING');
    assert.ok(assetWarning, `lastSync.warnings 应含 ASSET_MISSING，实际：${JSON.stringify(sync?.warnings)}`);
    assert.match(assetWarning.message, /1 张图片未入库/, '文案应给出未入库条数');
    assert.match(assetWarning.message, /intuition-overview\.svg/, '文案应给出示例路径');
    assert.match(assetWarning.message, /文档已正常导入/, '文案应说明文档本身已导入，不含糊其辞');

    // ② 不得误判失败：文档已入库，缺图属降级
    assert.ok(
      sync?.state === 'ok' || sync?.state === 'partial',
      `缺图不得把 state 改成 failed，实际 ${sync?.state}`,
    );

    // ③ 文档确实入库（证明同步本身有效，不是整体失败）
    const doc = path.join(root, 'kb', scope, 'teach', 'index.json');
    assert.ok(fs.existsSync(doc), '文档本体应已入库');
  });

  it('图片齐全 → 不产生 ASSET_MISSING（不误报）', async () => {
    const srcDir = path.join(root, 'src-ok');
    fs.mkdirSync(path.join(srcDir, 'teach', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'teach', 'assets', 'ok.png'), Buffer.concat([PNG_MAGIC, Buffer.alloc(32, 3)]));
    fs.writeFileSync(
      path.join(srcDir, 'teach', '01-代码wiki.md'),
      '# 代码\n\n![图](./assets/ok.png)\n',
      'utf8',
    );

    // 同一 scope 再挂一个数据源会冲突，改用独立 scope
    const okScope = `${scope}-ok`;
    const cfgPath = process.env.KI_CONFIG_PATH!;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.scopes[okScope] = {};
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
    resetConfigCache();

    const added = await addDataSource({
      scope: okScope, dir: srcDir, type: 'directory', vector: false, config: loadConfig(),
    });
    assert.equal(added.ok, true, `登记数据源应成功：${JSON.stringify(added)}`);

    const result = await syncDataSource({ scope: okScope, config: loadConfig() });
    assert.equal(result.ok, true, `同步应成功：${JSON.stringify(result)}`);

    const read = readDataSource(okScope);
    assert.equal(read.ok, true);
    if (!read.ok) return;
    const codes = (read.record.lastSync?.warnings ?? []).map((item) => item.code);
    assert.ok(!codes.includes('ASSET_MISSING'), `图齐全时不应报 ASSET_MISSING，实际：${JSON.stringify(codes)}`);
  });
});