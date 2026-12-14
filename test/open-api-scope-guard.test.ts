/**
 * open-api-scope-guard.test.ts —— `requireScopeAuthorized` 的对外文案与判定顺序（R-02，2026-12-11）
 *
 * 为什么单独钉文案：收敛 9 处手写块时最容易的翻车不是逻辑变了，而是**外部看到的字符串变了**
 * （4 种措辞 + hint 有无）。这里按各路由改写前的原文逐条断言，任何一处改动都会红。
 *
 * 运行：npx jiti test/open-api-scope-guard.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

import { requireScopeAuthorized } from '../src/lib/open-api/scope-guard.js';
import type { KiConfig } from '../src/lib/config.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-scope-guard-'));
const config = { _configPath: path.join(dir, 'config.yaml'), scopes: {} } as unknown as KiConfig;

/** 视图名：用于验证「视图名 → 400」分支（含与授权的先后顺序） */
const VIEW_NAME = 'team-view';
fs.writeFileSync(
  path.join(dir, 'views.json'),
  JSON.stringify({
    version: 2,
    views: {
      [VIEW_NAME]: { id: 'v_1', members: ['demo-kb'], createdAt: new Date().toISOString(), revision: 0 },
    },
  }),
  'utf-8',
);

function fakeRes(): { res: http.ServerResponse; state: { status: number; body: Record<string, unknown> } } {
  const state: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
  let raw = '';
  const res = {
    get writableEnded(): boolean { return state.status !== 0; },
    writeHead(code: number): unknown { state.status = code; return res; },
    end(chunk?: string): void {
      if (chunk) raw += chunk;
      state.body = raw ? JSON.parse(raw) : {};
    },
  };
  return { res: res as unknown as http.ServerResponse, state };
}

/** 调用一次并返回响应快照 */
function run(input: {
  scope?: string;
  principal?: { tokenId?: string; scopes: string[]; readOnly: boolean };
  action?: 'read' | 'write';
  verb?: '访问' | '读取';
  brief?: boolean;
  authHint?: string;
  view?: { message: string; hint?: string };
}): { status: number; body: Record<string, unknown> } {
  const { res, state } = fakeRes();
  const passed = requireScopeAuthorized({
    res,
    config,
    principal: input.principal ?? { scopes: ['other-kb'], readOnly: false },
    scope: input.scope ?? 'demo-kb',
    via: 'test',
    ...(input.action !== undefined ? { action: input.action } : {}),
    ...(input.verb !== undefined ? { verb: input.verb } : {}),
    ...(input.brief !== undefined ? { brief: input.brief } : {}),
    ...(input.authHint !== undefined ? { authHint: input.authHint } : {}),
    ...(input.view !== undefined ? { view: input.view } : {}),
  });
  assert.equal(passed, false, '应拒绝');
  return { status: state.status, body: state.body };
}

describe('scope-guard：403 文案与既有路由逐字一致', () => {
  it('默认（read / 访问 / 详版）：ping、doc、asset、events、atlas status', () => {
    const r = run({});
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'OPEN_API_SCOPE_FORBIDDEN');
    assert.equal(r.body.error, '该 Token 未被授权访问所请求的 scope（可在 ki 所在机器执行 ki mcp token list 查看授权范围）');
    assert.equal('hint' in r.body, false, '这些路由原本不带 hint');
  });

  it('brief（简版提示）：prune', () => {
    const r = run({ brief: true });
    assert.equal(r.body.error, '该 Token 未被授权访问所请求的 scope（用 ki mcp token list 核对授权范围）');
    assert.equal('hint' in r.body, false);
  });

  it('verb=读取：atlas md', () => {
    const r = run({ verb: '读取' });
    assert.equal(r.body.error, '该 Token 未被授权读取所请求的 scope（可在 ki 所在机器执行 ki mcp token list 查看授权范围）');
  });

  it('action=write：import 上传、atlas 安装包', () => {
    const r = run({ action: 'write' });
    assert.equal(r.body.error, '该 Token 未被授权写入所请求的 scope（用 ki mcp token list 核对授权范围）');
  });

  it('authHint：atlas 三端点自带出路提示', () => {
    const hint = '用 ki mcp token list 核对授权范围，或重新签发包含该库的 Token';
    const r = run({ authHint: hint });
    assert.equal(r.body.hint, hint);
  });

  it('授权通过时不写响应', () => {
    const { res, state } = fakeRes();
    const passed = requireScopeAuthorized({
      res,
      config,
      principal: { scopes: ['demo-kb'], readOnly: false },
      scope: 'demo-kb',
      via: 'test',
    });
    assert.equal(passed, true);
    assert.equal(state.status, 0);
  });

  it('`all` 通配放行', () => {
    const { res } = fakeRes();
    const passed = requireScopeAuthorized({
      res,
      config,
      principal: { scopes: ['all'], readOnly: false },
      scope: 'demo-kb',
      via: 'test',
    });
    assert.equal(passed, true);
  });
});

/*
 * 视图名分支（R-02 搬过来的 5 处拒绝）。
 *
 * 这一段此前**没有测试**（`open-api-readonly.test.ts` 文件头声称覆盖「400 视图名」，
 * 实际只有一条 `.skip` 的 member 用例），搬代码时改错码值或文案不会有任何信号 ——
 * 所以钉在这里：码值按 action 分叉、文案由调用方逐字给、顺序先视图后授权。
 */
describe('scope-guard：视图名分叉', () => {
  it('read → 400 OPEN_API_VIEW_UNSUPPORTED，文案与 hint 由调用方给', () => {
    const message = '视图不支持取件：请改用成员库名，如 scope=<库名>';
    const hint = '用 ki_scope_list 或 ping 的 scopes 取成员库名';
    const r = run({ scope: VIEW_NAME, principal: { scopes: [VIEW_NAME], readOnly: true }, view: { message, hint } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'OPEN_API_VIEW_UNSUPPORTED');
    assert.equal(r.body.error, message);
    assert.equal(r.body.hint, hint);
  });

  it('write → 400 OPEN_API_VIEW_NOT_WRITABLE（import 上传 / atlas 安装包）', () => {
    const message = `"${VIEW_NAME}" 是知识视图（多个库的检索视图），不能作为上传目标；请改为具体的库名`;
    const r = run({ scope: VIEW_NAME, action: 'write', view: { message } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'OPEN_API_VIEW_NOT_WRITABLE');
    assert.equal(r.body.error, message);
    // import / prune 原本不带 hint，给了 view 但没有 hint 时也不得凭空加
    assert.equal('hint' in r.body, false);
  });

  it('顺序：先判视图再判授权（未授权 + 视图名 → 400 而非 403）', () => {
    const r = run({ scope: VIEW_NAME, view: { message: '视图不支持事件查询：请改用成员库名，如 scope=<库名>' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'OPEN_API_VIEW_UNSUPPORTED');
  });

  it('未给 view 文案时用通用兜底（atlas 的防御路径）', () => {
    const r = run({ scope: VIEW_NAME, principal: { scopes: [VIEW_NAME], readOnly: true } });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, '视图不支持该操作：请改用成员库名，如 scope=<库名>');
    assert.equal(r.body.hint, '用 ki_scope_list 或 ping 的 scopes 取成员库名');
  });
});
