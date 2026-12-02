/**
 * taskDetailModel.progressOf 回归测试 —— 终态任务不得显示"残留进度百分比"
 *
 * 背景（2026-12-02 实测缺陷）：数据源同步成功后，页面仍显示「完成 18%」。
 * 任务台账记录为 `state=succeeded / progress={done:587,total:3290} / result=null`：
 *   - 终态无 result 时旧实现退回 `percentOf()`，拿最后一次进度快照算百分比；
 *   - 而该快照是"切阶段那一刻"的瞬时值，且多轮扫描（数据源多子目录逐次扫描）
 *     会把计数累加进同一个 total，done/total 不同源 ⇒ 18% 与事实相反。
 *
 * 契约：
 *   1. 终态且无 result → 不显示进度、不给百分比，只给如实的收尾文案；
 *   2. 终态且有 result → 由结果段承载，进度/文案均为空；
 *   3. 运行中 → 百分比与「阶段 done/total 单位」照常显示（不得误伤）。
 *
 * 运行：npx jiti test/task-detail-progress.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskDetail } from '../web/src/lib/taskDetailModel.js';

const BASE = {
  id: 'task-1',
  scope: 'some-scope',
  operation: 'import',
  createdAt: 1_700_000_000_000,
  startedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_060_000,
  phase: 'persist',
  progress: { phase: 'persist', done: 587, total: 3290 },
};

function detail(over: Record<string, unknown>) {
  return buildTaskDetail({ ...BASE, ...over } as never);
}

describe('终态任务不显示残留进度百分比', () => {
  it('succeeded 且无 result：不显示进度、percent=null（复现 18% 缺陷）', () => {
    const d = detail({ state: 'succeeded' });
    assert.equal(d.showProgress, false, '终态不得显示进度条');
    assert.equal(d.progressPercent, null, '不得拿残留快照算百分比（此前为 18）');
    assert.doesNotMatch(d.progressText, /%/, '文案里不得出现百分比');
    assert.equal(d.progressText, '已完成（无结果明细）');
  });

  it('partial 且无 result：同样不给百分比', () => {
    const d = detail({ state: 'partial' });
    assert.equal(d.showProgress, false);
    assert.equal(d.progressPercent, null);
    assert.equal(d.progressText, '部分完成（无结果明细）');
  });

  it('failed 且无 result：文案点明失败阶段，不给百分比', () => {
    const d = detail({ state: 'failed' });
    assert.equal(d.showProgress, false);
    assert.equal(d.progressPercent, null);
    assert.equal(d.progressText, '失败于写入');
  });

  it('cancelled 且无 result：文案为已取消，不给百分比', () => {
    const d = detail({ state: 'cancelled' });
    assert.equal(d.showProgress, false);
    assert.equal(d.progressPercent, null);
    assert.equal(d.progressText, '已取消');
  });

  it('终态且有 result：由结果段承载，进度与文案均为空', () => {
    const d = detail({
      state: 'succeeded',
      result: {
        files: {
          scanned: 1, fullScanned: 1, changed: 1, completed: 1,
          unchanged: 0, skipped: 0, incomplete: 0, duplicatesSkipped: 0,
        },
        vectorized: 1, fullTextIndexed: 0, groups: [], conflicts: [], failures: [],
      },
    });
    assert.equal(d.showProgress, false);
    assert.equal(d.progressPercent, null);
    assert.equal(d.progressText, '');
  });
});

describe('运行中任务的进度不受影响', () => {
  it('vectorize：显示百分比与「段」单位', () => {
    const d = detail({
      state: 'running',
      phase: 'vectorize',
      progress: { phase: 'vectorize', done: 50, total: 200 },
    });
    assert.equal(d.showProgress, true);
    assert.equal(d.progressPercent, 25);
    assert.equal(d.progressText, '向量化 50/200 段');
  });

  it('scan：显示百分比与「篇」单位', () => {
    const d = detail({
      state: 'running',
      phase: 'scan',
      progress: { phase: 'scan', done: 3, total: 4 },
    });
    assert.equal(d.showProgress, true);
    assert.equal(d.progressPercent, 75);
    assert.equal(d.progressText, '扫描 3/4 篇');
  });

  it('persist：只给「写入元数据」文案，不显示进度条', () => {
    const d = detail({
      state: 'running',
      phase: 'persist',
      progress: { phase: 'persist', done: 1, total: 1 },
    });
    assert.equal(d.showProgress, false);
    assert.equal(d.progressText, '写入元数据');
  });
});