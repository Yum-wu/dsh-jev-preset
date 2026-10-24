# -*- coding: utf-8 -*-
"""
JEV 量化断言库 - 阶梯维持保证金与强平穿仓推导
"""
from decimal import Decimal

def assert_tiered_mm(notional, tiers, expected_mm, expected_deduction):
    """
    断言多档阶梯维持保证金(MM)与速算扣除数(Quick Deduction)
    tiers: [{'tier': 1, 'max_notional': 50000, 'mmr': 0.005}, ...]
    """
    tot = Decimal(str(notional))
    mm_acc = Decimal('0')
    last_max = Decimal('0')
    curr_mmr = Decimal('0')

    for t in tiers:
        t_max = Decimal(str(t['max_notional']))
        t_mmr = Decimal(str(t['mmr']))
        if tot > last_max:
            tier_chunk = min(tot, t_max) - last_max
            mm_acc += tier_chunk * t_mmr
            curr_mmr = t_mmr
        last_max = t_max

    # 速算扣除数 = 总名义价值 * 当前档位最高MMR - 真实阶梯累进MM
    deduction = tot * curr_mmr - mm_acc
    
    exp_mm = Decimal(str(expected_mm))
    exp_ded = Decimal(str(expected_deduction))

    assert abs(mm_acc - exp_mm) < Decimal('0.0001'), f"[阶梯MM错误] 期望={exp_mm}, 实际={mm_acc}"
    assert abs(deduction - exp_ded) < Decimal('0.0001'), f"[速算扣除数错误] 期望={exp_ded}, 实际={deduction}"
    return True

def assert_linear_liq_price(balance, size, entry_price, mmr, fee_rate, expected_liq):
    """
    断言正向(USDT本位)合约全仓多头强平价格
    P_liq = (entry * size - balance) / (size * (1 - mmr - fee))
    """
    b = Decimal(str(balance))
    s = Decimal(str(size))
    e = Decimal(str(entry_price))
    m = Decimal(str(mmr))
    f = Decimal(str(fee_rate))

    p_liq = (e * s - b) / (s * (Decimal('1') - m - f))
    exp_p = Decimal(str(expected_liq))
    assert abs(p_liq - exp_p) < Decimal('0.02'), f"[正向强平价失败] 期望={exp_p}, 实际={p_liq:.4f}"
    return True

def inverse_liq_price(balance_coin, contracts, face_val, entry_price, mmr,
                      side="long", fee_rate=0.0005):
    r"""反向(币本位)合约**逐仓**强平价格,返回 Decimal。

    口径与 OKX / Binance 官方文档一致(出处 URL 见 tests/test_inverse_liq_formula.py):
      OKX  : long  P = FV*|n|*(MMR+fee+1) / (margin balance + FV*|n|/EP)
             short P = FV*|n|*(MMR+fee-1) / (margin balance - FV*|n|/EP)
      Binance(COIN-M,逐仓) LP = [B*MMR + side*B] / [WB/CM + side*B/EP]
             两边同乘 CM 后与上式同形(MMR 的符号由 side 决定)

    记 N = contracts*face_val(名义价值,USD)、b = balance_coin(逐仓保证金,币本位)、
    e = entry_price、m = mmr、f = fee_rate:

      long : P_liq = N*(1 + m + f) / (b + N/e)   —— 强平价**低于**入场价
      short: P_liq = N*(1 - m - f) / (N/e - b)   —— 强平价**高于**入场价

    ⚠ 空头在 N/e <= b(保证金已覆盖全部名义价值)时**数学上永不强平**,抛 ValueError。
    """
    if side not in ("long", "short"):
        raise ValueError(f"side 只能是 'long' 或 'short',收到 {side!r}")
    b = Decimal(str(balance_coin))
    c = Decimal(str(contracts))
    fv = Decimal(str(face_val))
    e = Decimal(str(entry_price))
    m = Decimal(str(mmr))
    f = Decimal(str(fee_rate))
    n = c * fv

    if side == "long":
        return n * (Decimal('1') + m + f) / (b + n / e)

    denom = n / e - b
    if denom <= 0:
        raise ValueError(
            f"[反向强平价无解] 币本位空头:名义价值/入场价 = {n / e} <= 保证金 {b} —— "
            f"该仓位数学上永不强平(保证金已覆盖全部名义价值)")
    return n * (Decimal('1') - m - f) / denom


def assert_inverse_liq_price(balance_coin, contracts, face_val, entry_price, mmr,
                            expected_liq, side="long", fee_rate=0.0):
    """⚠ 本包装器的 `fee_rate` 默认 **0.0**，与 `inverse_liq_price` 的 0.0005 **故意不同**。

    理由：3 处历史 fixture（`tests/test_assertions.py:66`、`test_assertions_reverse.py:110`、
    `test_cli_reachability.py:58`）的期望强平价是按**无费**口径钉死的；把默认改成 0.0005
    会让它们的期望值整体漂移 0.05%，超过 `0.02` 的容差 —— 那不是修 bug，是偷偷改判据。
    要按 OKX 口径断言，请显式传 `fee_rate=0.0005`（或你账户的实际 taker 费率）。
    """
    r"""断言反向(币本位)合约逐仓强平价格(算式见 inverse_liq_price 的 docstring)。

    ⚠ **方向必须显式考虑**:同一组参数下 long / short 是两条不同算式。
      `side` 默认取 "long" 只为不改变历史调用点的数值 —— 2026-10-01 那一版把
      long 的算式标成了「空头」,才被记成「公式已证伪」。新代码请显式传 side。
    """
    p_liq = inverse_liq_price(balance_coin, contracts, face_val, entry_price, mmr,
                              side=side, fee_rate=fee_rate)
    exp_p = Decimal(str(expected_liq))
    assert abs(p_liq - exp_p) < Decimal('0.02'), (
        f"[反向强平价失败] side={side} 期望={exp_p}, 实际={p_liq:.4f}")
    return True

def assert_collateral_haircut(assets, expected_nominal, expected_adjusted):
    """
    断言多资产抵押品折扣率(Haircut)后的有效美金净值
    assets: [{'amount': 10000, 'price': 1.0, 'haircut': 1.0}, ...]
    """
    nom = sum(Decimal(str(a['amount'])) * Decimal(str(a['price'])) for a in assets)
    adj = sum(Decimal(str(a['amount'])) * Decimal(str(a['price'])) * Decimal(str(a['haircut'])) for a in assets)

    assert abs(nom - Decimal(str(expected_nominal))) < Decimal('0.01'), f"[名义价值不匹配] 期望={expected_nominal}, 实际={nom}"
    assert abs(adj - Decimal(str(expected_adjusted))) < Decimal('0.01'), f"[折算权益不匹配] 期望={expected_adjusted}, 实际={adj}"
    return True
