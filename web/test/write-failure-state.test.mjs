/**
 * 写入页失败态回归锁（2026-12-11）。
 *
 * 用户报：已选 Scope（本次目标 ✓）→ 保存报 `Failed to fetch` → 按钮旁却出现
 * 「请先在上方确认目标 Scope」；新建 Scope 后仍提示「无法确定向量可用性」。
 *
 * 锁住三条不变量：
 *   1) 失败 catch **不得**清 `scopeConfirmed`（目标没变；清了会让用户重选，并让只读 409 的提示条消失）；
 *   2) 失败文案走 `humanizeHealthError`（浏览器黑话换成可行动人话，业务错误原样透出）；
 *   3) 服务整体不可达时给页级提示 + 显式重探（health / scopeList 两路 query），
 *      并把"新建 Scope 首次保存成功后才进列表"讲清。
 *
 * 运行：cd web && npm run test
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const src = readFileSync(path.join(webRoot, 'src/pages/WritePage.tsx'), 'utf8');

function between(start, end) {
  const from = src.indexOf(start);
  assert.notEqual(from, -1, `源码里找不到起点：${start}`);
  const to = src.indexOf(end, from);
  assert.notEqual(to, -1, `源码里找不到终点：${end}`);
  return src.slice(from, to);
}

describe('写入失败不得把目标 Scope 当成"没选"', () => {
  const catchBlock = between('} catch (e) {', '} finally {');

  it('catch 分支不清 scopeConfirmed（成功 / 切 tab / 清空仍重置）', () => {
    assert.doesNotMatch(catchBlock, /setScopeConfirmed\(false\)/);
  });

  it('失败文案走 humanizeHealthError', () => {
    assert.match(catchBlock, /setError\(humanizeHealthError\(message\)\)/);
  });
});

describe('服务不可达与服务侧问题分开呈现', () => {
  it('页级提示只在 serviceUnreachable 时出现，并带显式重探', () => {
    assert.match(src, /const serviceUnreachable = vectorAvailability\.serviceUnreachable === true/);
    assert.match(src, /\{serviceUnreachable && \(/, '缺少服务不可达的页级提示');
    assert.match(src, /重试连接/, '缺少重试连接按钮');
    assert.match(src, /queryKey: \['health'\]/);
    assert.match(src, /queryKey: \['scopeList'\]/);
  });

  it('新建 Scope 的说明讲清"首次保存成功后才进列表"', () => {
    assert.match(src, /首次保存成功后才会出现在 Scope 列表/);
  });
});
