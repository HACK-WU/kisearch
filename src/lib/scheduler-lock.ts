/**
 * scheduler-lock.ts —— 调度器的**进程级单实例锁**（2026-12-14 从 datasource-scheduler 抽出）
 *
 * 数据源定时同步与目录 git 同步共用同一套锁语义（`wx` 建锁 + 同 inode 校验 + 活进程探测），
 * 只是锁文件名不同。两份拷贝必然漂移（一边修了 stale 锁清理，另一边没有），故抽公共件。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SchedulerLock {
  release(): void;
}

/** 取锁；返回 null = 已有活进程持有（或文件系统异常，按"不可调度"处理） */
export function acquireProcessLock(dataDir: string, lockName: string): SchedulerLock | null {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {
    return null;
  }
  const file = path.join(dataDir, lockName);
  const token = crypto.randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, startedAt: Date.now() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return {
        release: () => {
          try {
            const owner = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: string };
            if (owner.token === token) fs.unlinkSync(file);
          } catch { /* 其他进程不得删除当前持有者的锁 */ }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) return null;
        const owner = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number };
        if (!Number.isInteger(owner.pid) || !owner.pid || owner.pid < 1) return null;
        try {
          process.kill(owner.pid, 0);
          return null; // 活进程持有
        } catch (killErr) {
          if ((killErr as NodeJS.ErrnoException).code !== 'ESRCH') return null;
        }
        const latest = fs.lstatSync(file);
        if (latest.ino !== stat.ino || latest.dev !== stat.dev) return null;
        fs.unlinkSync(file);
      } catch {
        return null;
      }
    }
  }
  return null;
}
