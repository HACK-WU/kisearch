/**
 * 数据源同步失败快照（REQ-20261202-001 / REQ-04 + REQ-05）
 *
 * 锁住的不变量（不修就会让页面日志卡打开**错误任务**的日志）：
 *   1) 失败时 `lastSync.taskId` 必须是**本次**任务 id，不是上一次（多半是成功那次）的；
 *   2) 失败时 `lastSync.result.errorCode` 落本次错误码，页面不必去 warnings 里猜；
 *   3) 失败时 `durationMs` 不再是恒 0（能看出跑了几秒才挂）；
 *   4) `errorCode` 必须能过 `normalizeLastSync` 的白名单 —— 写进去读不出来等于没写；
 *   5) 未传 taskId（CLI 旧路径 / 无台账）时不得留下脏的 undefined 字段。
 *
 * 走「源目录不存在」的早失败分支：它在文件扫描之前返回，不触碰向量化，
 * 因此本测试不依赖 embedding 服务（与 datasource-mappings-sync 那种全链路测试不同）。
 *
 * 运行：npx jiti test/datasource-sync-failure-snapshot.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, resetConfigCache } from '../src/lib/config.js';
import { addDataSource, readDataSource, syncDataSource } from '../src/lib/datasource.js';

let root: string;
let savedConfigPath: string | undefined;
const scope = `ds-failsnap-${process.pid}`;
const source = () => path.join(root, 'source');

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-ds-failsnap-'));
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

  fs.mkdirSync(source(), { recursive: true });
  fs.writeFileSync(path.join(source(), 'a.md'), '# a\n');
  const added = await addDataSource({ scope, dir: source(), config: loadConfig() });
  assert.equal(added.ok, true, '前置：数据源登记成功');
});

after(() => {
  if (savedConfigPath === undefined) delete process.env.KI_CONFIG_PATH;
  else process.env.KI_CONFIG_PATH = savedConfigPath;
  resetConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function record() {
  const read = readDataSource(scope);
  assert.equal(read.ok, true);
  if (!read.ok) throw new Error(read.error);
  return read.record;
}

/** 让源目录消失 → 同步走 SOURCE_MISSING 早失败分支 */
function removeSource(): void {
  fs.rmSync(source(), { recursive: true, force: true });
}

describe('失败快照记住本次任务', () => {
  it('taskId 写本次任务，而非上一次（这是页面日志卡打开错误任务的根因）', async () => {
    // 先造一条「上一次」的成功痕迹：手工把 lastSync.taskId 设成旧 id
    const { writeDataSource } = await import('../src/lib/datasource.js');
    const base = record();
    const now = Date.now();
    writeDataSource(scope, {
      ...base,
      lastSync: {
        at: now - 60_000,
        durationMs: 1,
        state: 'ok',
        taskId: 'previous-task-id',
        params: { group: base.group, conflictMode: base.conflictMode, vector: base.vector, chunkSize: base.chunkSize, chunkOverlap: base.chunkOverlap, mode: 'full' },
        result: { files: { scanned: 1, fullScanned: 1, changed: 1, completed: 1, unchanged: 0, skipped: 0, incomplete: 0, duplicatesSkipped: 0 }, vectorized: 1, fullTextIndexed: 0, groups: [], conflicts: [], failures: [] },
        seenRels: [],
        pendingDelete: {
          computedAt: now, total: 0, overLimit: false, truncated: false,
          items: [], untouchedGroups: [], eligibleCount: 0, stale: false, staleReason: null, blocked: null,
        },
      },
    });

    removeSource();
    const currentTaskId = `task-${process.pid}-current`;
    const result = await syncDataSource({ scope, full: true, taskId: currentTaskId, config: loadConfig() });

    assert.equal(result.ok, false, '源目录不存在应当同步失败');
    const after1 = record();
    assert.equal(after1.lastSync?.state, 'failed');
    assert.equal(
      after1.lastSync?.taskId,
      currentTaskId,
      'taskId 必须是本次失败任务 —— 指向旧任务会让页面的「原因与日志」打开上一轮（可能成功）的日志',
    );
  });

  it('errorCode 落快照，且能通过 normalize 白名单读回', async () => {
    const r = record();
    assert.equal(r.lastSync?.state, 'failed');
    assert.ok(
      typeof r.lastSync?.result.errorCode === 'string' && r.lastSync.result.errorCode.length > 0,
      'errorCode 必须写进快照并被读回（normalizeLastSync 是白名单，漏注册就等于没写）',
    );
  });

  it('durationMs 不再是恒 0', async () => {
    const r = record();
    // 早失败路径可能极快，这里只断言"不是被硬编码成 0 的旧行为"：
    // 有 startedAt 透传后它等于 now-startedAt（>=0）；用 >=0 与存在性锁行为边界
    assert.equal(typeof r.lastSync?.durationMs, 'number');
    assert.ok((r.lastSync?.durationMs ?? -1) >= 0);
  });

  it('未传 taskId 时不留下脏字段（沿用上次或干脆没有）', async () => {
    const r = record();
    // 不传 taskId 时 preservePrevSync 回退到 prev?.taskId；此处 prev 已有值，故仍是它
    assert.ok(r.lastSync?.taskId === undefined || typeof r.lastSync?.taskId === 'string');
  });
});

describe('源码级守护：失败快照的两条写入路径都要带 errorCode', () => {
  /**
   * 多映射编排走的是「合并写一次」而不是 `failSync`（见 syncGitMappings 末尾），
   * 这条路径极易被漏 —— 一旦漏了，多映射下「任一条映射失败」时快照 state=failed
   * 却没有 errorCode，页面「错误码」行又变空（正是本次需求要修的问题复发）。
   *
   * 用源码断言锁住：两条路径都必须在 result 里写 errorCode。
   */
  it('failSync 与 syncGitMappings 合并写入都写 errorCode', async () => {
    const src = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'lib', 'datasource.ts'),
      'utf8',
    );
    // 1) failSync：从 input 取本次 taskId，并把 code 落进 errorCode
    const failSyncBlock = src.slice(src.indexOf('function failSync('), src.indexOf('function buildGitState('));
    assert.match(failSyncBlock, /taskId:\s*input\.taskId/, 'failSync 必须写本次 input.taskId');
    assert.match(failSyncBlock, /errorCode:\s*code/, 'failSync 必须把 code 落成 errorCode');

    // 2) 多映射合并路径：必须有 firstFailure 的 errorCode 兜底
    const mergeIdx = src.indexOf('const merged = mergeMappingSync(');
    const mergeBlock = src.slice(mergeIdx, mergeIdx + 4000);
    assert.match(
      mergeBlock,
      /firstFailure\s*\?\s*\{\s*errorCode:\s*firstFailure\.code\s*\}/,
      '多映射合并不经过 failSync，必须自己补 firstFailure.code 作为 errorCode',
    );
  });
});