# -*- coding: utf-8 -*-
r"""★★★ Round 82:**预注册常量搬出被测主体**(红队 R80 §⑯ / R81 P2-R81-B)。

## 为什么必须分文件
R80 我把 `EXPECT_TESTS` 放在 `tools/mutation_harness.py` 里,与它守的逻辑**同文件**;
R81 又把 `PRE_REGISTERED` 放在 `tests/test_mutation_harness.py` 里,与它守的棘轮**同文件**。
红队两轮各打穿一次:
* R80 P2-R80-3:三处**自洽下调**(删用例 + 改 `EXPECTED_TESTS` + 改 `EXPECT_TESTS`)⇒ 五个守卫全绿。
* R81 C2:再**把 `PRE_REGISTERED` 一起调低** ⇒ `rc=0 Ran 7 tests OK`,套件已静默少 2 个用例。

**根因是同一个**:判据的**期望值**与被判据的**对象**住在同一个可写文件里 ——
**同源共变异**直接骗过。这与 C23 的 F-4(生产与 helper 规则同源)是**同一族**,
只是上移了一层:**棘轮与它守的常量同源**。

## 本文件是「不同主体」
它**不含任何被测逻辑**,只放**只增不减**的数。修改它会被:
1. `tests/test_mutation_harness.py::test_H5` 的棘轮读。
⚠ **R82 这里曾声称还有第二个守卫 `tests/test_pre_registered_is_append_only.py`(「只增」判据)。红队 R82 P2-R82-D【中】实测该文件不存在**(`Test-Path` False;全仓 grep 只命中本 docstring 与 `test_mutation_harness.py` 的一处注释)—— **文档 ≠ 实现**,假声称已删。
⚠ 故本文件**只有 `test_H5` 一条棘轮**;**`test_H6` 也消费 `PR.HARNESS_TESTS`(作下界,L152)** —— 下调它同样削弱 H6(红队 R82 P3-R82-C 指出,本行已改口)。而 H5 本身可被**掏空**(红队 R82 M8:体首插 `return` + 保留 skip 通道 ⇒ 七条棘轮静默失效而两套件全绿)或被**跨 3 文件共变异**(M5)。**登记 R83 补真守卫。**
⚠ 这**不是**外部锚 —— 它仍在同一个仓、同一个作者手里。
   真正的「外部锚」需要仓外存证(CI / 第三方签名),**登记未修**。
   但把期望值从**被测文件**里搬出来,至少让「**顺手改一处**」不再同时改到判据和常量。
"""

#: 被测套件 `tests/test_evasion_audit.py` 的用例数下界
SUITE_TESTS = 25
#: 框架测试 `tests/test_mutation_harness.py` 的用例数下界
#: 参与自守链的**具名文件清单**。
#:
#: ★★★ Round 87 第 2 轮(红队 P8-R87-A/B【高】):
#: 第 1 轮我在 `tools/mutation_harness.py` 里加 `repo_digest_files()` 作为「单一来源」,
#: 但它的实现就是 `return PARTICIPATING_FILES` —— H9 的 ① 比较它与 `PARTICIPATING_FILES`,
#: **是同义反复,鉴别力为 0**(红队 C3:`repo_digest` 改回硬编码 8 项字面量 ⇒ H9 `rc=0`)。
#: 而 ① 里的 `len(...) >= 8` 是**数量判据不是身份判据** —— 红队 C4b:
#: 去掉 `tools/g_check.py` 换入 `package.json`(**仍 8 项**)⇒ H9 `rc=0`,
#: 随后**污染 `tools/g_check.py` 零告警** —— **R82 修 R81③ 的那个洞被一条编辑重新打开**。
#: ⇒ 清单搬到**另一个文件**(预注册),按**名字**逐项对拍。本仓 C16/C17 的正解:
#: **覆盖不能靠数字余量,只能靠身份。**
PARTICIPATING_FILES = (
    "tools/evasion_audit.py",
    "tests/test_evasion_audit.py",
    "docs/evasion-ledger.md",
    "tools/mutation_harness.py",
    "tests/test_mutation_harness.py",
    "tests/test_no_silent_skips.py",
    "tools/g_check.py",
    "tests/pre_registered.py",
)

HARNESS_TESTS = 10
#: `package.json` 的 `scripts.test` 里声明的 python 套件数下界
#: ⚠ 2026-10-06 35 → 36:此前 `tests/test_boundary_check.py` **存在于 tests/ 但从未挂进 `npm test`**
#:   (commit 1274cda 加入后一直没接线),导致 `g_check._expected_suites()`(36)与
#:   `_declared_suites()`(35)不等 → `g1()` 形状判据恒红 → `tests/test_no_silent_skips.py` 双红。
#:   接线后 scripts.test 的真实计数从 35 变 36,本下界随之同步上调。
#:   ⚠ 这**不是** R95 P16-R95-A 那次「把常量对齐到错口径的算法」—— 那次算法扫了整份
#:   `package.json`(多算了 `scripts["test:mutation"]`),是算法错;本次算法口径未动
#:   (仍只扫 `scripts.test`),变的是**被计数的对象**。
#: ⚠ 2026-10-07 36 → 35:退役 `tests/test_no_phantom_controls.py` —— 其前提
#:   「承载自守链的 5 个文件未被 git 跟踪 ⇒ `git diff` 无输出」经实测为**假**:
#:   5/5 均自 `1274cda` 起被跟踪,改一个字节 `git diff --stat` 即报 `1 file changed`。
#:   该判据反过来**强制**仓内 6 个文件维持一句假声明 ⇒ 整条退役。
#: ⚠ 2026-10-09 35 → 36:新增 `tests/test_failure_bundle.py`(failure bundle 机制,
#:   规范见 `docs/failure-bundle-spec.md`),并已挂进 `scripts.test`。
#:   口径**未动**(仍只扫 `scripts.test` 里的 python 套件),变的是被计数的对象 ——
#:   与 2026-10-06 那次 35 → 36 同型;与 R95 P16-R95-A 那次「把常量对齐到错口径的
#:   算法」**不同型**(那次是算法扫了整份 package.json,多算了 `scripts["test:mutation"]`)。
#: ⚠ 2026-10-13 36 → 37:新增 `tests/test_coarse_route.py`(⑤ 粗档分层:派生粗档表
#:   与 `_SINGLE_PATH_PREFIXES` **两套独立表对拍**),已挂进 `scripts.test`。
#:   口径**未动**(仍只扫 `scripts.test` 里的 python 套件),变的是被计数的对象 ——
#:   与 2026-10-06 / 2026-10-09 两次 35 → 36 同型。
#:   ⚠ 2026-10-12 37 → 38:修复 `tests/test_inverse_liq_formula.py`(逆合约强平价补 `side`
#:   分支,原先登记为「有意红」)。摘掉登记后它必须挂进 `scripts.test`,计数随之 37 → 38。
#:   口径**未动**(仍只扫 `scripts.test` 里的 python 套件),与前面几次同型。
SUITE_FILES = 38
#: 被测套件断言总数下界。⚠ **这个「总数」本身不可复算、且单位失真**(红队 R82 P2-R82-F):
#:   R81 记 **406**、R82 用文件自带的 `_COUNTER` 连跑两次逐用例计数 **IDENTICAL** 得 **407** ——
#:   两数对不上;更要紧的是**单位**:1 条 `assertEqual('abc','abc')` 被记 **4** 次
#:   (`assertEqual`→`assertMultiLineEqual`→2×`assertIsInstance` 全被打桩)
#:   ⇒ `MIN_TOTAL_ASSERTIONS` 守的是**被调度放大的调用数**,不是断言条数。**登记 R83。**
TOTAL_ASSERTIONS_FLOOR = 400
#: `_selftest()` 必须真跑到的判据条数(红队 R81 P2-R81-A:删掉 5 条无人看见)
SELFTEST_CHECKS = 14
