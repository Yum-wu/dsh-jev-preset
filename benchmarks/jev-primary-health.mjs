// jev-primary-health.mjs —— 量化 JEV **主通道**的失败率（真实 prompt，只打主通道）
//
// 为什么要这个工具：
//   Round 253 把「这条档位是主通道还是备用通道判的」做进了 UI（胶囊上的 `·备用`）。
//   但 UI 只能看到**单条**决策，看不到「主通道到底几成能用」。
//   主通道是免费档 `jev-1.13-free` + 3.5s 超时，若它长期不可用，
//   那么「JEV 模型判档」这块实际上一直由付费备用通道 `typesafe/jev-1.14` 代劳 ——
//   这是**架构事实**，必须用数字确定，不能靠个别请求的 reason 后缀推断。
//
// 做法：
//   · 取本机真实用户 prompt（复用 tools/effort-distribution.mjs 的解码与系统注入过滤）
//   · 用 `fallbackEndpoint: ''` **强制关闭备用通道**（jev-client 既有契约，见 lib/jev-client.js:372）
//   · 逐条打主通道，记录 ok / 失败类别 / 延迟
//   · 判据：失败率 > `--max-fail-pct`（默认 50）⇒ exit 1
//
// 用法：
//   node benchmarks/jev-primary-health.mjs                    # 默认 20 条、3.5s 超时
//   node benchmarks/jev-primary-health.mjs --samples 40 --max-fail-pct 30
//   node benchmarks/jev-primary-health.mjs --channel fallback   # 只测备用通道（OpenRouter）
//   node benchmarks/jev-primary-health.mjs --selftest          # 离线自检，不出网

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  queryJevReasoningEffort, getLastFailure, resolveFallbackApiKey,
  DEFAULT_TIMEOUT_MS, DEFAULT_MODEL, DEFAULT_ENDPOINT,
  FALLBACK_MODEL, FALLBACK_ENDPOINT,
} from '../lib/jev-client.js';
import { decodeSession, extractPrompt, isSystemPrompt } from '../../../tools/effort-distribution.mjs';
import fs from 'node:fs';
import os from 'node:os';

const SESSIONS = path.join(os.homedir(), '.dsh', 'sessions');

/** 纯函数：把逐条结果汇总成可判定的统计。 */
export function summarizeRuns(runs) {
  const n = runs.length;
  const ok = runs.filter((r) => r.ok).length;
  const fail = n - ok;
  const kinds = {};
  for (const r of runs) {
    if (r.ok) continue;
    const k = r.kind || 'unknown';
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  const lat = runs.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p) => (lat.length === 0 ? 0 : lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))]);
  return {
    n,
    ok,
    fail,
    failPct: n === 0 ? 0 : Math.round((fail / n) * 1000) / 10,
    kinds,
    p50: pct(50),
    p90: pct(90),
    max: lat.length ? lat[lat.length - 1] : 0,
  };
}

function listSessionFiles(days, limit) {
  const cutoff = Date.now() - days * 86400 * 1000;
  const found = [];
  if (!fs.existsSync(SESSIONS)) return found;
  for (const slug of fs.readdirSync(SESSIONS)) {
    const slugDir = path.join(SESSIONS, slug);
    if (!fs.statSync(slugDir).isDirectory()) continue;
    for (const sid of fs.readdirSync(slugDir)) {
      const f = path.join(slugDir, sid, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(f)) continue;
      const st = fs.statSync(f);
      if (st.mtimeMs < cutoff) continue;
      found.push({ file: f, mtime: st.mtimeMs });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, limit);
}

/** 纯函数：从候选里等距抽取 N 条（保证跨会话/跨长度都覆盖到，不是只取最近的）。 */
export function pickSpread(items, n) {
  if (items.length <= n) return items.slice();
  const out = [];
  const stride = items.length / n;
  for (let i = 0; i < n; i++) out.push(items[Math.floor(i * stride)]);
  return out;
}

function selftest() {
  const fails = [];
  const ck = (name, cond) => { if (!cond) fails.push(name); };

  const s = summarizeRuns([
    { ok: true, ms: 100 }, { ok: true, ms: 300 },
    { ok: false, ms: 3500, kind: 'timeout' }, { ok: false, ms: 3500, kind: 'timeout' },
    { ok: false, ms: 50, kind: 'rate_limit' },
  ]);
  ck('n 统计正确', s.n === 5);
  ck('ok/fail 分开计', s.ok === 2 && s.fail === 3);
  ck('失败率一位小数', s.failPct === 60);
  ck('失败类别聚合', s.kinds.timeout === 2 && s.kinds.rate_limit === 1);
  ck('p50 落在中位', s.p50 === 300);
  ck('max 是最大值', s.max === 3500);

  ck('空输入不炸', summarizeRuns([]).n === 0 && summarizeRuns([]).failPct === 0);
  ck('全成功失败率 0', summarizeRuns([{ ok: true, ms: 10 }]).failPct === 0);

  const items = Array.from({ length: 100 }, (_, i) => i);
  const picked = pickSpread(items, 10);
  ck('抽样条数正确', picked.length === 10);
  ck('抽样等距覆盖', picked[0] === 0 && picked[9] === 90);
  ck('样本不足时全取', pickSpread([1, 2], 10).length === 2);
  ck('抽样不重复', new Set(picked).size === 10);

  if (fails.length) {
    console.log('SELFTEST FAILED:');
    for (const f of fails) console.log('  - ' + f);
    return 1;
  }
  console.log('SELFTEST OK（13 条断言）');
  return 0;
}

async function collectPrompts(days, limit, minLen) {
  const files = listSessionFiles(days, limit);
  const prompts = [];
  let raw = 0;
  let sys = 0;
  for (const { file } of files) {
    let records;
    try { ({ records } = decodeSession(file)); } catch { continue; }
    for (const r of records) {
      const text = extractPrompt(r);
      if (!text) continue;
      raw += 1;
      if (isSystemPrompt(text)) { sys += 1; continue; }
      if (text.length < minLen) continue;
      prompts.push(text);
    }
  }
  return { files: files.length, raw, sys, prompts };
}

async function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--selftest')) return selftest();

  let samples = 20;
  let days = 21;
  let limit = 80;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let maxFailPct = 50;
  let minLen = 12;
  let channel = 'primary';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--samples') samples = Number(args[++i]);
    else if (args[i] === '--days') days = Number(args[++i]);
    else if (args[i] === '--limit') limit = Number(args[++i]);
    else if (args[i] === '--timeout') timeoutMs = Number(args[++i]);
    else if (args[i] === '--max-fail-pct') maxFailPct = Number(args[++i]);
    else if (args[i] === '--min-len') minLen = Number(args[++i]);
    else if (args[i] === '--channel') channel = args[++i];
  }
  if (channel !== 'primary' && channel !== 'fallback') {
    console.error(`--channel 只能是 primary 或 fallback（收到 ${channel}）`);
    return 2;
  }
  // 测哪条通道，就把那条通道当**唯一**通道打：另一条用空串强制关闭
  // （jev-client 的既有契约：`fallbackEndpoint: ''` ⇒ 不挂备用通道）。
  const target = channel === 'primary'
    ? { endpoint: DEFAULT_ENDPOINT, model: DEFAULT_MODEL, apiKey: process.env.JEV_API_KEY || '' }
    : { endpoint: FALLBACK_ENDPOINT, model: FALLBACK_MODEL, apiKey: resolveFallbackApiKey() };
  if (channel === 'fallback' && !target.apiKey) {
    console.error('备用通道没有可用的 OPENROUTER key（JEV_FALLBACK_API_KEY / OPENROUTER_API_KEY / 注册表）');
    return 2;
  }

  const { files, raw, sys, prompts } = await collectPrompts(days, limit, minLen);
  if (prompts.length === 0) {
    console.error(`没有可用的真实 prompt（${SESSIONS}）`);
    return 2;
  }
  const picked = pickSpread(prompts, samples);

  console.log(`语料：会话文件 ${files} 个 · 用户消息 ${raw} 条（排除系统注入 ${sys} 条）· 候选 ${prompts.length} 条`);
  console.log(`探针：只打 **${channel}** 通道 ${target.endpoint} · 模型 ${target.model} · 超时 ${timeoutMs}ms · 另一条通道已强制关闭`);
  console.log(`抽样：${picked.length} 条（等距，覆盖跨会话与不同长度）`);
  console.log('');

  const runs = [];
  for (let i = 0; i < picked.length; i++) {
    const text = picked[i];
    const t0 = Date.now();
    let res = null;
    try {
      res = await queryJevReasoningEffort(text, {
        endpoint: target.endpoint,
        model: target.model,
        apiKey: target.apiKey,
        fallbackEndpoint: '',
        timeoutMs,
      });
    } catch (e) {
      res = null;
    }
    const ms = Date.now() - t0;
    const f = getLastFailure();
    const ok = res !== null;
    runs.push({ ok, ms, kind: ok ? null : (f?.kind ?? 'unknown'), status: ok ? 200 : (f?.status ?? 0), len: text.length, tier: ok ? res.tier : null });
    const label = ok ? `ok   ${String(res.tier).padEnd(6)}` : `FAIL ${String(runs[i].kind).padEnd(6)}`;
    console.log(`  ${String(i + 1).padStart(2)}. ${label} ${String(ms).padStart(5)}ms  len=${String(text.length).padStart(4)}  ${text.slice(0, 46).replace(/\s+/g, ' ')}`);
  }

  const s = summarizeRuns(runs);
  console.log('');
  const chanLabel = channel === 'primary' ? '主通道' : '备用通道';
  console.log(`${chanLabel}：ok ${s.ok} / fail ${s.fail}（失败率 **${s.failPct}%**）· 延迟 p50 ${s.p50}ms / p90 ${s.p90}ms / max ${s.max}ms`);
  if (Object.keys(s.kinds).length) {
    console.log('失败类别：' + Object.entries(s.kinds).map(([k, v]) => `${k}×${v}`).join(' · '));
  }

  if (s.failPct > maxFailPct) {
    console.log(`\nFAIL ${chanLabel}失败率 ${s.failPct}% > 阈值 ${maxFailPct}% ⇒ 这条通道基本不可用`);
    return 1;
  }
  console.log(`\nPASS ${chanLabel}失败率 ${s.failPct}% <= 阈值 ${maxFailPct}%`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main(process.argv));
}
