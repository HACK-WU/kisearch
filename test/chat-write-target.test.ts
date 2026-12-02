/**
 * chat-write-target.test.ts —— 对话写工具的「视图 → 真实知识库」解析（2026-12-01）
 *
 * 背景：会话 scope 由 daemon 注入，用户可以把它切到**视图**；而写锁内的
 * `assertNotScopeView` 会直接抛 `VIEW_NOT_WRITABLE`（`scope-policy.ts:306`）。
 * 模型拿不到 `scope` 参数（N23 结构性剥离），旧实现因此**必然失败**，且报错文案
 * 是给 CLI 的（`ki sync-relation --scope <库>`），对话模型无从执行。
 *
 * ⚠️ 常见误判（本文件同时守这条）：失败与「只读」**无关** ——
 *   `isScopeReadonly` 只做精确匹配（`config.ts:1023`），视图里一个只读库都没有时
 *   写入照样被拒。所以用例里专门有一条「全可写视图仍须 member」。
 *
 * 覆盖：
 *  1) 解析器矩阵：非视图透传 / 单成员自动采用 / 多成员需 member / 越界拒
 *  2) 只读成员：仍交给写锁抛 SCOPE_READONLY（不被解析层吞掉）
 *  3) 工具层：ki_sync_relation 视图 + member 真的写到成员库，且结果回显 view/member
 *  4) 非视图结果形状零变化（不新增 view/member 键）
 *  5) ki_edit_relation：首次 edit 要 member；后续 view/cancel 靠草稿文件反查
 *
 * 隔离：KI_CONFIG_PATH + 临时 dataDir / views.json
 * 运行：npx jiti test/chat-write-target.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-chat-wt-'));
const configPath = path.join(tmpDir, 'config.json');
const viewsPath = path.join(tmpDir, 'views.json');
const dataDir = path.join(tmpDir, 'kb');

fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir,
  vectorDir: path.join(tmpDir, 'vector'),
  backupDir: path.join(tmpDir, 'backup'),
  scopes: {},
  scopeReadonly: ['ro', 'ro2'],
}), 'utf-8');
fs.writeFileSync(viewsPath, JSON.stringify({
  version: 2,
  views: {
    // 多成员，含一个只读库（用户报告的场景）
    team: { id: 'v_team', members: ['ro', 'rw'], revision: 0 },
    // 单成员：无歧义，应自动采用
    solo: { id: 'v_solo', members: ['rw'], revision: 0 },
    // 全可写多成员：仍然需要 member（反证「只读传染」假设）
    allwritable: { id: 'v_aw', members: ['rw', 'rw2'], revision: 0 },
    // 全只读多成员：专门验证 VIEW_WRITE_ALL_READONLY（Q3 修复：此前该分支未被真实验证）
    allro: { id: 'v_allro', members: ['ro', 'ro2'], revision: 0 },
  },
  updatedAt: new Date().toISOString(),
}, null, 2), 'utf-8');
process.env.KI_CONFIG_PATH = configPath;

/** 工具入口：`ctx` 承载 authScopes（写工具的 member 授权校验） */
type Entry = {
  run: (
    scope: string,
    args: Record<string, unknown>,
    ctx?: { authScopes?: readonly string[] | null },
  ) => Promise<Record<string, unknown>>;
};
let resolveChatWriteTarget: typeof import('../src/lib/chat/write-target.js').resolveChatWriteTarget;
let writeTargetRejection: typeof import('../src/lib/chat/write-target.js').writeTargetRejection;
let sync: Entry;
let edit: Entry;

before(async () => {
  const wt = await import('../src/lib/chat/write-target.js');
  resolveChatWriteTarget = wt.resolveChatWriteTarget;
  writeTargetRejection = wt.writeTargetRejection;
  const { getChatTool } = await import('../src/lib/chat/mcp-tool-registry.js');
  sync = getChatTool('ki_sync_relation') as unknown as Entry;
  edit = getChatTool('ki_edit_relation') as unknown as Entry;
  assert.ok(sync && edit, '写工具未注册');
});

after(async () => {
  /*
   * 必须显式关闭两个引擎，否则 node:test 进程不退出（表现为测试跑完却一直挂着）：
   * · finish 会打开 FTS（fst-client）与 zvec（vector-client）；
   * · 只关 zvec 不够 —— 与 test/edit-relation-fts-e2e.test.ts 的 finally 同款。
   */
  try {
    const fts = await import('../src/lib/fts-client.js');
    await fts.closeFtsEngine();
  } catch { /* 引擎未启动时忽略 */ }
  try {
    const { closeEngine } = await import('../src/lib/vector-client.js');
    await closeEngine();
  } catch { /* 引擎未启动时忽略 */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('解析器 · 视图 → 真实库', () => {
  it('非视图原样透传，且不带 view', () => {
    assert.deepEqual(resolveChatWriteTarget('rw'), { kind: 'single', scope: 'rw' });
    assert.deepEqual(resolveChatWriteTarget(undefined), { kind: 'single', scope: '' });
  });

  it('视图 + 显式 member → 落到成员库并保留 view', () => {
    assert.deepEqual(resolveChatWriteTarget('team', 'rw'), { kind: 'single', scope: 'rw', view: 'team' });
  });

  it('单成员视图自动采用（无歧义，不骚扰模型）', () => {
    assert.deepEqual(resolveChatWriteTarget('solo'), { kind: 'single', scope: 'rw', view: 'solo' });
  });

  it('多成员视图未给 member → needs-member + 可写清单（不静默选一个）', () => {
    const out = resolveChatWriteTarget('team');
    assert.equal(out.kind, 'needs-member');
    if (out.kind !== 'needs-member') return;
    assert.deepEqual(out.members, ['ro', 'rw']);
    assert.deepEqual(out.writable, ['rw'], '只读成员必须被排除在可写清单外');
  });

  it('★ 全可写视图同样需要 member —— 失败与只读无关', () => {
    const out = resolveChatWriteTarget('allwritable');
    assert.equal(out.kind, 'needs-member');
    if (out.kind !== 'needs-member') return;
    assert.deepEqual(out.writable, ['rw', 'rw2']);
  });

  it('member 越界 → bad-member（含成员清单，供模型自我纠正）', () => {
    const out = resolveChatWriteTarget('team', 'nope');
    assert.equal(out.kind, 'bad-member');
    if (out.kind !== 'bad-member') return;
    assert.equal(out.member, 'nope');
    assert.deepEqual(out.members, ['ro', 'rw']);
  });
});

describe('拒绝文案 · 必须自解释且可执行', () => {
  it('needs-member：给视图名、成员清单（标只读）、可复制的 member 示例', () => {
    const out = resolveChatWriteTarget('team');
    assert.equal(out.kind, 'needs-member');
    const body = writeTargetRejection(out as never);
    assert.equal(body.code, 'VIEW_WRITE_NEEDS_MEMBER');
    const msg = String(body.error);
    assert.match(msg, /视图 team/);
    assert.match(msg, /ro（只读）/);
    assert.match(msg, /"member": "rw"/);
    // 绝不能出现 CLI 式引导（对话模型无法执行 --scope）
    assert.doesNotMatch(msg, /--scope/);
  });

  it('全只读视图：给出解除只读的出路（Q3 修复：改为对真实 fixture 断言）', () => {
    // `allro` = ['ro','ro2']，两个成员都在 scopeReadonly 里 ⇒ writable 为空
    const out = resolveChatWriteTarget('allro');
    assert.equal(out.kind, 'needs-member', `实际：${JSON.stringify(out)}`);
    if (out.kind !== 'needs-member') return;
    assert.deepEqual(out.writable, [], '全只读视图的可写清单必须为空');

    const body = writeTargetRejection(out);
    assert.equal(body.code, 'VIEW_WRITE_ALL_READONLY');
    // 全只读时才给 CLI 解除命令（此时调用方确实是管理员/用户本人）
    assert.match(String(body.error), /ki scope readonly/);
  });

  it('★ 越权防护：member 不在授权内 → VIEW_FORBIDDEN 且不泄露成员名', () => {
    /*
     * 攻击面：Token 只被授权了视图名 `team`，其成员 `ro`/`rw` 一个都没授权，
     * 或只授权了部分成员。改动前 `members.includes(member)` 就会放行 ⇒ 能写未授权的库。
     * 正确行为：视图整体「全有或全无」判定失败 → 拒绝，且**不得**回传成员清单
     * （否则构造一次必然失败的写入就能套出未授权库名）。
     */
    const out = resolveChatWriteTarget('team', 'rw', { authScopes: ['team'] });
    assert.notEqual(out.kind, 'single', `不得放行：${JSON.stringify(out)}`);

    const body = writeTargetRejection(out as never);
    assert.equal(body.code, 'VIEW_FORBIDDEN');
    assert.deepEqual(body.members, undefined, '不得下发成员清单（防枚举）');
    assert.deepEqual(body.writable, undefined, '不得下发可写清单（防枚举）');
    assert.doesNotMatch(String(body.error), /\brw\b|\bro\b/, '文案不得出现成员名');
  });

  it('部分成员被授权（成员后续被 ki view add 加进来）→ 同样拒绝', () => {
    // 授权 rw 但成员 ro 未授权 ⇒ 视图整体不可见（全有或全无）
    const out = resolveChatWriteTarget('team', 'rw', { authScopes: ['team', 'rw'] });
    assert.notEqual(out.kind, 'single');
  });

  it('视图及全部成员都被授权 → 正常放行', () => {
    assert.deepEqual(
      resolveChatWriteTarget('team', 'rw', { authScopes: ['team', 'ro', 'rw'] }),
      { kind: 'single', scope: 'rw', view: 'team' },
    );
    // all 通配恒放行
    assert.deepEqual(
      resolveChatWriteTarget('team', 'rw', { authScopes: ['all'] }),
      { kind: 'single', scope: 'rw', view: 'team' },
    );
    // null = 鉴权未启用
    assert.deepEqual(
      resolveChatWriteTarget('team', 'rw', { authScopes: null }),
      { kind: 'single', scope: 'rw', view: 'team' },
    );
  });
});

describe('工具层 · ki_sync_relation', () => {
  it('视图 + member → 真的写到成员库，结果回显 view/member', async () => {
    const out = await sync.run('team', {
      group: 'g', relation: 'r', module_info: '# 正文', member: 'rw', vector: false,
    });
    assert.equal(out.ok, true, `应成功，实际：${JSON.stringify(out)}`);
    assert.equal(out.scope, 'rw');
    assert.equal(out.view, 'team');
    assert.equal(out.member, 'rw');
  });

  it('视图未给 member → ok:false + VIEW_WRITE_NEEDS_MEMBER（不再抛 VIEW_NOT_WRITABLE）', async () => {
    const out = await sync.run('team', { group: 'g', relation: 'r', module_info: '# x', vector: false });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'VIEW_WRITE_NEEDS_MEMBER');
    assert.deepEqual(out.members, ['ro', 'rw']);
    assert.doesNotMatch(String(out.error), /只读聚合/);
  });

  it('视图 + 只读成员 → 仍由写锁抛 SCOPE_READONLY（解析层不得吞掉）', async () => {
    const out = await sync.run('team', {
      group: 'g', relation: 'r', module_info: '# x', member: 'ro', vector: false,
    });
    assert.equal(out.ok, false);
    assert.match(String(out.error), /为只读/);
    assert.match(String(out.error), /scope readonly ro --off/);
  });

  it('非视图：结果不新增 view/member 键（形状零变化）', async () => {
    const out = await sync.run('rw', { group: 'g', relation: 'r', module_info: '# x', vector: false });
    assert.equal(out.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(out, 'view'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(out, 'member'), false);
  });

  /**
   * ★ 越权端到端（Q1 回归）：工具层必须把 ctx.authScopes 传进解析器。
   *   只测解析器不够——漏传 ctx 时解析器退化为「全放行」，单测照样全绿。
   */
  it('★ ctx.authScopes 不足时写入被拒且不泄露成员名', async () => {
    const out = await sync.run(
      'team',
      { group: 'g', relation: 'r', module_info: '# 越权', member: 'rw', vector: false },
      { authScopes: ['team'] },
    );
    assert.equal(out.ok, false, `不得写入：${JSON.stringify(out)}`);
    assert.equal(out.code, 'VIEW_FORBIDDEN');
    assert.equal(out.members, undefined);
    assert.equal(out.writable, undefined);
  });

  it('ctx.authScopes 覆盖全部成员时正常写入', async () => {
    const out = await sync.run(
      'team',
      { group: 'g', relation: 'r', module_info: '# 正常', member: 'rw', vector: false },
      { authScopes: ['team', 'ro', 'rw'] },
    );
    assert.equal(out.ok, true, `应成功：${JSON.stringify(out)}`);
    assert.equal(out.scope, 'rw');
  });
});

describe('工具层 · ki_edit_relation 多轮定位', () => {
  it('首次 edit 要 member；后续 view/cancel 靠草稿文件反查真实库', async () => {
    const { executeSyncRelation } = await import('../src/sync-relation.js');
    const { executeGetModuleInfo } = await import('../src/get-module-info.js');

    await executeSyncRelation({
      scope: 'rw', group: 'g', relation: 'doc', moduleInfo: '# 标题\n第二行\n第三行\n', vector: false, wikiWriteback: false,
    });
    const info = await executeGetModuleInfo({ scope: 'rw', group: 'g', relation: 'doc' });
    const rev = String((info as { revision?: unknown }).revision ?? '');
    assert.ok(rev.length > 0, '取不到 revision，用例前提不成立');

    // 视图内首次 edit：必须 member
    const noMember = await edit.run('team', {
      action: 'edit', group: 'g', relation: 'doc', expected_revision: rev,
      edits: [{ start_line: 2, end_line: 2, new_text: 'x' }],
    });
    assert.equal(noMember.ok, false);
    assert.equal(noMember.code, 'VIEW_WRITE_NEEDS_MEMBER');

    const created = await edit.run('team', {
      action: 'edit', group: 'g', relation: 'doc', expected_revision: rev,
      edits: [{ start_line: 2, end_line: 2, new_text: '第二行已改' }], member: 'rw',
    });
    assert.equal(created.ok, true, `edit 应成功，实际：${JSON.stringify(created)}`);
    assert.equal(created.member, 'rw');
    const editId = String(created.editId);
    assert.ok(editId.length > 0);

    // ★ 关键：后续动作**不再传 member**，靠草稿文件反查
    const viewed = await edit.run('team', { action: 'view', edit_id: editId });
    assert.equal(viewed.ok, true, `view 应能反查真实库，实际：${JSON.stringify(viewed)}`);
    assert.equal(viewed.member, 'rw');
    assert.equal(viewed.status, 'editing');

    const cancelled = await edit.run('team', { action: 'cancel', edit_id: editId });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, 'cancelled');
  });

  it('草稿在多个成员库都不存在 → 不猜，退回 needs-member', async () => {
    const ghost = '00000000-0000-4000-8000-000000000000';
    const out = await edit.run('team', { action: 'view', edit_id: ghost });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'VIEW_WRITE_NEEDS_MEMBER');
  });

  /**
   * ★ 端到端回归（本文件最重要的一条）：
   *   edit → view → finish → **发布完成后继续 view 轮询到 published**。
   *
   * 最后一步是 `doc-editing` skill 的硬要求（finish 异步，必须轮询）。草稿一旦发布
   * 就会被移到 `.relation-edits/archive/`，若反查只 stat 活动路径，这一次轮询会退回
   * `VIEW_WRITE_NEEDS_MEMBER` —— 工具实现时实测踩过一次，故固化为用例。
   */
  it('finish 后草稿归档仍可反查（轮询到 published，正文真的写回成员库）', async () => {
    const { executeSyncRelation } = await import('../src/sync-relation.js');
    const { executeGetModuleInfo } = await import('../src/get-module-info.js');

    await executeSyncRelation({
      scope: 'rw', group: 'g', relation: 'flow', moduleInfo: '# 标题\n旧的第二行\n', vector: false, wikiWriteback: false,
    });
    const info = await executeGetModuleInfo({ scope: 'rw', group: 'g', relation: 'flow' });
    const rev = String((info as { revision?: unknown }).revision ?? '');

    const created = await edit.run('team', {
      action: 'edit', group: 'g', relation: 'flow', expected_revision: rev,
      edits: [{ start_line: 2, end_line: 2, new_text: '新的第二行' }], member: 'rw',
    });
    assert.equal(created.ok, true, `edit 应成功：${JSON.stringify(created)}`);
    const editId = String(created.editId);

    const viewed = await edit.run('team', { action: 'view', edit_id: editId });
    const queued = await edit.run('team', {
      action: 'finish', edit_id: editId, expected_revision: viewed.revision, request_id: 'wt-finish-1',
    });
    assert.equal(queued.ok, true, `finish 应成功：${JSON.stringify(queued)}`);

    // 轮询：发布是异步的，且草稿会被归档 —— 每一步都必须仍能反查到成员库
    let final: Record<string, unknown> = {};
    for (let i = 0; i < 60; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      final = await edit.run('team', { action: 'view', edit_id: editId });
      if (final.status === 'published' || final.status === 'failed') break;
    }
    assert.equal(final.status, 'published', `发布未完成：${JSON.stringify(final).slice(0, 300)}`);
    assert.equal(final.member, 'rw', '归档后的轮询仍须反查到成员库');

    const after = await executeGetModuleInfo({ scope: 'rw', group: 'g', relation: 'flow' });
    // 注意字段名是 content（不是 module_info）：写错会得到"正文没变"的假阳性
    assert.match(String((after as { content?: unknown }).content ?? ''), /新的第二行/);
  });
});