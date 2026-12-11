/**
 * 写入落点推导单测（2026-12-11 修订：留空 → 提交空串，由后端映射 `__root__`）
 *
 * 锁住五条不变量：
 *   1) Group 有值 → 原样使用（含多级路径），且**不受 scope 影响**；
 *   2) Group 为空白（空格 / 制表 / 全空白）→ 提交**空串**（后端据此落到根 `__root__`），并置 fellBack；
 *   3) 两侧空白一律 trim（与提交给后端的值一致，避免 `" a/b "` 写出奇怪组名）；
 *   4) group 与 scope 都空 → 返回空串且 fellBack=false（调用方须先行拦截，不得提交）；
 *   5) 用户手写保留名 `__root__` → 视同留空（提交空串）。
 *
 * ★ 为什么提交空串而不是 `__root__`（2026-12-11 线上 bug）：
 *   后端 `sync-relation` 把「group 为空」映射成根，并**拒收用户手写的保留键**
 *   （`--group 不能使用保留名「__root__」`）。此前前端把留空推导成 `__root__` 再提交，
 *   于是「Group 留空」的每一次保存都在后端被拒；写入页又不看 `{ok:false}`，显示成功，
 *   用户看到的是「写成功了，但库里没有这篇文档」。
 *
 * 运行：cd web && npm run test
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
const { resolveWriteGroup } = await vite.ssrLoadModule('/src/lib/writeGroup.ts');
after(async () => vite.close());

describe('resolveWriteGroup', () => {
  it('Group 有值时原样使用，不回退', () => {
    assert.deepEqual(resolveWriteGroup('告警系统/告警收敛', 'kafka'), {
      group: '告警系统/告警收敛',
      fellBack: false,
    });
    assert.deepEqual(resolveWriteGroup('单级组', 'kafka'), { group: '单级组', fellBack: false });
  });

  it('Group 有值时不使用 scope（即使 scope 存在）', () => {
    const target = resolveWriteGroup('自定义组', 'some-scope');
    assert.equal(target.group, '自定义组');
    assert.equal(target.fellBack, false);
  });

  it('Group 留空 → 提交空串（后端映射根），并标记 fellBack', () => {
    assert.deepEqual(resolveWriteGroup('', 'bulk-test'), { group: '', fellBack: true });
    // 落点与 scope 无关：换 scope 不影响提交值
    assert.equal(resolveWriteGroup('', 'kisearch').group, '');
  });

  it('Group 全空白（空格 / 制表 / 换行）同样落到根', () => {
    for (const raw of ['   ', '\t', '\n', ' \t\n ']) {
      assert.deepEqual(resolveWriteGroup(raw, 'kisearch'), { group: '', fellBack: true }, JSON.stringify(raw));
    }
  });

  it('两侧空白一律 trim（与提交给后端的值一致）', () => {
    assert.deepEqual(resolveWriteGroup('  项目根/测试模块  ', 'bulk-test'), {
      group: '项目根/测试模块',
      fellBack: false,
    });
    assert.deepEqual(resolveWriteGroup('', '  kafka  '), { group: '', fellBack: true });
  });

  it('用户手写保留名视同留空（根只能靠留空到达）', () => {
    assert.deepEqual(resolveWriteGroup('__root__', 'kafka'), { group: '', fellBack: true });
    assert.deepEqual(resolveWriteGroup('  __root__  ', 'kafka'), { group: '', fellBack: true });
  });

  it('group 与 scope 都空 → 空串且不标记回退（调用方须先行拦截 scope）', () => {
    assert.deepEqual(resolveWriteGroup('', ''), { group: '', fellBack: false });
    assert.deepEqual(resolveWriteGroup('   ', '   '), { group: '', fellBack: false });
  });

  it('null / undefined 容错（不抛，视同留空）', () => {
    assert.deepEqual(resolveWriteGroup(null, 'kafka'), { group: '', fellBack: true });
    assert.deepEqual(resolveWriteGroup(undefined, undefined), { group: '', fellBack: false });
  });

  it('留空回退值（空串）不经过 groupError 校验', async () => {
    /**
     * 空串是「留空 → 根」的合法提交值，但 `groupError('')` 返回「Group 路径不能为空」——
     * 所以写入页只在用户填了内容时才校验（`group.trim() ? groupError(group) : null`）。
     * 这条断言把两处口径钉在一起，避免有人"顺手"把空串也送去校验。
     */
    const { readFileSync } = await import('node:fs');
    const writePage = readFileSync(path.join(webRoot, 'src/pages/WritePage.tsx'), 'utf8');
    assert.match(writePage, /const groupErr = group\.trim\(\) \? groupError\(group\) : null/);
    for (const scope of ['default', 'bulk-test', 'xpert_memory', 'kisearch2']) {
      assert.equal(resolveWriteGroup('', scope).group, '', `scope=${scope} 的留空回退值必须是空串`);
    }
  });
});
