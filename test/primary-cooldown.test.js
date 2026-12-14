// 主通道 429 冷却 + 备用通道独立超时 —— 2026-10-24 实测驱动的两条守卫。
//
// 背景（Round 254/256）：
//   · 主通道 `opencode.ai/zen/v1/systemone` + `jev-1.13-free` 实测 17/17 条全 429
//     （`FreeUsageLimitError`），等 retry-after 40s 仍 429 ⇒ 免费额度硬耗尽。
//     而每条决策仍会先白等 0.3~0.8s 打这个必败请求。
//   · 备用通道 `typesafe/jev-1.14` 10 条里 3 条失败，**全部恰好卡在 3500ms**
//     （`DEFAULT_TIMEOUT_MS`）—— 是超时预算不够，不是网络断。
//
// 这两条都是「改了没改看不出」的类型：不报错、只是变慢/变差，所以必须有断言。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  queryJevReasoningEffort,
  getPrimaryCooldown,
  __resetPrimaryCooldown,
  parseRetryAfterMs,
  FALLBACK_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
} from '../lib/jev-client.js';

/** 装一个假 fetch：按 URL 决定回什么，并记录每次调用（url + timeout 由 AbortSignal 观察不到，改记 body.model）。 */
function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), model: body.model });
    return handler({ url: String(url), model: body.model, init });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const ok = (choice = 'high') => ({
  ok: true,
  headers: new Map(),
  json: async () => ({ answers: { effort: { choice, confidence: 0.9 } } }),
});

const rateLimited = (retryAfter = '30') => ({
  ok: false,
  status: 429,
  headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? retryAfter : null) },
  text: async () => '{"error":{"type":"FreeUsageLimitError"}}',
});

// 2026-11-02 用户指令「去掉 opencode 只用 openrouter」后，生产常量变成**单通道**
// （DEFAULT_ENDPOINT === FALLBACK_ENDPOINT === OpenRouter，且 client 只在
//  `fallbackEndpoint !== primaryEndpoint` 时才挂备用通道 ⇒ 生产配置下没有备用通道）。
// 本文件守的是**冷却 / 独立超时这套机制**，不该依赖生产常量有几条通道 ⇒
// 显式注入一主一备两个端点与模型，机制照旧被完整覆盖（不删断言、不放宽）。
const DUAL = {
  endpoint: 'https://primary.test/v1/systemone',
  model: 'jev-1.13-free',
  fallbackEndpoint: 'https://fallback.test/v1/systemone',
  fallbackModel: 'typesafe/jev-1.14',
};

test('parseRetryAfterMs:秒数 / HTTP-date / 垃圾值三种形态', () => {
  assert.equal(parseRetryAfterMs('30389'), 30_389_000);
  assert.equal(parseRetryAfterMs('1.5'), 1500);
  assert.equal(parseRetryAfterMs(''), 0);
  assert.equal(parseRetryAfterMs('abc'), 0);
  assert.equal(parseRetryAfterMs('-5'), 0);
  const at = Date.now() + 5000;
  const parsed = parseRetryAfterMs(new Date(at).toUTCString(), Date.now());
  assert.ok(parsed > 3000 && parsed <= 6000, `HTTP-date 应解析成约 5s，实际 ${parsed}`);
});

test('主通道 429 ⇒ 记冷却,下一条决策不再打主通道(只打备用)', async () => {
  __resetPrimaryCooldown();
  const stub = stubFetch(({ model }) => (model === 'jev-1.13-free' ? rateLimited('2') : ok('low')));
  try {
    const r1 = await queryJevReasoningEffort(`cooldown-probe-a-${Date.now()}`, {
      ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, cooldownMs: 60_000,
    });
    assert.equal(r1?.channel, 'fallback', '第一条：主通道 429 ⇒ 备用通道答');
    assert.equal(r1?.primarySkipped, false, '第一条必须真打过主通道');
    assert.equal(getPrimaryCooldown().active, true, '429 后必须进入冷却');
    assert.deepEqual(stub.calls.map((c) => c.model), ['jev-1.13-free', 'typesafe/jev-1.14']);

    stub.calls.length = 0;
    const r2 = await queryJevReasoningEffort(`cooldown-probe-b-${Date.now()}`, {
      ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, cooldownMs: 60_000,
    });
    assert.equal(r2?.primarySkipped, true, '冷却期内必须标记 primarySkipped');
    assert.deepEqual(stub.calls.map((c) => c.model), ['typesafe/jev-1.14'],
      '冷却期内**不许**再打主通道 —— 这正是省掉的那 0.3~0.8s');
  } finally {
    stub.restore();
    __resetPrimaryCooldown();
  }
});

test('冷却只由 429 触发:401/500 不冷却(配置错与临时故障不该被掩盖)', async () => {
  for (const status of [401, 500]) {
    __resetPrimaryCooldown();
    const stub = stubFetch(({ model }) => (model === 'jev-1.13-free'
      ? { ok: false, status, headers: { get: () => null }, text: async () => 'boom' }
      : ok('high')));
    try {
      const r = await queryJevReasoningEffort(`cooldown-${status}-${Date.now()}`, {
        ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, cooldownMs: 60_000,
      });
      assert.equal(r?.channel, 'fallback');
      assert.equal(getPrimaryCooldown().active, false, `HTTP ${status} 不该进冷却`);
    } finally {
      stub.restore();
      __resetPrimaryCooldown();
    }
  }
});

test('ignoreCooldown:排障时可强制真打主通道', async () => {
  __resetPrimaryCooldown();
  const stub = stubFetch(({ model }) => (model === 'jev-1.13-free' ? rateLimited('1') : ok('low')));
  try {
    await queryJevReasoningEffort(`ignore-a-${Date.now()}`, {
      ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, cooldownMs: 60_000,
    });
    stub.calls.length = 0;
    const r = await queryJevReasoningEffort(`ignore-b-${Date.now()}`, {
      ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, cooldownMs: 60_000, ignoreCooldown: true,
    });
    assert.equal(r?.primarySkipped, false);
    assert.equal(stub.calls[0]?.model, 'jev-1.13-free', 'ignoreCooldown 必须真的打主通道');
  } finally {
    stub.restore();
    __resetPrimaryCooldown();
  }
});

test('备用通道默认超时 = 主通道(两次实测结论相反,按「不显著就回退」保持 3500ms)', () => {
  // Round 254 见到 3 条恰好卡 3500ms 的失败 ⇒ 疑似预算不足；
  // Round 256 用同一工具同一语料、把预算放宽到 6000ms 复测 ⇒ **10/10 ok、最慢 1400ms**，
  // 没有一条接近 3.5s。结论：那 3 次是偶发，不是系统性预算不足。
  // 放宽预算在正常情况下零收益，只在真慢的尾部把「立即回落规则引擎」换成「最多等 6s」。
  // 所以默认值不动；但**保留**独立可调的能力，由下一条用例守。
  assert.equal(FALLBACK_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
});

test('fallbackTimeoutMs 覆盖真的作用在备用通道上(传 30ms ⇒ 备用超时失败并回落)', async () => {
  __resetPrimaryCooldown();
  const stub = stubFetch(async ({ model, init }) => {
    if (model === 'jev-1.13-free') return rateLimited('1');
    // 备用通道：慢 80ms，用 30ms 预算必然超时；用默认 6000ms 则成功。
    // ⚠ 假 fetch 必须自己尊重 AbortSignal —— 真 fetch 会因 abort 抛 AbortError，
    //   而一个「睡完就返回」的桩会让超时断言假绿（本轮实测踩到）。
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 80);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(t);
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
    return ok('max');
  });
  try {
    const fast = await queryJevReasoningEffort(`fb-timeout-fast-${Date.now()}`, {
      ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, fallbackTimeoutMs: 30, cooldownMs: 1,
    });
    assert.equal(fast, null, '30ms 预算下备用通道必须超时 ⇒ 全通道失败返回 null');

    __resetPrimaryCooldown();
    const slow = await queryJevReasoningEffort(`fb-timeout-slow-${Date.now()}`, {
      ...DUAL, apiKey: 'k', fallbackApiKey: 'fk', timeoutMs: 500, fallbackTimeoutMs: 2000, cooldownMs: 1,
    });
    assert.equal(slow?.tier, 'max', '放宽预算后同一条请求必须能拿到答案');
  } finally {
    stub.restore();
    __resetPrimaryCooldown();
  }
});
