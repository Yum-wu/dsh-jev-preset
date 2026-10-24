# -*- coding: utf-8 -*-
r"""`assert_inverse_liq_price` 的**方向语义**缺陷 —— 本文件把它钉成可回归的事实。

## 结论(先读这段)

2026-10-01 Round 27 记的是「公式已实测证伪」;本轮查官方文档后**定案为**:

`margin.py` 那段算式 **不是错的,它是 long(多头)分支** —— 只是 docstring 把它
标成了「空头」,且**没有 short 分支**。所以 Round 27 的两条判据各自对了一半:

| Round 27 的说法 | 本轮实测/查证 | 判定 |
|---|---|---|
| 入场价放大 20 倍结果不变 | 在 long 分支下**确实不变**,但那是**物理正确**的:`b >> N/e` 时 `P_liq -> N*(1+MMR)/b`,与入场价无关 | 原 L1 的 fixture 退化,**前提不成立** |
| 与币本位做空的物理推导矛盾、方向反了 | 矛盾成立,根因是**方向标错**(算式是 long,却按 short 去对拍) | 成立,已修 |
| `P = e + b*e^2/(c*fv)` 是「正确公式」 | **不成立**:该式用了线性近似 `n*(P-e)/e`,而币本位真实盈亏是 `N*(1/e - 1/P)` | 推导错误,不采纳 |

原 L1 的 fixture 是 `b=10000 coin / N=c*fv=5 USD` —— 入场 50000 时保证金折合
`10000*50000 = 5e8` USD,名义只有 5 USD ⇒ **过度抵押约 1e8 倍**(量级 10^7~10^8)。这种仓位在**任何**正确公式下都只在价格趋近 0 时才可能强平,
入场价当然不影响结果。**拿它当反例,判据本身是坏的。**

## 权威出处(2026 年抓取,原文摘录)

1. OKX《Calculation of contracts' profit and loss》,「3. The isolated mode of
   Single/Multi-currency margin」表内 `liquidation price` 一行:
   https://www.okx.com/help/calculation-of-contracts-profit-and-loss-eea

   ```
   (1) Coin-margined X-Perps swap
       Long  positions: Est. liquidation price =
           face value * |number of contracts| * (maintenance margin ratio + fee rate + 1)
         / (margin balance + face value * |number of contracts| / avg. open price)
       Short positions: Est. liquidation price =
           face value * |number of contracts| * (maintenance margin ratio + fee rate - 1)
         / (margin balance - face value * |number of contracts| / avg. open price)
   ```

2. Binance《How to Calculate Liquidation Price of Coin-M Futures Contracts》
   (Published 2021-02-05,Updated 2026-01-02;公式为图片,已 OCR 核对):
   https://www.binance.com/en/support/faq/detail/ceccfcfb4e3a45e3b48b0b1bb1a8ae46

   ```
   LP = [B*MMR_B + L*MMR_L + S*MMR_S + side_BOTH*B + L - S]
      / [ (WB - TMM1 + UPNL1 + cum_B + cum_L + cum_S)/CM
          + side_BOTH*B/EP_B + L/EP_L - S/EP_S ]
   side_BOTH = 1 (long) / -1 (short)   ;逐仓时 TMM=0, UPNL=0
   ```

   逐仓、单向、单仓 (`L=S=0`, `cum=0`) 且两边同乘 `CM` 后:
   `LP = N*(MMR + side) / (WB + side*N/EP)`,即
   long `N*(1+MMR)/(WB + N/EP)`、short `N*(MMR-1)/(WB - N/EP)`
   —— **与 OKX 同式**(Binance 不单列 fee,OKX 在分子里含 fee)。

   同一页的算例被下面 `test_L2` 当 fixture 用:100 张 BTCUSD 合约(合约面值 100 USD)、
   标记价格 25000 ⇒ 名义价值 `100*100/25000 = 0.4 BTC`,档位 1 MMR = 0.4%、
   速算扣除数 0 ⇒ **维持保证金 = 0.4*0.4% - 0 = 0.0016 BTC**。

3. OKX 中文页(P&L / 维持保证金口径,用于本文件的独立复算式):
   https://www.okx.com/zh-hans/help/futures-pnl-calculation-rules
   `币本位多仓收益 = 面值*|张数|*合约乘数*(1/开仓均价 - 1/标记价格)`,
   `空仓收益 = 面值*|张数|*合约乘数*(1/标记价格 - 1/开仓均价)`,
   `维持保证金 = 面值*|张数|*合约乘数*维持保证金率/标记价格`。

## 推导(本文件用来做「独立复算」的那条,不复用闭式解)

多仓:`b + N*(1/e - 1/P) = MMR*N/P` ⇒ `P = N*(1+MMR)/(b + N/e)`
空仓:`b + N*(1/P - 1/e) = MMR*N/P` ⇒ `P = N*(1-MMR)/(N/e - b)`

⇒ 空头在 `N/e <= b` 时**分母非正、永不强平**(数学事实,不是实现选择)。

## 业务约定(显式化,原实现只隐含了一半)

| 约定 | 取值 | 依据 |
|---|---|---|
| 方向 | `side="long"` / `"short"`,**必填**(默认 long 仅为兼容历史调用点) | OKX/Binance 都给两条式子 |
| `mmr` 位置 | long 在分子 `(1+MMR)`,short 在分子 `(1-MMR)` | 两源一致 |
| `balance_coin` | **币本位(持仓币种)逐仓保证金**,不是 USDT | 两源都写 margin balance/WB 为币 |
| 逐仓/全仓 | 本函数只覆盖**逐仓单仓**(全仓需再加其它仓位 TMM/UPNL) | Binance 公式里 `TMM1/UPNL1` 项在逐仓时为 0 |
| `fee_rate` | 可选,默认 0(OKX 分子含 fee,Binance 不含) | OKX 公式 |
| 阶梯速算扣除数 `cum` | **未覆盖**(默认档 1,`cum=0`) | Binance `cum` 项 |
"""

import os
import sys
import unittest
from decimal import Decimal as D

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(PLUGIN_ROOT, "packages", "assertions", "python"))

from jev_assertions.margin import assert_inverse_liq_price, inverse_liq_price  # noqa: E402


def equity_long(b, n, e, p):
    """币本位多仓权益(coin):保证金 + N*(1/e - 1/p)。"""
    return b + n * (D(1) / e - D(1) / p)


def equity_short(b, n, e, p):
    """币本位空仓权益(coin):保证金 + N*(1/p - 1/e)。"""
    return b + n * (D(1) / p - D(1) / e)


def mm(p, n, m):
    """维持保证金(coin)= 名义价值(coin) * MMR(OKX 口径)。"""
    return n * m / p


class TestInverseLiqFormula(unittest.TestCase):
    r"""方向语义 + 与官方文档算例对拍。"""

    #: 币本位合约面值 100 USD(Binance BTCUSD / OKX BTCUSD 合约乘数均为 100 USD)
    FV = 100

    # ------------------------------------------------------------------ L1
    def test_L1_liq_price_must_respond_to_entry_price(self):
        """入场价放大 20 倍,空头强平价必须显著变化。

        fixture 换掉了 Round 27 的退化参数(`b=10000` / `N=5` ⇒ 过度抵押约 1e8 倍),
        改为可被强平的空头:币本位 100 张 × 面值 100 USD = 名义 10000 USD,
        保证金 0.01 coin,入场 20000 时名义价值 0.5 coin ⇒ 50× 杠杆,
        MMR 取 Binance BTCUSD 档位 1 的 0.4%。
        """
        b, c, fv, m = D("0.01"), D(100), D(self.FV), D("0.004")
        low = inverse_liq_price(b, c, fv, D(20000), m, side="short", fee_rate=0.0)
        high = inverse_liq_price(b, c, fv, D(400000), m, side="short", fee_rate=0.0)
        rel = abs(float(high / low) - 1.0)
        # 手算:e=20000 -> 10000*0.996/(0.5-0.01) = 20326.5306...
        #      e=400000 -> 10000*0.996/(0.025-0.01) = 664000
        self.assertAlmostEqual(float(low), 20326.5306, places=3)
        self.assertAlmostEqual(float(high), 664000.0, places=3)
        self.assertGreater(
            rel, 0.10,
            f"入场价从 20000 放大到 400000(20 倍),空头强平价相对变化仅 {rel*100:.3f}% —— "
            f"low={low} high={high}。入场价是强平价最重要的参数。")
        # 方向:空头强平价必须**高于**入场价(做空亏损要价格上涨才触发)
        self.assertGreater(low, D(20000))
        self.assertGreater(high, D(400000))

    def test_L1b_degenerate_fixture_is_the_long_branch_not_a_short(self):
        """Round 27 那组参数(`b=10000` / `N=5`)是**有效多头**,却是无效空头。

        同一组输入:
          * `side="long"` -> 0.000505(多头要跌到 5e-4 才强平 —— 与 1e8 倍
            过度抵押一致,这是**正确答案**,不是 bug);
          * `side="short"` -> `N/e=0.0001 << b=10000`,保证金覆盖全部名义价值 ⇒
            数学上永不强平 ⇒ ValueError。
        """
        self.assertTrue(assert_inverse_liq_price(10000, 5, 1, 50000, 0.01, 0.000505,
                                                 side="long"),
                        "该组参数下 long 分支应当接受 0.000505 —— 它是过抵押多头的真解")
        with self.assertRaises(ValueError) as ctx:
            inverse_liq_price(10000, 5, 1, 50000, 0.01, side="short", fee_rate=0.0)
        self.assertIn("永不强平", str(ctx.exception))

    def test_L1c_sanity_check_the_harness_is_not_broken(self):
        """防「测试自己坏了」:断言对**明显错误**的强平价必须拒绝。"""
        with self.assertRaises(AssertionError):
            assert_inverse_liq_price(10000, 5, 1, 50000, 0.01, 1.0e9, side="long")

    def test_L1d_side_is_not_optional_in_spirit(self):
        """默认 side="long" 仅为兼容历史调用点 —— 这里把「默认值是 long」钉住,

        防止有人把默认值悄悄改成 short(那会让 3 个历史调用点静默变义)。
        """
        self.assertEqual(inverse_liq_price(10, 10000, 10, 3000, 0.02, fee_rate=0.0),
                         inverse_liq_price(10, 10000, 10, 3000, 0.02, side="long", fee_rate=0.0))
        with self.assertRaises(ValueError):
            inverse_liq_price(10, 10000, 10, 3000, 0.02, side="净多", fee_rate=0.0)

    # ------------------------------------------------------------------ L2
    def test_L2_binance_faq_maintenance_margin_fixture(self):
        """官方算例(Binance):100 张 BTCUSD @ 25000 -> 维持保证金 0.0016 BTC。

        出处:https://www.binance.com/en/support/faq/detail/ceccfcfb4e3a45e3b48b0b1bb1a8ae46
        「Maintenance Margin = Position Notional * MMR - Maintenance Amount」,
        算例:100*100/25000 = 0.4 BTC 名义,MMR 0.4%,MA 0 ⇒ **0.0016 BTC**。

        构造:令多头在 P=25000 处正好强平,则保证金
        `b = N(1+MMR)/P - N/e`。取 e=30000 ⇒ b = 10040/25000 - 10000/30000。
        自洽性要求:`equity(25000) == mm(25000) == 0.0016`(官方那个数)。
        """
        b, c, n, m = D(10040) / D(25000) - D(10000) / D(30000), D(100), D(10000), D("0.004")
        p = inverse_liq_price(b, c, D(self.FV), D(30000), m, side="long", fee_rate=0.0)
        print(f"\n[Binance 算例] b={b} N={n} e=30000 MMR=0.004 -> P_liq={p}")
        self.assertAlmostEqual(float(p), 25000.0, places=6)
        self.assertAlmostEqual(float(equity_long(b, n, D(30000), p)), 0.0016, places=9)
        self.assertAlmostEqual(float(mm(p, n, m)), 0.0016, places=9)
        self.assertTrue(assert_inverse_liq_price(b, c, D(self.FV), 30000, "0.004", 25000,
                                                 side="long"))

    def test_L3_okx_short_formula_fixture(self):
        """官方公式(OKX)逐项代入的算例:空头强平价 20729.1667。

        出处:https://www.okx.com/help/calculation-of-contracts-profit-and-loss-eea
        Short: `FV*|n|*(MMR+fee-1) / (MB - FV*|n|/EP)`
        输入:N=10000、MMR=0.005(OKX BTCUSD 档位 1)、fee=0、MB=0.02、EP=20000
        ⇒ 10000*(0.005-1)/(0.02-0.5) = -9950/-0.48 = 20729.1666...
        """
        p = inverse_liq_price(D("0.02"), D(100), D(self.FV), D(20000), D("0.005"),
                              side="short", fee_rate=0.0)
        print(f"\n[OKX 公式] MB=0.02 N=10000 EP=20000 MMR=0.005 -> P_liq={p:.6f}")
        okx_closed_form = (D(10000) * (D("0.005") - D(1))
                           / (D("0.02") - D(10000) / D(20000)))
        self.assertAlmostEqual(float(p), float(okx_closed_form), places=9)
        self.assertAlmostEqual(float(p), 20729.1666667, places=6)
        # 独立复算:该价处 权益 == 维持保证金
        self.assertAlmostEqual(
            float(equity_short(D("0.02"), D(10000), D(20000), p)),
            float(mm(p, D(10000), D("0.005"))), places=9)

    # ------------------------------------------------------------------ L4
    def test_L4_directions_sit_on_opposite_sides_of_entry(self):
        """同一组参数:多头强平价 < 入场价 < 空头强平价。

        Round 27 的旧实现只有一条式子,这个不对称性根本表达不出来。
        """
        args = (D("0.01"), D(100), D(self.FV), D(20000), D("0.005"))
        long_p = inverse_liq_price(*args, side="long", fee_rate=0.0)
        short_p = inverse_liq_price(*args, side="short", fee_rate=0.0)
        print(f"\n[方向不对称] long={long_p:.4f} entry=20000 short={short_p:.4f}")
        self.assertLess(long_p, D(20000))
        self.assertGreater(short_p, D(20000))
        self.assertGreater(short_p - long_p, D(200))   # 两侧间距 ≥ 入场价 1%

    def test_L5_fee_rate_enters_the_numerator(self):
        """OKX 公式里 fee 与 MMR 同处分子 —— 费率让两侧都**更早**强平。

        long 分子 +fee ⇒ P_liq 更高(离入场价更近);short 分子 -fee ⇒ P_liq 更低。"""
        base = (D("0.01"), D(100), D(self.FV), D(20000), D("0.004"))
        long_nofee = inverse_liq_price(*base, side="long", fee_rate=0.0)
        long_fee = inverse_liq_price(*base, side="long", fee_rate="0.0005")
        print(f"\n[费率] long fee=0 -> {long_nofee:.4f} | fee=0.0005 -> {long_fee:.4f}")
        self.assertAlmostEqual(float(long_fee), 10045 / 0.51, places=6)
        self.assertGreater(long_fee, long_nofee)   # 手续费抬高多头强平价 = 更早强平

        s = (D("0.01"), D(100), D(self.FV), D(20000), D("0.005"))
        self.assertAlmostEqual(
            float(inverse_liq_price(*s, side="short", fee_rate="0.0005")),
            10000 * (1 - 0.005 - 0.0005) / 0.49, places=6)

    # ------------------------------------------------------------------ L6
    def test_L6_short_with_collateral_above_notional_cannot_be_liquidated(self):
        """空头保证金 >= 名义价值(coin)时,N/e-b <= 0 ⇒ 无解,必须显式报错。"""
        with self.assertRaises(ValueError):
            inverse_liq_price(D("0.6"), D(100), D(self.FV), D(20000), D("0.005"),
                              side="short", fee_rate=0.0)
        # 多头不会出现这种情况:分母 b + N/e 恒正
        self.assertGreater(
            inverse_liq_price(D("0.6"), D(100), D(self.FV), D(20000), D("0.005"),
                              side="long", fee_rate=0.0), D(0))

    # ------------------------------------------------------------------ L7
    def test_L7_independent_bisection_matches_closed_form(self):
        """独立复算:不对公式做代数变形,直接用「权益 == 维持保证金」二分求根。

        这条与 L2/L3 走的是**不同代码路径**(定义式 vs 闭式解),
        闭式解若代数出错、而行数对不上,这里会红。
        """
        cases = [
            ("long", D("0.01"), D(100), D(self.FV), D(20000), D("0.005")),
            ("short", D("0.02"), D(100), D(self.FV), D(20000), D("0.005")),
            ("short", D("0.01"), D(100), D(self.FV), D(20000), D("0.004")),
            ("long", D("0.5"), D(10), D(self.FV), D(50000), D("0.01")),
        ]
        for side, b, c, fv, e, m in cases:
            n = c * fv
            closed = inverse_liq_price(b, c, fv, e, m, side=side, fee_rate=0.0)
            eq = equity_long if side == "long" else equity_short
            # 二分:多头在 (0, e) 内、空头在 (e, 10e) 内
            lo, hi = (D(1), e) if side == "long" else (e, e * 10)
            f = lambda p: eq(b, n, e, p) - mm(p, n, m)   # noqa: E731
            # 端点符号必须相反,否则用例本身不成立
            flo, fhi = float(f(lo)), float(f(hi))
            self.assertLess(flo * fhi, 0,
                            f"[{side}] 二分区间端点同号,用例不成立:b={b}")
            for _ in range(200):
                mid = (lo + hi) / 2
                fmid = float(f(mid))
                # f 的单调方向随 side 变(long 递增 / short 递减)——
                # 按端点符号定方向,不硬编码
                if (fmid < 0) == (flo < 0):
                    lo = mid
                else:
                    hi = mid
            root = (lo + hi) / 2
            print(f"\n[二分复算] side={side} b={b} e={e} m={m} "
                  f"闭式={closed:.6f} 求根={root:.6f} 差={abs(closed-root):.2e}")
            self.assertAlmostEqual(float(closed), float(root), places=6)


if __name__ == "__main__":
    unittest.main(verbosity=2)

# ── 默认费率口径(2026-10-19 用户拍板:默认跟 OKX)──────────────────────────
# 依据:用户自己的 okx 仓 `nautilus-okx/results/.../run_manifest.json` 里
#       cost_1x 用 `fee_rate: 0.0005`、cost_2x 用 0.001(压力档),即常规用户 taker 0.0005。
OKX_TAKER_FEE = D("0.0005")


def test_L8_default_fee_rate_is_okx_taker():
    """纯函数默认费率必须等于 OKX 常规用户 taker 0.0005,而不是 0。"""
    from jev_assertions.margin import inverse_liq_price

    nofee = inverse_liq_price(10, 10000, 10, 3000, 0.02, fee_rate=D("0"))
    default = inverse_liq_price(10, 10000, 10, 3000, 0.02)
    explicit = inverse_liq_price(10, 10000, 10, 3000, 0.02, fee_rate=OKX_TAKER_FEE)
    assert default == explicit, "默认费率与 OKX taker 0.0005 不一致"
    assert default != nofee, "默认费率退化成 0 了"
