# 1.2.2 — 对齐 claude-task 0.3.13 后续修复

发布日期：2026-12-03

## 这版解决什么

逐项对照 claude-task（Claude Code 版）后发现：0.3.13 之后的 review 修复没跟上，后续迹象排序与单任务时间线缺失，另有几处答复与验收的实际 bug——最严重的是中文「通过」因 `\b` 不匹配而把待验证任务打回。完整清单见 `CHANGELOG.md` 的 1.2.2 条目。

## 改动概要

| 类别 | 内容 |
|---|---|
| Fixed | 中文「通过」被打回；`dsh-task -d` 对待验证 / 已归档任务无效；「⚠ 测试有改动」误伤只新增用例的任务；依赖改动不算高风险 |
| Changed | 三个答复入口共用 `lib/decide.js`；安全例外须附审查原文；遗留 High/Critical 不默认通过；基线修复复用 ID；循环在跑时 CLI 改投 inbox；批量 `--pass` 跳过需亲自看的任务 |
| Added | 后续迹象排序（`lib/signals.js`）与到期预告通知；`task_show timeline=true` 单任务时间线 |

## 验证

```text
node selftest.mjs               24/24 PASS
node test-dashboard.mjs         11/11 PASS
node bin/dsh-task --selftest    11/11 PASS
node scripts/check-version.mjs  1.2.2 一致
```

## 发布

```sh
./scripts/release.sh   # push main → npm publish → tag v1.2.2 → GitHub Release
```
