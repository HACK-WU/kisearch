/**
 * 检索耗时文案单测（lib/searchDuration.ts，REQ-20261202-002 R2 / R3）
 *
 * 锁住三条最容易做错的口径：
 *   1) 搜索中**不显示**上一次的旧耗时（重搜时 results 未清空，旧数字会被误读成这一次的）；
 *   2) 失败也显示，且「服务端回了 ok:false」与「服务端根本没回执」不能渲染成同一句话；
 *   3) 服务端字段缺失 / 负数 / NaN 时**宁可不显示**，不渲染 `NaNms`。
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
const { searchDurationLabel } = await vite.ssrLoadModule('/src/lib/searchDuration.ts');
after(async () => vite.close());

describe('searchDurationLabel / 正常取服务端耗时', () => {
  it('毫秒档原样显示', () => {
    assert.deepEqual(searchDurationLabel({ serverDurationMs: 337, settled: true }), {
      text: '耗时 337ms',
    });
  });

  it('秒档走 formatDurationMs 口径（≥1s 用秒、≥10s 取整）', () => {
    assert.equal(searchDurationLabel({ serverDurationMs: 2511, settled: true }).text, '耗时 2.5s');
    assert.equal(searchDurationLabel({ serverDurationMs: 39023, settled: true }).text, '耗时 39s');
  });

  it('服务端耗时优先于前端兜底', () => {
    const out = searchDurationLabel({ serverDurationMs: 120, fallbackDurationMs: 900, settled: true });
    assert.equal(out.text, '耗时 120ms');
  });
});

describe('searchDurationLabel / 未落地（搜索中）', () => {
  it('未落地时一律不显示（避免旧耗时与旧结果一起显示）', () => {
    assert.deepEqual(searchDurationLabel({ serverDurationMs: 337, settled: false }), {
      text: null,
    });
  });

  it('未落地时即使只有兜底值也不显示', () => {
    assert.equal(searchDurationLabel({ fallbackDurationMs: 500, settled: false }).text, null);
  });

  it('★ 回归：不能用 loading 当判据 —— 落地但 loading 尚未刷新时必须显示', () => {
    // React 18 把 setDurationXxx 与 setLoading(false) 批处理为同一次 render，
    // 那次 render 里 loading 仍是 true。若实现读取 loading，此用例会得到 null。
    const out = searchDurationLabel({ serverDurationMs: 337, settled: true });
    assert.equal(out.text, '耗时 337ms', '本轮已落地就应显示，不得被上一轮的 loading=true 挡住');
  });
});

describe('searchDurationLabel / 失败与兜底', () => {
  it('服务端没回执 → 用兜底值并标注口径不同', () => {
    assert.deepEqual(searchDurationLabel({ fallbackDurationMs: 210, settled: true }), {
      text: '耗时 210ms（含网络）',
    });
  });

  it('兜底值走同一格式化口径', () => {
    assert.equal(searchDurationLabel({ fallbackDurationMs: 2100, settled: true }).text, '耗时 2.1s（含网络）');
  });
});

describe('searchDurationLabel / 数据不可信', () => {
  it('都没有 → 不显示', () => {
    assert.deepEqual(searchDurationLabel({ settled: true }), { text: null });
  });

  it('服务端给 0 / 负数 / NaN / 非数字 → 视为缺失，不渲染异常值', () => {
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '123', null, undefined]) {
      const out = searchDurationLabel({ serverDurationMs: bad, settled: true });
      assert.equal(out.text, null, `serverDurationMs=${String(bad)} 不应产生文案`);
    }
  });

  it('服务端值非法但兜底值可用 → 用兜底并标注', () => {
    const out = searchDurationLabel({ serverDurationMs: 0, fallbackDurationMs: 88, settled: true });
    assert.equal(out.text, '耗时 88ms（含网络）');
  });

  it('兜底值同样拒绝非法值', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null]) {
      assert.equal(searchDurationLabel({ fallbackDurationMs: bad, settled: true }).text, null, `fallback=${String(bad)}`);
    }
  });
});