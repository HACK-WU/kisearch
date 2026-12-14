/**
 * 未收口事件计数（总览 scope 表「未收口」列的数据面）。
 *
 * 守三件事：
 *  1. `.events` 目录不存在 = 0（真的没有事件），不是「读失败」；
 *  2. 只数 `closedAt` 为空的事件，`*.analysis / *.refs / _types` 等文件不计；
 *  3. 目录读失败 / 单个事件文件损坏 = `null`（未知）—— 调用方渲染「—」，
 *     绝不能返回一个偏小的数字冒充「确认过」。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/open-events-count.test.ts
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resetConfigCache } from '../src/lib/config.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-open-events-'));
const CONFIG_PATH = path.join(ROOT, 'config.yaml');
fs.writeFileSync(CONFIG_PATH, `dataDir: ${ROOT}/data\n`);
process.env.KI_CONFIG_PATH = CONFIG_PATH;

const SCOPE = 'test-open-events';

let store: typeof import('../src/lib/events/store.js');

before(async () => {
  resetConfigCache();
  store = await import('../src/lib/events/store.js');
});

after(() => {
  delete process.env.KI_CONFIG_PATH;
  resetConfigCache();
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

const eventsDir = (): string => store.getEventsDir(SCOPE);

function writeEvent(name: string, rec: Record<string, unknown>): void {
  fs.mkdirSync(eventsDir(), { recursive: true });
  fs.writeFileSync(path.join(eventsDir(), name), JSON.stringify(rec), 'utf-8');
}

describe('countOpenEvents', () => {
  it('事件目录不存在 → 0（不是读失败）', () => {
    assert.equal(store.countOpenEvents(SCOPE), 0);
  });

  it('只数未收口事件；元数据 / 分析 / 引用文件不计', () => {
    writeEvent('evt_a.json', { id: 'evt_a', stageKey: 's1', closedAt: null });
    writeEvent('evt_b.json', { id: 'evt_b', stageKey: 's2', closedAt: null });
    writeEvent('evt_c.json', { id: 'evt_c', stageKey: 's3', closedAt: 123 });
    writeEvent('evt_a.analysis.json', { eventId: 'evt_a', draft: {} });
    writeEvent('evt_a.refs.json', { eventId: 'evt_a', refs: [] });
    fs.writeFileSync(path.join(eventsDir(), '_types.json'), JSON.stringify({ version: 1, types: [] }), 'utf-8');
    assert.equal(store.countOpenEvents(SCOPE), 2);
  });

  it('旧数据缺 closedAt 视为未收口（与 isEventClosed 同口径）', () => {
    writeEvent('evt_d.json', { id: 'evt_d', stageKey: 's1' });
    assert.equal(store.countOpenEvents(SCOPE), 3);
  });

  it('分析 / 参考 / 沉淀文件不进计数，损坏也不影响数字', () => {
    // 这些文件可能很大且与计数无关：跳过而不是解析，避免一次计数把整库分析正文 parse 一遍
    fs.writeFileSync(path.join(eventsDir(), 'evt_a.analysis.json'), '{broken', 'utf-8');
    fs.writeFileSync(path.join(eventsDir(), 'evt_a.sink.json'), '{broken', 'utf-8');
    assert.equal(store.countOpenEvents(SCOPE), 3);
  });

  it('单个事件文件损坏 → null（不返回偏小值）', () => {
    fs.writeFileSync(path.join(eventsDir(), 'evt_broken.json'), '{oops', 'utf-8');
    assert.equal(store.countOpenEvents(SCOPE), null);
  });

  it('.events 是普通文件 → null', () => {
    fs.rmSync(eventsDir(), { recursive: true, force: true });
    fs.writeFileSync(eventsDir(), 'not a directory', 'utf-8');
    assert.equal(store.countOpenEvents(SCOPE), null);
  });
});
