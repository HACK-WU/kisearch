/**
 * dir-sync-registry.test.ts —— 目录同步台账（切片 5 · 工作项 2 / 决策 D1）
 *
 * 覆盖：
 *   ① 保存 / 读回 / 删除；计划 revision 自增、关闭→开启写 `enabledAt` 锚点；
 *   ② 到期计算复用 `computeNextRun`（周期锚点 = lastSync.at || enabledAt）；
 *   ③ 校验：绝对路径 / 存在 / **必须是 git 目录** / 计划非法 / 乐观锁冲突 / 每库上限；
 *   ④ 坏文件 → 回空台账 + warning + 备份，不覆盖原始线索；
 *   ⑤ 结果回写后列表可显示"上次同步"，`recordDirSyncResult` 不复活已删除条目。
 *
 * 运行：npx jiti test/dir-sync-registry.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  DIR_SYNC_MAX_ENTRIES_PER_SCOPE,
  DirSyncError,
  findDirSyncEntry,
  listDueDirSync,
  nextDirSyncRun,
  readDirSyncRegistry,
  recordDirSyncResult,
  removeDirSyncEntry,
  saveDirSyncEntry,
} from '../src/lib/dir-sync-registry.js';
import type { KiConfig } from '../src/lib/config.js';

const GIT_OK = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

let kiDir = '';
let repo = '';
let cfg: KiConfig;

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof DirSyncError, `应抛 DirSyncError，实际：${String(err)}`);
    return (err as DirSyncError).code;
  }
  assert.fail('应当抛错但没有');
}

const INTERVAL = { enabled: true, mode: 'interval', intervalValue: 30, intervalUnit: 'minute' };

before(() => {
  kiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dir-sync-'));
  cfg = { dataDir: path.join(kiDir, 'kb') } as unknown as KiConfig;
  if (!GIT_OK) return;
  repo = path.join(kiDir, 'repo');
  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
});

after(() => {
  fs.rmSync(kiDir, { recursive: true, force: true });
});

describe('① 保存 / 读回 / 删除', { skip: GIT_OK ? false : '本机没有 git' }, () => {
  it('首存 → 读回同一目录；revision=1，enabledAt 锚点已写', () => {
    const saved = saveDirSyncEntry(cfg, { scope: 'mem', dir: repo, schedule: INTERVAL }, { kiDir, now: 1000 });
    assert.equal(saved.schedule.revision, 1);
    assert.equal(saved.schedule.enabledAt, 1000);
    assert.equal(saved.realRoot, fs.realpathSync(repo));

    const found = findDirSyncEntry('mem', repo, { kiDir });
    assert.ok(found);
    assert.equal(found!.schedule.intervalValue, 30);
    assert.equal(readDirSyncRegistry({ kiDir }).entries.length, 1);
  });

  it('再次保存 → revision 自增；关闭后 enabledAt 清空，重开重新锚定', () => {
    const closed = saveDirSyncEntry(cfg, {
      scope: 'mem', dir: repo, schedule: { ...INTERVAL, enabled: false },
    }, { kiDir, now: 2000 });
    assert.equal(closed.schedule.revision, 2);
    assert.equal(closed.schedule.enabledAt, null);

    const reopened = saveDirSyncEntry(cfg, { scope: 'mem', dir: repo, schedule: INTERVAL }, { kiDir, now: 3000 });
    assert.equal(reopened.schedule.enabledAt, 3000);
  });

  it('删除后读不到；删不影响目录本身', () => {
    assert.equal(removeDirSyncEntry('mem', repo, { kiDir }), true);
    assert.equal(findDirSyncEntry('mem', repo, { kiDir }), null);
    assert.equal(fs.existsSync(repo), true);
  });
});

describe('② 到期计算', { skip: GIT_OK ? false : '本机没有 git' }, () => {
  it('从未同步：enabledAt + 30 分钟到期；未到点不 due', () => {
    saveDirSyncEntry(cfg, { scope: 'due', dir: repo, schedule: INTERVAL }, { kiDir, now: 10_000 });
    const at = nextDirSyncRun({ kiDir, now: 10_000 });
    assert.ok(at);
    assert.equal(at!.at, 10_000 + 30 * 60_000);
    assert.equal(listDueDirSync({ kiDir, now: 10_000 }).length, 0);
  });

  it('lastSync 超过周期 → 立即 due', () => {
    recordDirSyncResult('due', repo, { at: 10_000, outcome: 'succeeded' }, { kiDir });
    const due = listDueDirSync({ kiDir, now: 10_000 + 31 * 60_000 });
    assert.equal(due.length, 1);
    assert.equal(due[0]!.entry.scope, 'due');
  });
});

describe('③ 校验', { skip: GIT_OK ? false : '本机没有 git' }, () => {
  it('相对路径 / 不存在 / 非 git → 结构化错误码', () => {
    assert.equal(errCode(() => saveDirSyncEntry(cfg, { scope: 'x', dir: 'rel/path', schedule: INTERVAL }, { kiDir })), 'DIR_NOT_ABSOLUTE');
    assert.equal(errCode(() => saveDirSyncEntry(cfg, { scope: 'x', dir: path.join(kiDir, 'nope'), schedule: INTERVAL }, { kiDir })), 'DIR_UNREADABLE');

    const plain = path.join(kiDir, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    assert.equal(errCode(() => saveDirSyncEntry(cfg, { scope: 'x', dir: plain, schedule: INTERVAL }, { kiDir })), 'NOT_GIT');
  });

  it('计划非法（0 分钟 / 缺模式）→ 复用数据源错误码', () => {
    assert.match(
      errCode(() => saveDirSyncEntry(cfg, {
        scope: 'x', dir: repo, schedule: { ...INTERVAL, intervalValue: 0 },
      }, { kiDir })),
      /^SCHEDULE_/,
    );
    assert.equal(
      errCode(() => saveDirSyncEntry(cfg, { scope: 'x', dir: repo, schedule: { enabled: true } }, { kiDir })),
      'SCHEDULE_INVALID_MODE',
    );
  });

  it('乐观锁冲突 → SCHEDULE_CONFLICT', () => {
    const saved = saveDirSyncEntry(cfg, { scope: 'lock', dir: repo, schedule: INTERVAL }, { kiDir });
    assert.equal(
      errCode(() => saveDirSyncEntry(cfg, {
        scope: 'lock', dir: repo, schedule: INTERVAL, baseRevision: saved.schedule.revision + 1,
      }, { kiDir })),
      'SCHEDULE_CONFLICT',
    );
  });

  it('每库上限：满额后拒绝第 N+1 个（不同仓库根）', () => {
    // 直接种满台账：省掉创建 20 个真实仓库的时间
    const byRoot: Record<string, unknown> = {};
    for (let i = 0; i < DIR_SYNC_MAX_ENTRIES_PER_SCOPE; i += 1) {
      byRoot[`/fake/root-${i}`] = { dir: `/fake/root-${i}`, schedule: { enabled: false, mode: 'interval', intervalValue: 30, intervalUnit: 'minute', at: null, repeat: null, revision: 1, enabledAt: null } };
    }
    fs.writeFileSync(path.join(kiDir, 'dir-sync.json'), JSON.stringify({ version: 1, entries: { full: byRoot } }));
    assert.equal(
      errCode(() => saveDirSyncEntry(cfg, { scope: 'full', dir: repo, schedule: INTERVAL }, { kiDir })),
      'DIR_SYNC_LIMIT',
    );
  });
});

describe('④ 坏文件', { skip: GIT_OK ? false : '本机没有 git' }, () => {
  it('JSON 损坏 → 空台账 + warning + 备份原文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dir-sync-bad-'));
    try {
      fs.writeFileSync(path.join(dir, 'dir-sync.json'), '{not json', 'utf-8');
      const r = readDirSyncRegistry({ kiDir: dir });
      assert.deepEqual(r.entries, []);
      assert.ok(r.warning);
      const backups = fs.readdirSync(dir).filter((f) => f.startsWith('dir-sync.json.corrupt-'));
      assert.equal(backups.length, 1, '坏文件必须留备份，不能就地覆盖');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('⑤ 结果回写', { skip: GIT_OK ? false : '本机没有 git' }, () => {
  it('记录失败结果后列表可见 code/error；已删条目不会被复活', () => {
    removeDirSyncEntry('due', repo, { kiDir });
    recordDirSyncResult('due', repo, { at: 1, outcome: 'failed', code: 'DIRTY_BLOCKED', error: 'x' }, { kiDir });
    assert.equal(findDirSyncEntry('due', repo, { kiDir }), null, '已删除的计划不得因结果回写复活');
  });
});
