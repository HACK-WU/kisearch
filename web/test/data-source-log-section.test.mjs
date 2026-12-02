/**
 * 数据源「原因与日志」卡片单测（REQ-20261202-001 / REQ-03 + REQ-06）
 *
 * 锁住的不变量：
 *   1) 只有 failed / partial 显示卡片；ok / cancelled / 无快照整区不渲染；
 *   2) 无 taskId（旧快照）不发请求、不报错，给「没有关联任务记录」的确定结论；
 *   3) 「错误码」行优先取 result.errorCode，旧快照回退扫 warnings 里形如错误码的条目，
 *      且必须跳过 info 性质的提示码（GIT_UNTRACKED_SKIPPED 这类）；
 *   4) 命令形如 `ki log <taskId>`（复用 cliCommandFor 既有口径），无 taskId 时不给命令；
 *   5) 数据源快照没有 phase 概念 ⇒ 元信息不得出现「阶段」行；
 *   6) failed 且计数全 0 时不生成概览（防「失败 0」与「失败」徽标自相矛盾）。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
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
const { buildDataSourceLogSection, buildDataSourceDetail } = await vite.ssrLoadModule('/src/lib/dataSourceDetailModel.ts');

after(async () => { await vite.close(); });

const NOW = 1_796_200_000_000;
const TASK_ID = 'ac908156-1f2e-4a3b-9c4d-5e6f7a8b9c0d';

function lastSync(overrides = {}) {
  return {
    at: NOW,
    durationMs: 5000,
    state: 'failed',
    taskId: TASK_ID,
    params: { group: null, conflictMode: 'incremental', vector: true, chunkSize: null, chunkOverlap: null },
    result: {
      files: { scanned: 0, fullScanned: 0, changed: 0, completed: 0, unchanged: 0, skipped: 0, incomplete: 0, duplicatesSkipped: 0 },
      vectorized: 0,
      fullTextIndexed: 0,
      groups: [],
      conflicts: [],
      failures: [],
    },
    pendingDelete: {
      computedAt: NOW, total: 0, overLimit: false, truncated: false,
      items: [], untouchedGroups: [], eligibleCount: 0, stale: true, staleReason: 'not-recomputed', blocked: null,
    },
    ...overrides,
  };
}

function readyLog(overrides = {}) {
  return {
    ok: true,
    taskId: TASK_ID,
    expired: false,
    logFile: 'task.log',
    head: { source: 'web', operation: 'datasource-sync', scope: 'monitor-memory', createdAt: '2026-12-02T02:02:34.823Z' },
    lines: [
      '2026-12-02T02:02:34.823Z INFO state queued',
      '2026-12-02T02:02:39.599Z ERROR failed code=VECTOR_UNAVAILABLE',
    ],
    totalLines: 12,
    rotated: false,
    bytes: 512,
    ...overrides,
  };
}

describe('可见性', () => {
  it('failed 显示', () => {
    assert.equal(buildDataSourceLogSection(lastSync(), { phase: 'idle' }, 'monitor-memory').visible, true);
  });

  it('partial 也显示', () => {
    assert.equal(buildDataSourceLogSection(lastSync({ state: 'partial' }), { phase: 'idle' }, 'm').visible, true);
  });

  it('ok 整区不渲染', () => {
    assert.equal(buildDataSourceLogSection(lastSync({ state: 'ok' }), { phase: 'idle' }, 'm').visible, false);
  });

  it('cancelled 不显示（用户主动取消，没有待查的失败原因）', () => {
    assert.equal(buildDataSourceLogSection(lastSync({ state: 'cancelled' }), { phase: 'idle' }, 'm').visible, false);
  });

  it('无快照不显示', () => {
    assert.equal(buildDataSourceLogSection(null, { phase: 'idle' }, 'm').visible, false);
  });
});

describe('元信息行', () => {
  it('优先读 result.errorCode', () => {
    const section = buildDataSourceLogSection(
      lastSync({ result: { ...lastSync().result, errorCode: 'VECTOR_UNAVAILABLE' } }),
      { phase: 'ready', log: readyLog() },
      'monitor-memory',
    );
    assert.equal(section.metaRows.find((row) => row.label === '错误码')?.value, 'VECTOR_UNAVAILABLE');
  });

  it('旧快照无 errorCode 时不显示「错误码」行（不从 warnings 猜，防把提示码当失败码）', () => {
    const section = buildDataSourceLogSection(
      lastSync({
        warnings: [
          { code: 'GIT_UNTRACKED_SKIPPED', message: '未跟踪文件不参与增量' },
          { code: 'VECTOR_UNAVAILABLE', message: '向量不可用' },
        ],
      }),
      { phase: 'ready', log: readyLog() },
      'monitor-memory',
    );
    assert.equal(
      section.metaRows.find((row) => row.label === '错误码'),
      undefined,
      'warnings 里的码形状一致，无法区分失败码与提示码，宁可不显示',
    );
  });

  it('不得出现「阶段」行（数据源快照没有 phase 概念）', () => {
    const section = buildDataSourceLogSection(lastSync(), { phase: 'ready', log: readyLog() }, 'm');
    assert.equal(section.metaRows.find((row) => row.label === '阶段'), undefined);
  });

  it('有 durationMs 时展示耗时（失败也要能看出跑了几秒）', () => {
    const section = buildDataSourceLogSection(lastSync({ durationMs: 5000 }), { phase: 'idle' }, 'm');
    assert.equal(section.metaRows.find((row) => row.label === '耗时')?.value, '5.0s');
  });

  it('台账过期时标注来源', () => {
    const section = buildDataSourceLogSection(lastSync(), { phase: 'ready', log: readyLog({ expired: true }) }, 'm');
    assert.equal(section.metaRows[0]?.label, '记录');
    assert.match(section.metaRows[0].value, /台账已过期/);
  });
});

describe('日志正文与命令', () => {
  it('ready 且有正文 → lines，可复制整段', () => {
    const section = buildDataSourceLogSection(lastSync(), { phase: 'ready', log: readyLog() }, 'm');
    assert.equal(section.body.kind, 'lines');
    assert.equal(section.body.total, 12);
    assert.match(section.copyText, /VECTOR_UNAVAILABLE/);
  });

  it('命令是 ki log <taskId>', () => {
    const section = buildDataSourceLogSection(lastSync(), { phase: 'ready', log: readyLog() }, 'm');
    assert.equal(section.command, `ki log ${TASK_ID}`);
  });

  it('无 taskId：不发请求语义的确定结论，且不给命令', () => {
    const section = buildDataSourceLogSection(
      lastSync({ taskId: undefined }),
      { phase: 'idle' },
      'm',
    );
    assert.equal(section.body.kind, 'empty');
    assert.match(section.body.notice, /没有关联的任务记录/);
    assert.doesNotMatch(section.body.notice, /读取失败/);
    assert.equal(section.command, undefined);
    assert.equal(section.copyText, null);
  });

  it('404（missing）→ empty，不显示成加载中', () => {
    const section = buildDataSourceLogSection(lastSync(), { phase: 'missing' }, 'm');
    assert.equal(section.body.kind, 'empty');
    assert.match(section.body.notice, /没有运行日志/);
  });

  it('读取失败 → error 态（正文说原因）', () => {
    const section = buildDataSourceLogSection(lastSync(), { phase: 'error', message: 'HTTP 500' }, 'm');
    assert.equal(section.body.kind, 'error');
    assert.match(section.body.notice, /HTTP 500/);
  });

  it('加载中 → loading', () => {
    assert.equal(buildDataSourceLogSection(lastSync(), { phase: 'loading' }, 'm').body.kind, 'loading');
  });
});

describe('失败态概览（防「失败 0」矛盾）', () => {
  it('failed 且计数全 0 ⇒ 不生成概览与指标', () => {
    const model = buildDataSourceDetail({
      version: 3, scope: 'monitor-memory', dir: '/tmp/m', group: null,
      conflictMode: 'incremental', conflictSuffix: '_{n}', vector: true,
      chunkSize: null, chunkOverlap: null, createdAt: NOW, updatedAt: NOW,
      lastSync: lastSync(),
    });
    assert.equal(model.summary, null, '失败空快照不得生成「完成 0 · 失败 0」概览');
    assert.deepEqual(model.metrics, []);
  });

  it('partial 有真实计数时概览照常展示', () => {
    const model = buildDataSourceDetail({
      version: 3, scope: 'monitor-memory', dir: '/tmp/m', group: null,
      conflictMode: 'incremental', conflictSuffix: '_{n}', vector: true,
      chunkSize: null, chunkOverlap: null, createdAt: NOW, updatedAt: NOW,
      lastSync: lastSync({
        state: 'partial',
        result: {
          ...lastSync().result,
          files: { scanned: 3, fullScanned: 3, changed: 3, completed: 2, unchanged: 0, skipped: 0, incomplete: 1, duplicatesSkipped: 0 },
        },
      }),
    });
    assert.equal(model.summary?.scanned, 3);
    assert.equal(model.summary?.failed, 1);
  });

  it('成功同步计数为 0（真空库）仍然展示概览', () => {
    const model = buildDataSourceDetail({
      version: 3, scope: 'empty-scope', dir: '/tmp/e', group: null,
      conflictMode: 'incremental', conflictSuffix: '_{n}', vector: true,
      chunkSize: null, chunkOverlap: null, createdAt: NOW, updatedAt: NOW,
      lastSync: lastSync({ state: 'ok' }),
    });
    assert.notEqual(model.summary, null, 'ok 态的空结果是有意义的统计，不能被隐藏');
  });
});