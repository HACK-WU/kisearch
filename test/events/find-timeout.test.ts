/**
 * find-timeout.test.ts —— 「AI 查找」硬超时统一计算（REQ-20261222-003 · S-01）
 *
 * 守三件事：
 *   ① 生效查找超时 = min(find.timeoutMs（缺省 60s）, 部署级 cap（缺省 300s）)；
 *   ② `ki_event_create` 工具超时 = 生效查找超时 + 20s；
 *   ③ 非法 / 缺省值不抛错、走默认兜底（与「以页面设置为准」的 bug 修复同源）。
 *
 * 运行：npx jiti test/events/find-timeout.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  FIND_WAIT_GRACE_MS,
  resolveEventCreateTimeoutMs,
  resolveFindHardTimeoutMs,
} from '../../src/lib/events/find-timeout.js';
import { FIND_DEFAULT_TIMEOUT_MS } from '../../src/lib/chat/prompt-config.js';
import { DEFAULT_RECALL_CONFIG } from '../../src/lib/recall/limits.js';

describe('① resolveFindHardTimeoutMs', () => {
  it('默认：find 缺省（undefined）→ 60s；cap 默认 300s → 60s', () => {
    assert.equal(resolveFindHardTimeoutMs(undefined, DEFAULT_RECALL_CONFIG), 60_000);
    assert.equal(resolveFindHardTimeoutMs({}, DEFAULT_RECALL_CONFIG), FIND_DEFAULT_TIMEOUT_MS);
  });

  it('页面把 find.timeoutMs 设为 10s / 300s 时按设置生效（不再固定 45s）', () => {
    assert.equal(resolveFindHardTimeoutMs({ timeoutMs: 10_000 }, DEFAULT_RECALL_CONFIG), 10_000);
    assert.equal(resolveFindHardTimeoutMs({ timeoutMs: 300_000 }, DEFAULT_RECALL_CONFIG), 300_000);
    assert.equal(resolveFindHardTimeoutMs({ timeoutMs: 20_000 }, DEFAULT_RECALL_CONFIG), 20_000);
  });

  it('部署级 cap 更小时取 min(find.timeoutMs, cap)', () => {
    assert.equal(resolveFindHardTimeoutMs({ timeoutMs: 60_000 }, { hardTimeoutMs: 15_000 }), 15_000);
    assert.equal(resolveFindHardTimeoutMs({ timeoutMs: 10_000 }, { hardTimeoutMs: 15_000 }), 10_000);
  });

  it('非法 / 缺省值兜底不抛错：timeoutMs 为 0 / 负数 / NaN / 非数字 → 回退默认 60s', () => {
    for (const bad of [0, -1, NaN, Infinity, '60000' as unknown as number, null as unknown as number]) {
      assert.equal(
        resolveFindHardTimeoutMs({ timeoutMs: bad }, DEFAULT_RECALL_CONFIG),
        FIND_DEFAULT_TIMEOUT_MS,
        `timeoutMs=${String(bad)} 应回退默认 60s`,
      );
    }
    for (const badCap of [0, -1, NaN, Infinity]) {
      assert.equal(
        resolveFindHardTimeoutMs({ timeoutMs: 20_000 }, { hardTimeoutMs: badCap }),
        20_000,
        `cap=${String(badCap)} 应回退默认 cap 300s，结果取 find 值 20s`,
      );
    }
  });
});

describe('② resolveEventCreateTimeoutMs', () => {
  it('工具超时 = 生效查找超时 + FIND_WAIT_GRACE_MS(20s)：默认 60+20=80s', () => {
    assert.equal(FIND_WAIT_GRACE_MS, 20_000);
    assert.equal(resolveEventCreateTimeoutMs(undefined, DEFAULT_RECALL_CONFIG), 80_000);
    assert.equal(resolveEventCreateTimeoutMs({ timeoutMs: 10_000 }, DEFAULT_RECALL_CONFIG), 30_000);
    assert.equal(resolveEventCreateTimeoutMs({ timeoutMs: 300_000 }, DEFAULT_RECALL_CONFIG), 320_000);
  });

  it('cap 生效时同样基于 min 计算：find 60s + cap 15s → 15s + 20s = 35s', () => {
    assert.equal(resolveEventCreateTimeoutMs({ timeoutMs: 60_000 }, { hardTimeoutMs: 15_000 }), 35_000);
  });
});
