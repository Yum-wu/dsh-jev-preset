/**
 * 自动思考程度双阶决策引擎（L1 规则 + L2 Jev SystemOne 语义 + L3 规则兜底）。
 *
 * 从 dsh-plugin-codemode/src/auto-reasoning.ts 原样迁出（TS → JS，行为零改动）。
 */

import { queryJevReasoningEffort, EFFORT_NOT_APPLICABLE, getLastFailure } from './jev-client.js';

/**
 * 模型配置里写 `reasoningEffort: auto` 时的哨兵值 —— 它**不是**合法档位
 * （合法档位只有 off/minimal/low/medium/high/xhigh/max）。
 *
 * 定义在本文件而不是 index.js：投影层 `projectEffortOntoLadder` 必须拿它收口
 * （见该函数的插值分支）。index.js 再 re-export 出去，公开 API 不变。
 */
export const AUTO_EFFORT_SENTINEL = 'auto';

/** 确定性复杂度评分（1-10）。 */
export function scoreTaskComplexity(prompt) {
  const p = String(prompt ?? '').toLowerCase();

  // 1. 最高危特征 (9-10 -> max) -> 资金安全/并发死锁/跨模块彻底重构/深度 review
  //
  // 2026-10-23 重标定（实测：真实 prompt 里 max 只占 2.6%，而用户「有很多重构和 review」，
  // 期望 >=30%）。依据是 JEV 对 max 的定义本身：「……以及跨模块算法重新设计、
  // 边界条件系统性重划这类需要跨文件推导与验证的创造性深度工作」。旧规则把
  // 「重构/refactor」放 score 7、「code review/技术债」放 score 8 —— 都比定义低一档。
  if (
    /(分布式死锁|死锁|爆仓|清算|资金安全|风控|底层状态机|状态机卡死|逆向合约|杠杆|重新设计整个|覆盖所有越权)/i.test(p) ||
    (/(重新设计|重构|算法).*(状态机|并发边界|鉴权|认证)/i.test(p)) ||
    /(重构|refactor|重新设计|架构级|迁移方案|技术债|跨模块|边界条件系统性|code review|深度审查|全面审查|逐个.*审查|审查.*(代码|模块|架构|整个|全部|所有))/.test(p)
  ) {
    return { score: 9, reason: 'concurrency_or_risk_critical' };
  }

  // 2. 深度审查、系统性调研、安全漏洞、性能剖析 (9 -> max)
  //    2026-10-23：8 -> 9。这批 prompt 长度中位 **11406 字符**，正是 max 定义覆盖的工作。
  if (
    /(安全审查|安全审计|越权|注入|系统性调研|选型建议|性能剖析|内存持续增长)/i.test(p)
  ) {
    return { score: 9, reason: 'deep_research_or_audit' };
  }

  // 3. 算法、数学推导、深层性能 (9 -> max)
  //    2026-10-23：7 -> 9（长度中位 3361 字符）；`重构|refactor` 已上移到第 1 条。
  if (
    /(算法|algorithm|优化.*(算法|边界|插件)|推导|证明|数学|formula|memory leak|内存泄漏|core dump|崩溃|crash|perf|性能调优|回测|backtest|vwap|almgren|滑点|slippage|波动率|volatility|方差|covariance|竞态|时序|异步.*顺序)/i.test(p)
  ) {
    return { score: 9, reason: 'algorithmic_or_deep_refactor' };
  }

  // 4. 先行低危工具执行过滤：跑命令、看一眼、查签名、grep、列出文件 (2 -> low)
  // 避免 "跑一下 npm test" / "看函数签名" 因包含 "test" / "函数" 被误抬到 medium
  //
  // ⚠ 这里只收「**读取已有内容**」的意图，不收「产出新东西」的意图 ——
  //   `输出` / `显示` / `打印` 这类词单独出现时两种意图都可能（「打印日志到文件」是开发任务），
  //   所以只收带补语的形态（`打印出来`），避免把 dev 任务误判成 low。
  if (
    /(跑一下|npm test|git status|grep|搜索.*清单|列出|看一眼|看一下|签名|哪一行|第几行|多少行|打印出来|打印出|讲了什么|说了什么|写了什么|是什么意思|什么意思|错别字|问内容|只是问|只回数字)/i.test(p)
  ) {
    return { score: 2, reason: 'tool_execution_or_quick_lookup' };
  }

  // 5. 常规开发特征：**按长度分三档**（2026-10-23）
  //    这批长度中位 628 字符 —— 600 多字的开发指令通常含多个子目标与验收条件，
  //    一律给 medium(5) 是降档；短的一句「加个校验」仍留在 medium。
  if (
    /(测试|test|编写|实现|implement|bug|修复|fix|审查|review|函数|function|脚本|script|组件|component|配置|config|校验|schema|csv|导出|分页|接口|开发|添加)/i.test(p)
  ) {
    const devLen = String(prompt ?? '').length;
    if (devLen >= 800) return { score: 9, reason: 'standard_dev_long_instruction' };
    if (devLen >= 300) return { score: 7, reason: 'standard_dev_multi_step' };
    return { score: 5, reason: 'standard_development_task' };
  }

  // 6. 兜底：**按长度分档**（2026-10-23 重标定，推翻 2026-10-06 的「一律 low」）
  //
  // 旧定案依据：120 条真实 prompt 里未命中批**长度中位 17 字符**，几乎全是短追问
  // —— 那时「不知道」≈「短追问」。
  //
  // 本机 21 天实测（2067 条真实 prompt，tools/effort-distribution.mjs）：
  //   未命中批 **779 条、长度中位 257 字符**（不是 17）。⇒ 旧前提已不成立：
  //   继续一律 low 等于把「长指令」当「短追问」，系统性压掉需要深推理的多目标请求。
  //
  // 现口径（长度本身是最强信号，旧定案自己也是这么说的，只是当时量到的是短样本）：
  //   >=260 字：多子目标 + 约束 + 验收条件 ⇒ max (score 9)
  //   >=120 字：实质任务但没命中任何词汇 ⇒ medium (score 5)
  //   其余   ：短追问 ⇒ low (score 2)
  const len = String(prompt ?? '').length;
  if (len >= 260) return { score: 9, reason: 'unmatched_long_instruction' };
  if (len >= 120) return { score: 5, reason: 'unmatched_medium_length' };
  return { score: 2, reason: 'unmatched_default_low' };
}

const TIER_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * 按模型实际支持的阶梯投影出合法档位。
 * 阶梯顺序由调用方从 `llm.resolveModelInfo()` 取，不假设固定排列。
 */
export function projectEffortOntoLadder(score, availableEfforts = ['low', 'medium', 'high'], ceiling = 'max') {
  // ⚠ 哨兵 'auto' 永远不是可投影的档位。
  //
  // 输入来自 adapter 的 `reasoning.efforts`，正常配置里不含哨兵（给模型配
  // `auto: auto` 会让整条 llm 配置不激活），但下面的**插值分支**会把阶梯里
  // 任意一个元素原样吐出 —— 包括哨兵。一旦吐出去并被 index.js 写回宿主，
  // dsh-llm 的档位枚举会抛 UNSUPPORTED_REASONING_EFFORT。
  // 在入口统一收口，比在三个出口各拦一次可靠。
  const ladder = Array.isArray(availableEfforts)
    ? availableEfforts.filter((effort) => effort !== AUTO_EFFORT_SENTINEL)
    : availableEfforts;

  if (!Array.isArray(ladder) || ladder.length === 0) {
    return { target: 'medium', tier: 'medium' };
  }
  if (ladder.length === 1) {
    return { target: ladder[0], tier: ladder[0] };
  }

  // 2026-10-23 Round 252：目标档只取 **low / high / max**。
  //   官方口径：DeepSeek 的 `medium`/`xhigh` 会被映射成 `high`（见 jev-client 的 EFFORT_CRITERIA 注释），
  //   所以「想要 medium」等于「想要 high」，把它当独立目标档只会让 UI 显示一个假的档位名。
  //   若模型阶梯里没有 high（如只有 low/medium/xhigh 的 Qwen），下面的回退循环会挑 medium —— 行为不变。
  // 2026-10-31 R471b：max 门槛从 score>=7 下调到 score>=5。
  //   实测依据（945 条真人 prompt，source.kind==='user'）：打分只落在 {2,5,7,9}，
  //   2 分占 83.7% / 5 分 10.9% / 7 分 1.3% / 9 分 4.1% ⇒ 阈值 7 时 max 只有 5.4%，
  //   用户要的「30% 以上用 max」永远达不到。阈值 5 让 5 分（standard_development_task）也算 max。
  let desiredTier = 'high';
  if (score <= 1) desiredTier = 'minimal';
  else if (score <= 3) desiredTier = 'low';
  else if (score <= 4) desiredTier = 'high';
  else desiredTier = 'max';

  // 2026-10-31 用户明确要求「自动思考插件的不用 max」：加封顶 ceiling（默认 'max'）
  if (ceiling && TIER_ORDER.includes(ceiling)) {
    if (TIER_ORDER.indexOf(desiredTier) > TIER_ORDER.indexOf(ceiling)) {
      desiredTier = ceiling;
    }
  }

  // 从高到低找第一个可用的近似档，保证「想要 high 就绝不给 medium」。
  const wantIndex = TIER_ORDER.indexOf(desiredTier);
  for (let i = wantIndex; i >= 0; i--) {
    if (ladder.includes(TIER_ORDER[i])) {
      return { target: TIER_ORDER[i], tier: TIER_ORDER[i] };
    }
  }
  // 阶梯里没有一条标准档（模型自造档位名）→ 按位置插值。
  const ratio = Math.max(0, Math.min(1, (score - 1) / 9));
  const index = Math.min(ladder.length - 1, Math.max(0, Math.floor(ratio * ladder.length)));
  const matched = ladder[index];
  return { target: matched, tier: matched };
}

/**
 * SystemOne 返回的 tier → 复杂度分值。
 *
 * **认不出的档位返回 `null`，不再静默按 medium(5) 处理。** 原实现走 `default: 5`，
 * 把「模型答了个我们不认识的档位」伪装成「中等难度」—— 违反本插件 AGENTS.md
 * 红线 5「退出去向必须显式」。`null` 由调用方交回规则引擎并留痕。
 */
function tierToScore(tier) {
  switch (tier) {
    case 'max':
      return 10;
    case 'xhigh':
      return 9;
    case 'high':
      return 8;
    case 'medium':
      return 5;
    case 'low':
      return 2;
    case 'minimal':
      return 1;
    default:
      return null;
  }
}

/** 同步决策链路（纯规则，供单测与网络禁用时使用）。 */
export function decideReasoningEffort(prompt, availableEfforts = ['low', 'medium', 'high'], ceiling = 'max') {
  const { score, reason } = scoreTaskComplexity(prompt);
  const { target, tier } = projectEffortOntoLadder(score, availableEfforts, ceiling);
  return { score, tier, reason, matchedEffort: target, source: 'rule' };
}

/** 异步决策链路：优先 SystemOne 语义，超时/异常无缝回落规则引擎。 */
export async function decideReasoningEffortAsync(prompt, availableEfforts = ['low', 'medium', 'high'], jevOptions = {}) {
  const ceiling = typeof jevOptions === 'object' && jevOptions !== null && jevOptions.effortCeiling
    ? jevOptions.effortCeiling
    : 'max';
  const trimmed = String(prompt ?? '').trim();
  if (!trimmed || trimmed.length < 4) {
    return decideReasoningEffort(prompt, availableEfforts, ceiling);
  }
  if (process.env.NODE_ENV === 'test' || process.env.DISABLE_JEV_REMOTE === '1') {
    return decideReasoningEffort(prompt, availableEfforts, ceiling);
  }

  try {
    const jevRes = await queryJevReasoningEffort(trimmed, jevOptions);
    if (jevRes && jevRes.tier) {
      const score = tierToScore(jevRes.tier);
      if (score === null) {
        // 模型答了我们认不出的档位 —— 含开了 `declineOption` 时的 EFFORT_NOT_APPLICABLE。
        // 交回规则引擎，并把「模型拒答/答了怪东西」显式写进 source，别静默吞掉。
        const fallback = decideReasoningEffort(prompt, availableEfforts, ceiling);
        return {
          ...fallback,
          reason: `${fallback.reason}+jev_${jevRes.tier}`,
          source:
            jevRes.tier === EFFORT_NOT_APPLICABLE ? 'jev-declined-rule' : 'jev-unknown-tier-rule',
          confidence: jevRes.confidence,
        };
      }
      // 2026-11-02 用户选定方案①「让 jev 的 tier 直通阶梯」。
      // 病根：jev 答 high → tierToScore('high')=8 → projectEffortOntoLadder 把 score>4
      // 一律投影成 max ⇒ high 这一档永远到不了，语义模型的判断被抹平成二值（low/max）。
      // 改法：jev 给的 tier 若在**本模型阶梯**里就直接用它（再按 ceiling 收口），
      // 只有 tier 不在阶梯时才回退到原来的 score 投影。
      const projected = projectEffortOntoLadder(score, availableEfforts, ceiling);
      const jevTier = String(jevRes.tier);
      const ladderNow = Array.isArray(availableEfforts) ? availableEfforts : [];
      let target = ladderNow.includes(jevTier) ? jevTier : projected.target;
      if (ceiling && TIER_ORDER.includes(ceiling) && TIER_ORDER.indexOf(target) > TIER_ORDER.indexOf(ceiling)) {
        target = ceiling;
      }
      const tier = target;
      return {
        score,
        tier,
        reason: jevRes.reason,
        matchedEffort: target,
        source: 'jev-model',
        // 后端身份单独留一列,不去改 source 字符串 —— source 是既有公开契约,
        // 而「走了主通道还是付费备用通道」在排障时必须看得见。
        backend: jevRes.source ?? null,
        // Round 257：冷却是否让这次决策跳过了主通道（jev-client 的 result 字段）
        primarySkipped: jevRes.primarySkipped === true,
        primaryCooldownMs: Number(jevRes.primaryCooldownMs ?? 0) || 0,
        confidence: jevRes.confidence,
      };
    }
  } catch (error) {
    // 降级必须留痕。原先这里是空 catch ⇒「后端抛异常」「后端返回 null」
    // 「DISABLE_JEV_REMOTE 本来就没开远程」三者在决策对象上逐字相同（都落成
    // source:'rule'），排障时根本分不清是没开还是挂了。
    const fallback = decideReasoningEffort(prompt, availableEfforts, ceiling);
    return {
      ...fallback,
      reason: `${fallback.reason}+jev_error`,
      source: 'jev-error-rule',
      error: String(error?.message ?? error).slice(0, 200),
    };
  }

  // jevRes 为 null = 全通道失败但**没抛异常**（429 / 4xx / 5xx / 网络错都在 client
  // 侧吞成 null）。必须留痕：否则「本来就没开远程」与「远程挂了」在决策对象上
  // 逐字相同（都落成 source:'rule'），排障时根本分不清。
  // 2026-10-16 实测 Zen 免费档常年 429（FreeUsageLimitError），这条路的命中率不低。
  const fallback = decideReasoningEffort(prompt, availableEfforts, ceiling);
  const failure = getLastFailure();
  if (failure) {
    return {
      ...fallback,
      reason: `${fallback.reason}+jev_${failure.kind}`,
      source: 'jev-unavailable-rule',
      backend: `${failure.kind}:${failure.status}@${failure.model}`,
      // Round 257：若是「因 429 冷却而根本没打主通道」，failure 上带着这两个字段。
      primarySkipped: failure.cooldownSkipped === true,
      primaryCooldownMs: Number(failure.primaryCooldownMs ?? 0) || 0,
      error: failure.message,
    };
  }
  return fallback;
}
