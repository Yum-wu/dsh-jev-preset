// dsh-auto-reasoning 单元测试（node --test）
//   node --test plugins/dsh-auto-reasoning/test/*.test.js
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTO_EFFORT_SENTINEL,
  SKIP_NONE,
  SKIP_NO_LADDER,
  SKIP_ERROR,
  SKIP_NO_PROMPT,
  createAutoEffortDecision,
  shouldTakeOver,
  promptFromInbox,
  promptFromEvents,
  promptFromFrozenMessages,
  textOfContent,
} from '../lib/index.js';
import { scoreTaskComplexity, projectEffortOntoLadder, decideReasoningEffort } from '../lib/auto-reasoning.js';
import {
  hashPrompt,
  buildCacheKey,
  EFFORT_CRITERIA,
  DEFAULT_ENDPOINT,
  DEFAULT_MODEL,
  FALLBACK_ENDPOINT,
  FALLBACK_MODEL,
  pickFallbackKey,
  parseRegQueryValue,
} from '../lib/jev-client.js';

test('哨兵值是 auto，且不属 cordis 合法档位', () => {
  assert.equal(AUTO_EFFORT_SENTINEL, 'auto');
  const legal = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  assert.ok(!legal.includes(AUTO_EFFORT_SENTINEL));
});

test('接管判据:哨兵 / 自己回音 / undefined(换模型子代理) 三条都接管', () => {
  assert.equal(shouldTakeOver({ reasoningEffort: 'auto' }, undefined).via, 'sentinel');
  assert.equal(shouldTakeOver({ reasoningEffort: 'high' }, 'high').via, 'echo');
  assert.equal(shouldTakeOver({ reasoningEffort: undefined }, 'high').via, 'orphan');
});

test('接管判据:用户手选档位(≠我上次写的)一律放行', () => {
  const r = shouldTakeOver({ reasoningEffort: 'low' }, 'high');
  assert.equal(r.take, false);
  // 2026-10-05 语义反转后，这里从 'none' 改名为 'handpicked' ——
  // 放行结论不变，但胶囊要靠这个名字显示「已让位给你手选的档位」，不再静默。
  assert.equal(r.via, 'handpicked');
});

test('接管判据:本插件从未写过(previousMine=undefined)时,具体档位不接管', () => {
  assert.equal(shouldTakeOver({ reasoningEffort: 'medium' }, undefined).take, false);
});

// ── 严格接管(UI 点击授权)────────────────────────────────────────────────
test('严格模式:strict=true 时任何 incoming 都接管,含用户手选档位', () => {
  assert.equal(shouldTakeOver({ reasoningEffort: 'low' }, undefined, true).via, 'forced');
  assert.equal(shouldTakeOver({ reasoningEffort: 'high' }, 'high', true).via, 'forced');
  assert.equal(shouldTakeOver({ reasoningEffort: 'auto' }, undefined, true).via, 'forced');
});

test('严格模式:strict 优先于其它判据(via 恒为 forced)', () => {
  assert.equal(shouldTakeOver({ reasoningEffort: 'auto' }, 'auto', true).via, 'forced');
  assert.equal(shouldTakeOver({ reasoningEffort: undefined }, undefined, true).via, 'forced');
});

// ── 默认接管 + 手选让位(2026-10-05 语义反转)─────────────────────────────
test('默认(非严格):哨兵 / 回音 / 孤儿 三条仍接管', () => {
  assert.equal(shouldTakeOver({ reasoningEffort: 'auto' }, undefined, false).take, true);
  assert.equal(shouldTakeOver({ reasoningEffort: 'high' }, 'high', false).via, 'echo');
  assert.equal(shouldTakeOver({ reasoningEffort: undefined }, 'high', false).via, 'orphan');
});

test('默认(非严格):incoming 是本插件没写过的具体档位 = 用户手选 → 让位', () => {
  // 「默认接管、遇手选中断」的全部实现就在这里，不依赖任何额外状态：
  // auto 接管后把自己选的档位写进 header，下一轮 incoming === 上次写的 → isMyEcho → 继续接管；
  // 用户一旦手选，incoming 变成别的档位 → 三条都不命中 → 让位。
  assert.deepEqual(shouldTakeOver({ reasoningEffort: 'low' }, undefined, false), { take: false, via: 'handpicked' });
  assert.deepEqual(shouldTakeOver({ reasoningEffort: 'high' }, 'low', false), { take: false, via: 'handpicked' });
  assert.deepEqual(shouldTakeOver({ reasoningEffort: 'medium' }, 'high', false), { take: false, via: 'handpicked' });
});

test('严格模式:能压过手选 —— 手选期间回到 auto 的唯一出口', () => {
  assert.equal(shouldTakeOver({ reasoningEffort: 'low' }, 'high', true).take, true);
});

test('严格模式:只有显式 true 才算开启,不接受 truthy 值', () => {
  // 严格模式会覆盖用户显式选择，宁可漏开不可误开。
  for (const v of ['true', 1, {}, 'yes', []]) {
    assert.equal(shouldTakeOver({ reasoningEffort: 'low' }, undefined, v).take, false, `不应因 ${JSON.stringify(v)} 开启`);
  }
});

test('阶梯投影:想要 high 时给 high 而不是 medium', () => {
  assert.equal(projectEffortOntoLadder(8, ['low', 'medium', 'high']).target, 'high');
  assert.equal(projectEffortOntoLadder(9, ['low', 'medium', 'high']).target, 'high');
});

test('阶梯投影:模型没有 high 就向下退,绝不报错档', () => {
  assert.equal(projectEffortOntoLadder(9, ['low', 'medium']).target, 'medium');
  assert.equal(projectEffortOntoLadder(9, ['minimal', 'low']).target, 'low');
});

test('阶梯投影:支持 xhigh/max 的模型按意图给满', () => {
  assert.equal(projectEffortOntoLadder(9, ['off', 'low', 'medium', 'high', 'xhigh', 'max']).target, 'max');
  // 2026-10-31 R471b 调整：max 门槛从 score>=7 下调到 score>=5。
  //   依据：945 条真人 prompt 的打分只落在 {2,5,7,9}，阈值 7 时 max 只有 5.4%，
  //   用户要求的「30% 以上用 max」永远达不到；阈值 5 让 5 分（standard_development_task）也算 max。
  assert.equal(projectEffortOntoLadder(7, ['off', 'low', 'medium', 'high', 'xhigh', 'max']).target, 'max');
  assert.equal(projectEffortOntoLadder(5, ['off', 'low', 'medium', 'high', 'xhigh', 'max']).target, 'max');
  assert.equal(projectEffortOntoLadder(4, ['off', 'low', 'medium', 'high', 'xhigh', 'max']).target, 'high');
  assert.equal(projectEffortOntoLadder(3, ['off', 'low', 'medium', 'high', 'xhigh', 'max']).target, 'low');
});

test('阶梯投影:封顶 ceiling 生效与默认保持', () => {
  // score=10, ceiling='high' => target === 'high'
  assert.equal(projectEffortOntoLadder(10, ['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'high').target, 'high');
  // score=10, ceiling='max' (或省略) => target === 'max' (证明默认不回归)
  assert.equal(projectEffortOntoLadder(10, ['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'max').target, 'max');
  assert.equal(projectEffortOntoLadder(10, ['off', 'low', 'medium', 'high', 'xhigh', 'max']).target, 'max');
  // 同步决策链路 decideReasoningEffort 也能透传 ceiling
  assert.equal(decideReasoningEffort('排查分布式死锁并发写资金账户导致状态机卡死', ['low', 'medium', 'high', 'max'], 'high').matchedEffort, 'high');
  assert.equal(decideReasoningEffort('排查分布式死锁并发写资金账户导致状态机卡死', ['low', 'medium', 'high', 'max']).matchedEffort, 'max');
});

test('R469 方案 C\': 会话粘性与打分拼接真实用例', () => {
  // 1. 单会话首次短追问（无历史）仍判 low，不许因为粘性把首轮抬高
  const first = decideReasoningEffort('好的继续', ['low', 'medium', 'high', 'max']);
  assert.equal(first.matchedEffort, 'low');
  assert.equal(first.score, 2);

  // 2. 复杂任务打分 >= 7 触发 max 档
  const complexTask = '帮我重构这个多线程并发死锁问题并推导状态机';
  const scored = scoreTaskComplexity(complexTask);
  assert.ok(scored.score >= 7, '高复杂度任务打分必须 >= 7');
  const proj = projectEffortOntoLadder(scored.score, ['low', 'medium', 'high', 'max'], 'max');
  assert.equal(proj.target, 'max');

  // 3. 封顶 ceiling=high 时严格压到 high
  const projCapped = projectEffortOntoLadder(scored.score, ['low', 'medium', 'high', 'max'], 'high');
  assert.equal(projCapped.target, 'high');
});

test('阶梯投影:空阶梯 / 单档阶梯', () => {
  assert.equal(projectEffortOntoLadder(5, []).target, 'medium');
  assert.equal(projectEffortOntoLadder(5, ['high']).target, 'high');
});

test('规则评分:资金/并发高危得 9,已识别的日常工具型得 2', () => {
  assert.equal(scoreTaskComplexity('帮我查一下资金风控死锁状态机').score, 9);
  assert.equal(scoreTaskComplexity('帮我 grep 一下所有 TODO 的位置').score, 2);
});

// ── 默认档策略:2026-10-06 定案为 low（此前在 low/medium 之间反复过两次）──────
test('未命中任何特征时默认给 low —— 依据是真实 prompt 分布，不是直觉', () => {
  // 定案依据（120 条真实 prompt + SystemOne 打标，见 lib/auto-reasoning.js 注释）：
  //   未命中批 n=39，SystemOne 判 low 占 71.8%；默认 medium 只对 23.1%。
  //   未命中批长度中位 17 字符 —— 几乎全是短对话式追问，本就不需要深推理。
  const r = scoreTaskComplexity('帮我看看这个东西行不行');
  assert.equal(r.score, 2);
  assert.equal(r.reason, 'unmatched_default_low');

  // 反例守卫：真正的高危特征仍必须先被前面的分支拦下，不能被默认档吃掉
  assert.equal(scoreTaskComplexity('这个我不确定，可能是死锁').score, 9);
  // 反例守卫：常规开发特征也不得掉到默认档
  assert.equal(scoreTaskComplexity('帮我实现一个分页接口').score, 5);
});

test('低危过滤只收「读取已有内容」的意图,不收「产出新东西」的意图', () => {
  // `输出` / `显示` / `打印` 单独出现时两种意图都可能，所以只收带补语的形态。
  assert.equal(scoreTaskComplexity('把这个文件的第 42 行打印出来').score, 2);
  assert.equal(scoreTaskComplexity('README 里「快速开始」这一节讲了什么？').score, 2);
  // 「打印日志到文件」是开发任务，不该被 low 捞走
  assert.notEqual(scoreTaskComplexity('实现一个把日志打印到文件的模块').score, 2);
});

// ── 缓存键:2026-10-05 修的串味缺陷 ──────────────────────────────────────
test('hashPrompt:确定性,同输入必同输出', () => {
  assert.equal(hashPrompt('abc'), hashPrompt('abc'));
  assert.notEqual(hashPrompt('abc'), hashPrompt('abd'));
});

test('缓存键:前 300 字符相同但后面不同 → 必须不同键(原缺陷)', () => {
  // 原实现是 prompt.slice(0,300) 做键 —— 下面两条会共用同一条决策，
  // 而那条决策恰恰是「思考档位」：把资金死锁排查当成今天天气来定档，代价实且完全静默。
  const prefix = '先看一下这个项目的结构，然后'.padEnd(300, '。');
  const A = `${prefix}\n【任务A】今天天气怎么样？`;
  const B = `${prefix}\n【任务B】排查分布式死锁：爆仓清算并发写账户导致资金状态机卡死。`;
  assert.equal(A.slice(0, 300), B.slice(0, 300), '前置条件:前 300 字符确实完全相同');
  assert.notEqual(buildCacheKey('e', 'm', A), buildCacheKey('e', 'm', B), '★修复:两者不得共用缓存键');
});

test('缓存键:完全相同的 prompt 仍然命中缓存(别把缓存改没了)', () => {
  const P = '把这个函数改成 O(n) 并说明为什么正确。';
  assert.equal(buildCacheKey('e', 'm', P), buildCacheKey('e', 'm', P));
});

test('缓存键:endpoint / model 不同则键不同', () => {
  const P = '同样的任务描述';
  assert.notEqual(buildCacheKey('e1', 'm', P), buildCacheKey('e2', 'm', P));
  assert.notEqual(buildCacheKey('e', 'm1', P), buildCacheKey('e', 'm2', P));
});

test('缓存键:长度参与哈希,不同长度即使碰撞前缀也不混', () => {
  const P = 'x'.repeat(500);
  assert.notEqual(buildCacheKey('e', 'm', P), buildCacheKey('e', 'm', P + 'y'));
});

// ── criteria 覆盖度(2026-10-05 对齐官方分类法)──────────────────────────
test('criteria:五档齐全且都非空', () => {
  for (const k of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.ok(EFFORT_CRITERIA[k]?.length > 10, `${k} 的描述缺失或过短`);
  }
});

test('criteria:low 覆盖机械性工具调用(工具/搜索/执行)，且不得包含需要判断的工作', () => {
  const low = EFFORT_CRITERIA.low;
  // 2026-10-23 改契约：旧断言要求 low 覆盖「规划」——**与 2026-10-21 三臂对照实验冲突**。
  //   实验结论（notes/three-arm-effort-2026-10-21.md）：把「执行导向的编码」算进 low 后，
  //   「找出一段代码的 bug」被判 low，而该题 low 答错、medium 答对 ⇒ 必须把
  //   **规划/缺陷定位/根因分析**从 low 里摘出去。criteria 已按此收紧，测试却没跟着改，
  //   于是长期红着（实测 102 pass / 1 fail）。
  // 现在断言真正的契约：机械性工具调用要在 low 里，需要判断的工作**不许**在 low 里。
  for (const kw of ['工具', '搜索', '执行']) {
    assert.ok(low.includes(kw), `low 描述缺「${kw}」—— 机械性工具调用会被误抬到 medium`);
  }
  // ⚠ 只看**正面描述段**（`⚠` 之后是排除说明，里面会提到「定位缺陷」这类词，
  //   整串 substring 会误判）。
  const positive = low.split('⚠')[0];
  for (const kw of ['规划', '定位', '根因']) {
    assert.ok(!positive.includes(kw), `low 的正面描述不得包含「${kw}」—— 2026-10-21 实测：缺陷定位在 low 上答错`);
  }
});

test('criteria:max 必须覆盖创造性深度工作(用户 2026-10-05 指出旧版只写资金场景)', () => {
  const max = EFFORT_CRITERIA.max;
  for (const kw of ['死锁', '爆仓', '算法重新设计', '边界']) {
    assert.ok(max.includes(kw), `max 描述缺「${kw}」`);
  }
});

test('criteria:xhigh 必须写明需要实测评估才用(官方原文门槛)', () => {
  assert.ok(EFFORT_CRITERIA.xhigh.includes('评估') || EFFORT_CRITERIA.xhigh.includes('实测'),
    '官方要求 xhigh「only use when your evals show a clear benefit」');
});

test('端到端规则决策产出合法档位', () => {
  const d = decideReasoningEffort('重构回测滑点模型', ['low', 'medium', 'high']);
  assert.ok(['low', 'medium', 'high'].includes(d.matchedEffort));
  assert.equal(typeof d.score, 'number');
});

test('取数:只认 source.kind===user,不把 AGENTS.md/技能目录当提示词', () => {
  const msgs = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真实问题' }] },
    { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '技能目录' }] },
  ];
  assert.equal(promptFromFrozenMessages({ frozenMessages: msgs }), '真实问题');
});

// ── 2026-10-30 R422：time-context 注入块不许被当成提示词 ──────────────────
// 现场（session-de40ba5f 实测）：每轮 turn 开头宿主注入一条 257~262 字符的
//   time-context 块，其 length 落在规则 6 的 `len>=120` 分支 ⇒ score=5 ⇒ 投影成 high。
//   它排在真实提示词**之后**，倒序取词时最先撞上它。
//   ⚠ 大肥鱼怀疑「它的 source 丢了、于是被 kind===undefined 放行」。实测**不是**：
//   66 条 time-context 的 source 完整存在（{"kind":"time-context","form":"snapshot",…}），
//   旧白名单本就会 continue。本组用例把这个事实钉死 —— 既防回归，也防后人按错的
//   根因去改（把判据放宽成黑名单会让一致率 19/24 跌到 12/24，见 lib/index.js 注释）。
const TIME_CONTEXT_BLOCK = 'Time sampled while preparing turn 104, step 1: 2026-10-30T05:17:22+08:00[Asia/Shanghai]\n'
  + 'Browser time zone for this request: Asia/Shanghai. Use it for all date and time interpretations.\n'
  + 'Elapsed since the preceding model-visible message: 1m 9s.';

test('R422 注入块:time-context 有完整 source.kind,不是 undefined', () => {
  // 前置事实断言：注入块带 source，所以「kind===undefined 放行」这条根因不成立。
  assert.equal(TIME_CONTEXT_BLOCK.length >= 120, true, '样本必须落在规则6的 len>=120 分支');
  const scored = scoreTaskComplexity(TIME_CONTEXT_BLOCK);
  assert.equal(scored.score, 5, 'time-context 块按规则6应得 5（⇒ 投影 high）');
  assert.equal(projectEffortOntoLadder(scored.score, ['low', 'medium', 'high']).target, 'high');
});

test('R422 取数:最后一条是 time-context 注入块时,取到的是真实用户文本', () => {
  const msgs = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
    {
      role: 'user',
      source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: TIME_CONTEXT_BLOCK }] },
      content: [{ type: 'text', text: TIME_CONTEXT_BLOCK }],
    },
  ];
  // 四条提取路径都必须跳过注入块、取到「继续」
  assert.equal(promptFromFrozenMessages({ frozenMessages: msgs }), '继续');
  assert.equal(
    promptFromInbox({ inbox: { nextTurn: msgs, nextStep: [] } }),
    '继续',
  );
  assert.equal(
    promptFromEvents({
      snapshotEvents: () => msgs.map((m) => ({ type: 'user/message', data: m })),
    }),
    '继续',
  );
});

test('R422 取数:kind 缺失(undefined)不再被放行 —— 收紧为显式 user 才收', () => {
  // 旧写法 `kind !== undefined && kind !== 'user'` 会放行无 source 的消息，
  // 于是 AGENTS.md / 技能目录这类无 source 的注入块会被当成提示词。
  const injected = [
    { role: 'user', content: [{ type: 'text', text: 'AGENTS.md 全文：禁止谄媚…' }] },
  ];
  assert.equal(promptFromFrozenMessages({ frozenMessages: injected }), '');
  assert.equal(promptFromInbox({ inbox: { nextTurn: injected, nextStep: [] } }), '');
  // 返回 '' 而不是返回注入块：'' 会让候选链继续往下走，且最终落到 no-prompt 留痕；
  // 返回注入块则是「静默用错的文本打分」—— 后者不可诊断，前者可诊断。
  assert.equal(promptFromEvents({ snapshotEvents: () => injected.map((m) => ({ type: 'user/message', data: m })) }), '');
});

test('取数:inbox 与 events 两条路都能拿到文本', () => {
  const inbox = { nextTurn: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '来自 inbox' }] }] };
  assert.equal(promptFromInbox({ inbox }), '来自 inbox');

  const session = {
    snapshotEvents: () => [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '来自 events' }] } },
    ],
  };
  assert.equal(promptFromEvents(session), '来自 events');
});

test('取数:空/脏输入不抛', () => {
  assert.equal(textOfContent(undefined), '');
  assert.equal(promptFromInbox(undefined), '');
  assert.equal(promptFromEvents(undefined), '');
  assert.equal(promptFromFrozenMessages({}), '');
});

// ── 「接管所有模型」的显式退出去向 ────────────────────────────────────────
// 静默回落是排障灾难：看到「auto 没生效」时分不清是插件没挂、模型没档、还是决策崩了。
test('退出去向是插件固有行为,三条都进决策对象(不是可选补丁)', () => {
  assert.equal(SKIP_NONE, null);
  assert.equal(SKIP_NO_LADDER, 'no-ladder');
  assert.equal(SKIP_ERROR, 'error');
  assert.equal(SKIP_NO_PROMPT, 'no-prompt');
});

test('无档位模型:决策对象带 skipped=no-ladder 且 effort 为 null', () => {
  const d = createAutoEffortDecision({
    sessionId: 's1',
    effort: null,
    skipped: SKIP_NO_LADDER,
    skippedDetail: 'adapter 未返回 reasoning.efforts',
    model: 'workbuddy2api/global:no-effort',
    ladder: [],
    via: 'sentinel',
  });
  assert.equal(d.effort, null);
  assert.equal(d.skipped, 'no-ladder');
  assert.ok(d.skippedDetail.includes('reasoning.efforts'));
});

test('成功决策默认 skipped=null;带 no-prompt 时仍出档但留痕', () => {
  const ok = createAutoEffortDecision({ sessionId: 's', effort: 'high', score: 8, model: 'm', ladder: ['high'] });
  assert.equal(ok.skipped, null);
  const degraded = createAutoEffortDecision({
    sessionId: 's',
    effort: 'low',
    score: 2,
    skipped: SKIP_NO_PROMPT,
    model: 'm',
    ladder: ['low', 'high'],
  });
  assert.equal(degraded.effort, 'low');
  assert.equal(degraded.skipped, 'no-prompt');
});

test('决策异常去向:error 带 detail,不留半成品 effort', () => {
  const d = createAutoEffortDecision({ sessionId: 's', skipped: SKIP_ERROR, skippedDetail: 'LlmError: INVALID_MODEL_REASONING', model: 'm' });
  assert.equal(d.skipped, 'error');
  assert.equal(d.effort, null);
  assert.match(d.skippedDetail, /INVALID_MODEL_REASONING/);
});

test('每条决策都带 model 与 at,便于排障对账', () => {
  const d = createAutoEffortDecision({ sessionId: 's', effort: 'medium', model: 'opencodex/x' });
  assert.equal(d.model, 'opencodex/x');
  assert.ok(Date.parse(d.at) > 0);
  assert.equal(d.depth, 0);
});

test('单档模型标记:ladder 为 1 时自动标记 singleTier=true, 多档或空阶梯为 false', () => {
  const single = createAutoEffortDecision({ sessionId: 's', effort: 'high', model: 'combo/ds-flash', ladder: ['high'] });
  assert.equal(single.singleTier, true);

  const multi = createAutoEffortDecision({ sessionId: 's', effort: 'high', model: 'm', ladder: ['low', 'high'] });
  assert.equal(multi.singleTier, false);

  const noLadder = createAutoEffortDecision({ sessionId: 's', effort: null, model: 'm', ladder: [] });
  assert.equal(noLadder.singleTier, false);
});

test('主备通道常数按单通道契约同步（2026-11-02 用户指令：去掉 opencode 只用 openrouter）', () => {
  assert.equal(FALLBACK_ENDPOINT, 'https://openrouter.ai/api/v1/systemone');
  assert.equal(FALLBACK_MODEL, 'typesafe/jev-1.14');
  // 2026-11-02 用户指令「去掉 opencode 只用 openrouter」：主通道也改指 OpenRouter
  // （依据：opencode.ai/zen/v1/systemone 实测 451 Endpoint is unavailable ⇒ 免费档下线）。
  // ⇒ 旧的 `notEqual(FALLBACK_*, DEFAULT_*)` 双通道不变量已**失效并反转**。
  // 新不变量 = 两条常量必须**同步**：任何单边改动都会红，否则会悄悄变成
  // 「主通道 OpenRouter + 备用通道别处」这种没人设计过、也没人测过的组合。
  assert.equal(FALLBACK_ENDPOINT, DEFAULT_ENDPOINT, '单通道：主备端点必须一致');
  assert.equal(FALLBACK_MODEL, DEFAULT_MODEL, '单通道：主备模型必须一致');
  // 反面守卫：不许残留已下线的 opencode zen 端点（2026-11-02 实测 451）
  assert.ok(!/opencode\.ai/.test(DEFAULT_ENDPOINT + FALLBACK_ENDPOINT),
    '不许残留 opencode zen 端点（免费档已下线）');
  assert.equal(DEFAULT_MODEL, 'typesafe/jev-1.14', '主通道模型必须随端点一起升级到 1.14');
});

test('备用密钥解析:专用变量优先于通用变量', () => {
  assert.equal(
    pickFallbackKey({ env: { JEV_FALLBACK_API_KEY: 'dedicated', OPENROUTER_API_KEY: 'generic' } }),
    'dedicated',
  );
  assert.equal(pickFallbackKey({ env: { OPENROUTER_API_KEY: 'generic' } }), 'generic');
});

test('备用密钥解析:无 env 时 Windows 走注册表, 非 Windows 直接放弃', () => {
  const reg = () =>
    '\r\nHKEY_CURRENT_USER\\Environment\r\n    OPENROUTER_API_KEY    REG_SZ    sk-or-v1-abc\r\n\r\n';
  assert.equal(pickFallbackKey({ env: {}, platform: 'win32', readRegistry: reg }), 'sk-or-v1-abc');

  // 非 Windows 没有这个机制 —— 不能假装探测到了什么
  let called = false;
  assert.equal(
    pickFallbackKey({ env: {}, platform: 'linux', readRegistry: () => { called = true; return reg(); } }),
    '',
  );
  assert.equal(called, false, '非 Windows 不该执行注册表读取');
});

test('备用密钥解析:注册表读取抛错时降级为空串,不把异常抛给调用方', () => {
  assert.equal(
    pickFallbackKey({ env: {}, platform: 'win32', readRegistry: () => { throw new Error('reg not found'); } }),
    '',
  );
});

test('reg query 输出解析:命中取值, 未命中/脏输入返回空串', () => {
  assert.equal(
    parseRegQueryValue('    OPENROUTER_API_KEY    REG_SZ    sk-or-v1-x\r\n'),
    'sk-or-v1-x',
  );
  assert.equal(parseRegQueryValue('ERROR: The system was unable to find the specified registry key'), '');
  assert.equal(parseRegQueryValue(''), '');
  assert.equal(parseRegQueryValue(null), '');
});


test("R473: source.kind===bot 派单必须能被提取，且复杂派单能打出 max", () => {
  const botMsgs = [
    { role: "user", source: { kind: "bot" }, content: [{ type: "text", text: "排查分布式并发死锁资金问题并重构交易引擎" }] },
    { role: "user", source: { kind: "skill-catalog" }, content: [{ type: "text", text: "技能目录..." }] },
  ];
  // 必须提取到 bot 派单
  const extracted = promptFromFrozenMessages({ frozenMessages: botMsgs });
  assert.equal(extracted, "排查分布式并发死锁资金问题并重构交易引擎");
  const scored = scoreTaskComplexity(extracted);
  assert.ok(scored.score >= 5, "复杂 bot 派单必须 >= 5 分");
  const projected = projectEffortOntoLadder(scored.score, ["low", "high", "max"], "max");
  assert.equal(projected.target, "max", "复杂 bot 派单必须获得 max 档位");

  // 反向断言：system 与 undefined 仍然被排除，绝不放行
  const injected = [
    { role: "user", source: { kind: "system" }, content: [{ type: "text", text: "系统注入..." }] },
    { role: "user", content: [{ type: "text", text: "无 source 的注入..." }] },
  ];
  assert.equal(promptFromFrozenMessages({ frozenMessages: injected }), "");
});

// ── 2026-12-02 性能修复:候选链必须短路求值 ───────────────────────────────
// 依据:agent/request 每个请求都跑;旧实现把 7 条候选**全部先求值**再 find,
//   其中 `derive` 会无条件调 session.deriveMessages()(物化整份会话消息),
//   而它排最后、命中率最低 ⇒ 每轮白付一次全量物化,代价随会话长度线性增长。
test('候选链:首条命中时不得调用 deriveMessages(短路求值)', async () => {
  const mod = await import('../lib/index.js');
  const handlers = new Map();
  const routes = new Map();
  const ctx = {
    on: (n, fn) => handlers.set(n, fn),
    logger: { info() {}, warn() {}, error() {} },
    llm: { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }) },
    connection: { fetch: { register: ({ path, fetch }) => routes.set(path, fetch) } },
    systemPrompt: { section: () => {} },
    effect: () => {},
    settings: { register: () => undefined },
    tools: { register: () => {} },
  };
  mod.apply(ctx, {});
  const onReq = handlers.get('agent/request');
  assert.equal(typeof onReq, 'function', 'apply() 必须挂 agent/request');

  const mk = (t) => (t === undefined ? [] : [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: t }] }]);
  const makeAgent = (spec) => {
    const agent = {
      id: 'short-circuit-1',
      options: { subagentDepth: 0 },
      inbox: { nextTurn: mk(spec.inbox), nextStep: [] },
      frozenMessages: mk(spec.frozen),
      session: {
        id: 'short-circuit-1',
        snapshotEvents: () => (spec.events === undefined ? [] : [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: spec.events }] } }]),
        deriveMessages: () => {
          agent.calls += 1;
          if (spec.deriveThrows) throw new Error('deriveMessages 不该被调用');
          return mk(spec.derive);
        },
      },
      calls: 0,
    };
    return agent;
  };
  const readStats = async (sessionId) => {
    const resp = await routes.get('/api/auto-reasoning.effort')(new Request('http://x/api/auto-reasoning.effort?sessionId=' + sessionId));
    return await resp.json();
  };

  // ① inbox 命中 ⇒ deriveMessages 一次都不许调(哪怕它会抛)
  const a1 = makeAgent({ inbox: '来自 inbox', deriveThrows: true });
  await onReq({ agent: a1 }, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'auto' }));
  const s1 = await readStats('short-circuit-1');
  assert.equal(a1.calls, 0, 'inbox 命中时仍调用了 deriveMessages = 惰性链退化成急切求值');
  assert.equal(s1.lastPromptSource, 'inbox', '命中来源必须是 inbox');

  // ② frozen 命中 ⇒ 同样为 0
  const a2 = makeAgent({ frozen: '来自 frozen', deriveThrows: true });
  await onReq({ agent: a2 }, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'auto' }));
  assert.equal(a2.calls, 0, 'frozen 命中时不得调 deriveMessages');

  // ③ 全部为空时,derive 是最后一条,必须被求值一次(不能为了省调用而漏掉兜底)
  const a3 = makeAgent({});
  await onReq({ agent: a3 }, async () => ({ provider: 'p', model: 'm', reasoningEffort: 'auto' }));
  const s3 = await readStats('short-circuit-1');
  assert.equal(a3.calls, 1, '全部为空时 derive 必须被求值一次(它是最后一条兜底)');
  assert.equal(s3.lastPromptSource, '<none>');

  // ④ 诊断字段必须仍然逐路可见:未求值的标记成 `-`,已求值的给长度
  assert.match(s3.lastCandidateLens, /^cache-obj=0 cache-id=0 cache-session=0 inbox=0 frozen=0 events=0 derive=0$/,
    '全部为空时七条路都应给长度(0), 实测: ' + s3.lastCandidateLens);
  const s2 = await readStats('short-circuit-1');
  assert.ok(typeof s2.lastCandidateLens === 'string' && s2.lastCandidateLens.includes('='), '逐路诊断字段不得被删');
});