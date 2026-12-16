/**
 * event-workspace-http.test.ts —— HTTP 详情工作区透出（REQ-20261215-003 · S-07）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-workspace-http.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { createEvent } from '../src/lib/events/event-service.js';
import { getEventDetail, loadEventDetail } from '../src/lib/events/event-detail.js';
import {
  getEventWorktreePath,
  writeEventWorkspace,
  removeEventWorkspaceFile,
} from '../src/lib/events/workspace-store.js';
import type { EventWorkspaceRecord } from '../src/lib/events/types.js';
import { handleGovernanceRoutes } from '../src/lib/governance-http.js';

const scope = `ws-http-${Date.now()}`;
let server: http.Server;
let base = '';

async function getDetail(eventId: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${base}/api/governance/events/${encodeURIComponent(eventId)}?scope=${encodeURIComponent(scope)}`);
  return { status: res.status, body: await res.json() as Record<string, any> };
}

function makeRecord(eventId: string): EventWorkspaceRecord {
  const worktreePath = getEventWorktreePath(scope, eventId);
  fs.mkdirSync(worktreePath, { recursive: true });
  return {
    version: 1,
    eventId,
    origin: 'https://github.com/team/monitor.git',
    branch: 'feat/event-workspace',
    sourceRoot: '/tmp/monitor',
    rootLabel: scope,
    rootSource: 'scope',
    repoRoot: '/tmp/monitor',
    relativeRoot: '',
    worktreePath,
    commitHash: '8f3a2c9e71b4d6c50a1f2e3d4c5b6a7980f1e2d3',
    commitTitle: 'feat: 事件详情新增提交记录与 Issue 列表',
    createdAt: 1765800000000,
    updatedAt: 1765800000000,
  };
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  server = http.createServer((req, res) => {
    void handleGovernanceRoutes(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), { authScopes: null })
      .then((handled) => {
        if (!handled) { res.writeHead(404); res.end(); }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('工作区详情契约', () => {
  it('有工作区 → workspace 形状仅含 path / commitHash / commitTitle；无内部根字段', async () => {
    const ev = await createEvent(scope, { title: '工作区契约', typeId: 'et_1' });
    const record = makeRecord(ev.id);
    writeEventWorkspace(scope, record);

    const res = await getDetail(ev.id);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.workspace, {
      path: record.worktreePath,
      commitHash: record.commitHash,
      commitTitle: record.commitTitle,
    });
    for (const k of ['sourceRoot', 'repoRoot', 'relativeRoot', 'rootSource', 'rootLabel']) {
      assert.equal(k in res.body.workspace, false, `workspace 不应暴露内部字段 ${k}`);
    }
  });

  it('无记录 / 目录被删 → workspace 为 null（键始终存在）；旧 daemon 缺键前端按 null', async () => {
    const ev = await createEvent(scope, { title: '无工作区', typeId: 'et_1' });
    const empty = await getDetail(ev.id);
    assert.equal(empty.status, 200);
    assert.equal('workspace' in empty.body, true);
    assert.equal(empty.body.workspace, null);

    const record = makeRecord(ev.id);
    writeEventWorkspace(scope, record);
    fs.rmSync(record.worktreePath, { recursive: true, force: true });
    const gone = await getDetail(ev.id);
    assert.equal(gone.body.workspace, null);
  });

  it('loadEventDetail 默认不读工作区；includeWorkspace:true 才返回；MCP getEventDetail 不含 workspace', async () => {
    const ev = await createEvent(scope, { title: '隔离', typeId: 'et_1' });
    const record = makeRecord(ev.id);
    writeEventWorkspace(scope, record);

    assert.equal(loadEventDetail(scope, ev.id).workspace, null);
    assert.equal(loadEventDetail(scope, ev.id, { includeWorkspace: true }).workspace?.commitHash, record.commitHash);

    const mcp = JSON.stringify(getEventDetail(scope, { ref: ev.id }));
    assert.equal(mcp.includes('"workspace"'), false);
    assert.equal(mcp.includes(record.worktreePath), false);
  });

  it('清理记录后详情不含工作区', async () => {
    const ev = await createEvent(scope, { title: '清理后', typeId: 'et_1' });
    const record = makeRecord(ev.id);
    writeEventWorkspace(scope, record);
    removeEventWorkspaceFile(scope, ev.id);
    const res = await getDetail(ev.id);
    assert.equal(res.body.workspace, null);
  });
});
