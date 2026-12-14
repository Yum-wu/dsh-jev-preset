# dsh-yum-preset 工作区规则

> 通用规则在 `~/.dsh/AGENTS.md`；本仓独立于父仓 `.gitignore`。设计细节见 `docs/architecture.md`，结构边界见 `docs/structural-boundaries.md`。

## 硬规则
1. **persona 正典在 `cordis.patch.yml` 的 `prefix` 块**：改 persona 须同步 `README.md` 与 `README_EN.md`（`tests/test_ps_python_parity.py`）；效果数字须带基线、样本量与仓内出处（`tests/test_no_unsupported_claims.py`）。
2. **套件棘轮**：新增 `.py` 测试须同步更新 `tests/pre_registered.py`（`SUITE_FILES`/`SUITE_TESTS`）；`npm test` 遇错即停，改动多处须逐套跑。
3. **文档机械扫描**：表格列数一致、正文 `|` 写 `&#124;`、无 U+FFFD、`k/n` Wilson 区间准确（`tools/_wilson_doc_scan.py`）、新增 `.md` 用 UTF-8 LF 无 BOM；禁抄会腐烂的行号/计数（B7）。
4. **插件装载红线**：`plugin-yum-runtime` 同 id 不得重复插入（bundle 后者覆盖）；宿主 `name` 与 `client.js` `id` 必等于包名 `"dsh-yum-preset"`；`lib/` 为唯一活代码（禁改已冻结的 `dsh-auto-reasoning`）。

## 命令
```powershell
npm test
npm run audit:evasion:nocommit
npm run validate
```
- 关键目录：`cordis.patch.yml` / `lib/`（运行半区）/ `test/`（JS单测）/ `tests/`（元判据）/ `packages/assertions/` / `tools/{g_check,mutation_harness,boundary_check}.py`。
