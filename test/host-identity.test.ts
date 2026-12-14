/**
 * host-identity.test.ts —— 启动 host 的三义分流与 Host 校验（REQ-20261214-001）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/host-identity.test.ts
 *
 * 覆盖：四类 host 的 bind/public/connect 推导（含域名归一、尾部点、IPv6）/
 *       非法取值 fail-loud 的判据 / Host 头解析 / 校验放行与 403 / 回环豁免 /
 *       --allowed-hosts 并集 / SDK allowedHosts 的分流。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkHostHeader,
  describeInvalidHost,
  normalizeHostname,
  parseHostHeader,
  resolveHostIdentity,
  sdkAllowedHosts,
} from '../src/lib/host-identity.js';

const PORT = 7433;

describe('resolveHostIdentity：四类 host 推导', () => {
  it('127.0.0.1：绑定=对外=自连，给链接，不校验 Host', () => {
    const id = resolveHostIdentity('127.0.0.1', PORT);
    assert.equal(id.kind, 'loopback');
    assert.equal(id.bindHost, '127.0.0.1');
    assert.equal(id.publicHost, '127.0.0.1');
    assert.equal(id.connectHost, '127.0.0.1');
    assert.equal(id.publicBase, `http://127.0.0.1:${PORT}`);
    assert.equal(id.enforceHostname, null);
  });

  it('::1：IPv6 回环，publicBase 带方括号', () => {
    const id = resolveHostIdentity('::1', PORT);
    assert.equal(id.kind, 'loopback');
    assert.equal(id.publicBase, `http://[::1]:${PORT}`);
  });

  it('localhost：不当作对外身份（不给链接），自连 127.0.0.1', () => {
    const id = resolveHostIdentity('localhost', PORT);
    assert.equal(id.kind, 'loopback-name');
    assert.equal(id.bindHost, 'localhost');
    assert.equal(id.publicHost, null);
    assert.equal(id.connectHost, '127.0.0.1');
    assert.equal(id.publicBase, null);
    assert.equal(id.enforceHostname, null);
  });

  it('通配（0.0.0.0 / :: / *）：绑定照原值，无对外身份', () => {
    for (const raw of ['0.0.0.0', '::', '*']) {
      const id = resolveHostIdentity(raw, PORT);
      assert.equal(id.kind, 'wildcard', raw);
      assert.equal(id.publicHost, null, raw);
      assert.equal(id.connectHost, '127.0.0.1', raw);
      assert.equal(id.publicBase, null, raw);
      assert.equal(id.enforceHostname, null, raw);
    }
  });

  it('具体 IP：绑定=对外=自连，给链接，不校验 Host', () => {
    const id = resolveHostIdentity('192.168.1.10', PORT);
    assert.equal(id.kind, 'ip');
    assert.equal(id.bindHost, '192.168.1.10');
    assert.equal(id.publicHost, '192.168.1.10');
    assert.equal(id.connectHost, '192.168.1.10');
    assert.equal(id.publicBase, `http://192.168.1.10:${PORT}`);
    assert.equal(id.enforceHostname, null);
  });

  it('域名：绑 0.0.0.0、对外身份=域名、自连 127.0.0.1、启用 Host 校验', () => {
    const id = resolveHostIdentity('www.example.com', PORT);
    assert.equal(id.kind, 'domain');
    assert.equal(id.bindHost, '0.0.0.0');
    assert.equal(id.publicHost, 'www.example.com');
    assert.equal(id.connectHost, '127.0.0.1');
    assert.equal(id.publicBase, `http://www.example.com:${PORT}`);
    assert.equal(id.enforceHostname, 'www.example.com');
  });

  it('域名归一：大写与尾部点等价', () => {
    for (const raw of ['WWW.Example.com', 'www.example.com.', 'WWW.Example.COM.']) {
      const id = resolveHostIdentity(raw, PORT);
      assert.equal(id.kind, 'domain', raw);
      assert.equal(id.publicHost, 'www.example.com', raw);
      assert.equal(id.enforceHostname, 'www.example.com', raw);
    }
  });

  it('非法取值一律 invalid（带协议 / 带端口 / 空格 / 空）', () => {
    for (const raw of ['http://x', 'https://x/y', 'www.example.com:7433', 'x:1', 'not a host', '', '   ']) {
      assert.equal(resolveHostIdentity(raw, PORT).kind, 'invalid', JSON.stringify(raw));
    }
  });

  it('describeInvalidHost 给出可照做的正确写法（带 --port 提示）', () => {
    const msg = describeInvalidHost('www.example.com:7433');
    assert.match(msg, /www\.example\.com:7433/);
    assert.match(msg, /--port/);
    assert.match(msg, /http:\/\//);
  });
});

describe('parseHostHeader', () => {
  it('拆 host 与 port（含 IPv6 方括号）', () => {
    assert.deepEqual(parseHostHeader('127.0.0.1:7433'), { hostname: '127.0.0.1', port: '7433' });
    assert.deepEqual(parseHostHeader('[::1]:7433'), { hostname: '::1', port: '7433' });
    assert.deepEqual(parseHostHeader('ki.example.com'), { hostname: 'ki.example.com', port: '' });
    assert.deepEqual(parseHostHeader('WWW.Example.com.:443'), { hostname: 'WWW.Example.com.', port: '443' });
  });

  it('非法 / 缺失返回 null', () => {
    assert.equal(parseHostHeader(undefined), null);
    assert.equal(parseHostHeader(''), null);
    assert.equal(parseHostHeader('http://x'), null);
    assert.equal(parseHostHeader('a/b'), null);
  });

  it('normalizeHostname 大小写与尾部点归一', () => {
    assert.equal(normalizeHostname('WWW.Example.com.'), 'www.example.com');
    assert.equal(normalizeHostname('[::1]'), '::1');
  });
});

describe('checkHostHeader', () => {
  const domain = resolveHostIdentity('www.example.com', PORT);

  it('没有对外身份（通配 / localhost）时不校验，任何 Host 都放行', () => {
    for (const raw of ['0.0.0.0', 'localhost']) {
      const id = resolveHostIdentity(raw, PORT);
      assert.equal(checkHostHeader('evil.com', id, '10.0.0.9'), null, raw);
    }
  });

  it('域名实例：命中（带/不带端口、大小写、尾部点）放行', () => {
    for (const host of ['www.example.com:7433', 'www.example.com', 'WWW.Example.COM:7433', 'www.example.com.:7433']) {
      assert.equal(checkHostHeader(host, domain, '10.0.0.9'), null, host);
    }
  });

  it('域名实例：不命中 → 403 但对外只有 Forbidden（不回显域名与处置办法）', () => {
    const reject = checkHostHeader('127.0.0.1:7433', domain, '10.0.0.9');
    assert.ok(reject);
    assert.equal(reject.status, 403);
    assert.deepEqual(reject.body, { ok: false, error: 'Forbidden' });
    assert.equal(reject.rpcMessage, 'Forbidden');
    // 关键：响应体不得出现正确域名、别名配置、回环旁路 —— 那等于把答案告诉扫描者
    const publicText = JSON.stringify(reject.body) + reject.rpcMessage;
    assert.ok(!publicText.includes('www.example.com'), '响应体不得回显正确域名');
    assert.ok(!publicText.includes('--allowed-hosts'));
    assert.ok(!publicText.includes('127.0.0.1'));
    // 细节只允许进本机日志
    assert.match(reject.detail, /www\.example\.com/);
    assert.match(reject.detail, /10\.0\.0\.9/);
  });

  it('域名实例：缺少 Host 头 → 403 Forbidden（细节进 detail）', () => {
    const reject = checkHostHeader(undefined, domain, '10.0.0.9');
    assert.equal(reject?.body.error, 'Forbidden');
    assert.match(reject!.detail, /缺少可识别的 Host 头/);
  });

  it('回环来源始终放行（探活 / status / 本机排障）', () => {
    assert.equal(checkHostHeader('127.0.0.1:7433', domain, '127.0.0.1'), null);
    assert.equal(checkHostHeader('127.0.0.1:7433', domain, '::1'), null);
    assert.equal(checkHostHeader('evil.com', domain, '::ffff:127.0.0.1'), null);
  });

  it('--allowed-hosts 是并集（按 hostname 比较，忽略端口差异）', () => {
    assert.equal(checkHostHeader('ki.example.com:7433', domain, '10.0.0.9', ['ki.example.com']), null);
    assert.equal(checkHostHeader('ki.example.com', domain, '10.0.0.9', ['ki.example.com:7433']), null);
    assert.equal(checkHostHeader('other.example.com', domain, '10.0.0.9', ['ki.example.com'])?.body.error, 'Forbidden');
  });
});

describe('sdkAllowedHosts', () => {
  it('域名身份不传给 SDK（判据不同，由 checkHostHeader 独占）', () => {
    assert.equal(sdkAllowedHosts(resolveHostIdentity('www.example.com', PORT), ['a.com']), undefined);
  });

  it('其余身份原样透传（既有语义不变）', () => {
    assert.deepEqual(sdkAllowedHosts(resolveHostIdentity('0.0.0.0', PORT), ['a.com']), ['a.com']);
    assert.equal(sdkAllowedHosts(resolveHostIdentity('0.0.0.0', PORT), undefined), undefined);
  });
});
