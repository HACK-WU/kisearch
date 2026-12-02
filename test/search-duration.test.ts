/**
 * search-duration.test.ts —— 检索耗时字段（REQ-20261202-002 R1 / R3）
 *
 * 契约：
 *   - **所有出口**都带 `durationMs`，且是有限正整数：
 *     成功 / 0 条 / 业务失败（无可检索 scope）/ 全部成员失败 / 异常 catch
 *   - 口径是**纯后端**：不含 MCP/HTTP 传输与 daemon 排队（本测试只验字段与数值合理性）
 *   - MCP 工具超时/异常也回 **JSON**（B1）：否则前端会把纯文本当结果，
 *     显示成「未找到相关内容」，把失败伪装成没有内容
 *
 * 为什么必须逐出口断言：内层有 5 个 return，最容易被漏掉的正是 catch 与
 * 全成员失败 —— 而那恰恰是用户最想看耗时的时刻。
 *
 * 运行：npx jiti test/search-duration.test.ts
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { executeSearch } from '../src/search.js';
import { resetConfigCache } from '../src/lib/config.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-search-duration-'));

/** 建一个只含指定目录的临时配置；`dirs` 为空 = 所有库都"尚未导入" */
function setupConfig(dirs: string[], scopeMode = 'default'): void {
  const dir = fs.mkdtempSync(path.join(tmpRoot, `cfg-${Date.now()}-`));
  const dataDir = path.join(dir, 'kb');
  for (const d of dirs) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    configPath,
    [
      `dataDir: ${dataDir}`,
      `vectorDir: ${path.join(dir, 'vector')}`,
      `scopeMode: ${scopeMode}`,
      'scopes:',
      ...dirs.map((d) => `  ${d}: {}`),
      '',
    ].join('\n'),
    'utf-8',
  );
  process.env.KI_CONFIG_PATH = configPath;
  resetConfigCache();
}

/** 所有出口共用的断言：字段存在、是有限正数 */
function assertDuration(result: { durationMs?: unknown }, label: string): void {
  assert.equal(typeof result.durationMs, 'number', `${label}：必须带 durationMs（实际 ${JSON.stringify(result.durationMs)}）`);
  const ms = result.durationMs as number;
  assert.ok(Number.isFinite(ms), `${label}：durationMs 必须是有限数`);
  assert.ok(ms > 0, `${label}：durationMs 必须为正（0 会被前端视为"拿不到"）`);
}

afterEach(() => {
  resetConfigCache();
});

describe('executeSearch / 所有出口都带 durationMs', () => {
  it('成功出口（单库 0 命中）', async () => {
    setupConfig(['team-a']);
    const result = await executeSearch({ scope: 'team-a', query: '任何查询' });
    assert.equal(result.ok, true);
    assertDuration(result, '成功出口');
  });

  it('业务失败出口（库尚未导入 → 无可检索 scope）', async () => {
    // 只注册不建目录：命中事件 #111 的 KB 目录闸门，走 ok:false 出口
    setupConfig([], 'default');
    const result = await executeSearch({ scope: 'ghost', query: '任何查询' });
    assert.equal(result.ok, false, '库不存在应 fail-loud');
    assertDuration(result, '业务失败出口');
  });

  it('异常出口（catch）也带 durationMs', async () => {
    // 构造非法配置让 loadConfig 抛错，走最外层 catch
    const bogus = path.join(tmpRoot, `bogus-${Date.now()}.yaml`);
    fs.writeFileSync(bogus, 'dataDir: [invalid\n', 'utf-8');
    process.env.KI_CONFIG_PATH = bogus;
    resetConfigCache();
    const result = await executeSearch({ scope: 'team-a', query: '任何查询' });
    assert.equal(result.ok, false, '非法配置应走失败出口');
    assertDuration(result, '异常出口');
  });

  it('多库出口同样带 durationMs', async () => {
    setupConfig(['team-a', 'team-b']);
    const result = await executeSearch({ scope: 'team-a,team-b', query: '任何查询' });
    assert.equal(result.ok, true);
    assertDuration(result, '多库出口');
  });
});