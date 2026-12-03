/**
 * restore.ts 确认流程与备份目录测试
 *
 * 覆盖：
 *   - 列出备份：输出 backupDir + locations + available（默认目录 / --backup-dir 覆盖）
 *   - 破坏性还原确认（NEG-11，非交互式）：
 *       * 未加 --yes → 仅展示总览并以 CONFIRMATION_REQUIRED 退出，不改动数据
 *       * 加 --yes → 真正还原，数据被覆盖
 *   - --backup-dir 仅控制「从哪读」：安全网快照始终落默认 backupDir，覆盖目录零写入
 *   - --from-results 未加 --yes 同样以 CONFIRMATION_REQUIRED 退出，不改动数据
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execCli, execCliRaw, execCommand, getTestEnv } from './test-config.js';
import { tarPathArgs, tarFormatArgs, tarPath } from '../src/lib/tar-compat.js';

const SCRIPT_PATH = path.resolve(import.meta.dirname, '..', 'src', 'restore.ts');

const tempDirs: string[] = [];
let counter = 0;

after(() => {
  for (const dir of tempDirs) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-restore-test-'));
  tempDirs.push(dir);
  return dir;
}

function listSnapshots(snapDir: string): string[] {
  if (!fs.existsSync(snapDir)) return [];
  return fs.readdirSync(snapDir).filter((f) => f.endsWith('.tar.gz'));
}

/**
 * 搭建一个隔离的 restore 场景：
 *   - kb/<scope>/old.txt（现有数据）
 *   - <backupDir>/<scope>/snapshots/snapshot.<ts>.tar.gz（含 new.txt 的可还原快照）
 * @param backupInCustom true 时把可还原快照放进 custom 备份目录，默认目录留空
 */
function setupScope(opts: { backupInCustom?: boolean } = {}): {
  configPath: string;
  scope: string;
  kbDir: string;
  scopeDataDir: string;
  defBackupDir: string;
  customBackupDir: string;
} {
  const root = makeTempRoot();
  const scope = `restore-test-${Date.now()}-${++counter}`;

  const kbDir = path.join(root, 'kb');
  const defBackupDir = path.join(root, 'backups');
  const customBackupDir = path.join(root, 'custom-backups');
  const scopeDataDir = path.join(kbDir, scope);

  // 现有数据
  fs.mkdirSync(scopeDataDir, { recursive: true });
  fs.writeFileSync(path.join(scopeDataDir, 'old.txt'), 'OLD');

  // 构建含 new.txt 的可还原快照
  const stageDir = path.join(root, 'stage');
  fs.mkdirSync(path.join(stageDir, scope), { recursive: true });
  fs.writeFileSync(path.join(stageDir, scope, 'new.txt'), 'NEW');

  const snapshotHostDir = opts.backupInCustom ? customBackupDir : defBackupDir;
  const snapDir = path.join(snapshotHostDir, scope, 'snapshots');
  fs.mkdirSync(snapDir, { recursive: true });
  execCommand('tar', [
    ...tarPathArgs(),
    ...tarFormatArgs(),
    '-czf',
    tarPath(path.join(snapDir, 'snapshot.20260618-021614.tar.gz')),
    '-C',
    tarPath(stageDir),
    scope,
  ]);

  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      dataDir: kbDir,
      vectorDir: path.join(root, 'vector'),
      backupDir: defBackupDir,
      scopes: { [scope]: {} },
    })
  );

  return { configPath, scope, kbDir, scopeDataDir, defBackupDir, customBackupDir };
}

function runRestore(configPath: string, args: string[]): any {
  try {
    const stdout = execCli(SCRIPT_PATH, {
      args,
      env: { ...getTestEnv(), KI_CONFIG_PATH: configPath },
    });
    return JSON.parse(stdout);
  } catch (err: any) {
    // 未加 --yes 时以 exit(1) 退出，JSON 仍写在 stdout
    if (err.stdout) {
      try {
        return JSON.parse(err.stdout);
      } catch {
        /* ignore */
      }
    }
    return { ok: false, error: err.message };
  }
}

describe('restore 列出备份', () => {
  it('输出 backupDir、locations 与 available', () => {
    const { configPath, scope, defBackupDir } = setupScope();
    const result = runRestore(configPath, [scope]);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, 'restore_list');
    assert.strictEqual(result.scope, scope);
    assert.strictEqual(result.backupDir, defBackupDir);
    assert.strictEqual(
      result.locations.snapshots,
      path.join(defBackupDir, scope, 'snapshots')
    );
    // ai-results 位置已移除（REQ-04：--from-results 重放已删除）
    assert.strictEqual(result.locations.aiResults, undefined);
    assert.strictEqual(result.available.snapshots.length, 1);
  });

  it('--backup-dir 覆盖时 backupDir/locations 指向自定义目录', () => {
    const { configPath, scope, customBackupDir } = setupScope({ backupInCustom: true });
    const result = runRestore(configPath, [scope, '--backup-dir', customBackupDir]);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.backupDir, customBackupDir);
    assert.strictEqual(
      result.locations.snapshots,
      path.join(customBackupDir, scope, 'snapshots')
    );
    // 快照放在 custom 目录，故这里应能列出 1 个
    assert.strictEqual(result.available.snapshots.length, 1);
  });
});

describe('restore --from-snapshot 确认流程（非交互）', () => {
  it('未加 --yes 时以 CONFIRMATION_REQUIRED 退出且不改动数据', () => {
    const { configPath, scope, scopeDataDir } = setupScope();
    const result = runRestore(configPath, [scope, '--from-snapshot']);

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'CONFIRMATION_REQUIRED');
    // 数据保持原样
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'old.txt')));
    assert.ok(!fs.existsSync(path.join(scopeDataDir, 'new.txt')));
  });

  it('加 --yes 时真正还原并覆盖数据，安全网快照落默认目录', () => {
    const { configPath, scope, scopeDataDir, defBackupDir } = setupScope();
    const snapDir = path.join(defBackupDir, scope, 'snapshots');
    assert.strictEqual(listSnapshots(snapDir).length, 1); // 仅原始快照

    const result = runRestore(configPath, [scope, '--from-snapshot', '--yes']);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, 'restore_snapshot');
    // 数据已被覆盖
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'new.txt')));
    assert.ok(!fs.existsSync(path.join(scopeDataDir, 'old.txt')));
    // 新增 1 个安全网快照
    assert.strictEqual(listSnapshots(snapDir).length, 2);
  });
});

describe('restore --backup-dir 只控制读取来源', () => {
  it('从自定义目录还原，安全网快照写默认目录，自定义目录零新增', () => {
    const { configPath, scope, scopeDataDir, defBackupDir, customBackupDir } = setupScope({
      backupInCustom: true,
    });
    const customSnapDir = path.join(customBackupDir, scope, 'snapshots');
    const defSnapDir = path.join(defBackupDir, scope, 'snapshots');

    assert.strictEqual(listSnapshots(customSnapDir).length, 1); // 原始快照在自定义目录
    assert.strictEqual(listSnapshots(defSnapDir).length, 0); // 默认目录初始为空

    const result = runRestore(configPath, [
      scope,
      '--from-snapshot',
      '--backup-dir',
      customBackupDir,
      '--yes',
    ]);

    assert.strictEqual(result.ok, true);
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'new.txt')));
    // 自定义目录零新增（仍是原始的 1 个）
    assert.strictEqual(listSnapshots(customSnapDir).length, 1);
    // 安全网快照落在默认目录
    assert.strictEqual(listSnapshots(defSnapDir).length, 1);
  });
});

describe('restore --from-snapshot 直接指定快照文件', () => {
  it('指定快照文件路径 → 还原成功（绕过 <backup-dir>/<scope>/snapshots 约定）', () => {
    const { configPath, scope, scopeDataDir, defBackupDir } = setupScope();
    const snapshotPath = path.join(
      defBackupDir,
      scope,
      'snapshots',
      'snapshot.20260618-021614.tar.gz'
    );
    const result = runRestore(configPath, [scope, '--from-snapshot', snapshotPath, '--yes']);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, 'restore_snapshot');
    // 数据被覆盖
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'new.txt')));
    assert.ok(!fs.existsSync(path.join(scopeDataDir, 'old.txt')));
  });

  it('--from-snapshot=<file> 等号形式同样生效', () => {
    const { configPath, scope, scopeDataDir, defBackupDir } = setupScope();
    const snapshotPath = path.join(
      defBackupDir,
      scope,
      'snapshots',
      'snapshot.20260618-021614.tar.gz'
    );
    const result = runRestore(configPath, [scope, `--from-snapshot=${snapshotPath}`, '--yes']);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, 'restore_snapshot');
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'new.txt')));
  });

  it('指定的快照文件不存在 → 报错且不破坏现有数据', () => {
    const { configPath, scope, scopeDataDir } = setupScope();
    const result = runRestore(configPath, [
      scope,
      '--from-snapshot',
      '/nonexistent/snapshot.tar.gz',
      '--yes',
    ]);

    assert.strictEqual(result.ok, false);
    assert.match(result.error, /快照文件不存在/);
    // 现有数据保持原样
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'old.txt')));
  });
});

describe('NEG：--group/--tags 参数负向防护（不得静默降级为全量重建）', () => {
  it('--rebuild-vector --group 缺值 → 拒绝执行（避免静默全量清空重建）', () => {
    const { configPath, scope } = setupScope();
    const result = runRestore(configPath, [scope, '--rebuild-vector', '--group']);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.action, 'rebuild_vector');
    assert.match(result.error, /--group 缺少值/);
  });

  it('--rebuild-vector --group=（空值）→ 拒绝执行', () => {
    const { configPath, scope } = setupScope();
    const result = runRestore(configPath, [scope, '--rebuild-vector', '--group=']);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /--group 缺少值/);
  });

  it('--rebuild-vector --tags 含曾用的内建名 → 按普通标签放行（不再当保留名拒绝）', () => {
    const { configPath, scope } = setupScope();
    const result = runRestore(configPath, [scope, '--rebuild-vector', '--tags', 'ki-search,ki-path']);
    // 797b56c 起 ki-search/ki-path 不再是系统保留名，参数校验应通过；
    // 本次用例只断言「不再因保留名被拒」，后续失败（如 cache 缺失）与本断言无关。
    assert.ok(
      !/缺少值或解析后无有效标签/.test(result.error ?? ''),
      `不应再因保留名拒绝，实际错误：${result.error}`,
    );
  });

  it('--rebuild-vector --tags ,,, （全空白）→ 拒绝执行', () => {
    const { configPath, scope } = setupScope();
    const result = runRestore(configPath, [scope, '--rebuild-vector', '--tags', ',,,']);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /--tags/);
  });

  it('不带 --rebuild-vector 时 --group/--tags 被忽略（列表模式正常，仅警告）', () => {
    const { configPath, scope } = setupScope();
    const result = runRestore(configPath, [scope, '--group', 'wiki', '--tags', 'x']);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.action, 'restore_list', '应回退到列表模式而非重建');
  });

  it('列表模式误传重建参数的警告内容：stderr 明确提示需配合 --rebuild-vector', () => {
    const { configPath, scope } = setupScope();
    // 统一出口：默认 120s 超时 + SIGKILL（REQ-20261115-002 R1）
    const res = execCliRaw(SCRIPT_PATH, {
      args: [scope, '--group', 'wiki'],
      env: { ...getTestEnv(), KI_CONFIG_PATH: configPath },
    });
    assert.strictEqual(res.status, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.action, 'restore_list');
    assert.match(res.stderr, /需与 --rebuild-vector 配合/, '应警告参数被忽略');
  });

  it('参数校验先于破坏性还原：--from-snapshot --rebuild-vector --group 缺值 → 不执行还原', () => {
    const { configPath, scope, scopeDataDir } = setupScope();
    const result = runRestore(configPath, [scope, '--from-snapshot', '--yes', '--rebuild-vector', '--group']);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /--group 缺少值/);
    // 还原未执行：旧数据仍在、快照新数据未出现（避免先破坏后报错的残缺现场）
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'old.txt')));
    assert.ok(!fs.existsSync(path.join(scopeDataDir, 'new.txt')));
  });

  it('M1：--from-snapshot 与局部重建组合 → 拒绝执行（快照还原后需全量重建对齐）', () => {
    const { configPath, scope, scopeDataDir } = setupScope();
    const result = runRestore(configPath, [scope, '--from-snapshot', '--yes', '--rebuild-vector', '--group', 'wiki']);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.action, 'rebuild_vector');
    assert.match(result.error, /不支持与 --group\/--tags 局部重建组合/);
    // 还原未执行（校验先于破坏性操作）
    assert.ok(fs.existsSync(path.join(scopeDataDir, 'old.txt')));
  });

  it('M1：--from-snapshot + --tags 组合同样拒绝；不带局部参数的全量重建组合不受影响', () => {
    const { configPath, scope } = setupScope();
    const r1 = runRestore(configPath, [scope, '--from-snapshot', '--yes', '--rebuild-vector', '--tags', 'api']);
    assert.strictEqual(r1.ok, false);
    assert.match(r1.error, /不支持与 --group\/--tags 局部重建组合/);
    // 缺快照场景下全量重建组合不被参数校验拦截（报错应为快照不存在，而非参数组合拒绝）
    const r2 = runRestore(configPath, [scope, '--from-snapshot', '--yes', '--rebuild-vector']);
    assert.notStrictEqual(r2.ok, true);
    assert.match(r2.error, /快照|snapshot/);
  });
});
