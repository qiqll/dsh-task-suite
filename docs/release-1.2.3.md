# 1.2.3 — 回应读者反馈

发布日期：2026-12-04

## 这版解决什么

dev.to 文章下的讨论指出了三个真缺口：验收标准写在任务文件里，worker 可以在派发后把它改窄；有些改动的证据在本仓库之外（线上服务、另一个仓库），四道关证明不了；卡住的 worker 会吃掉夜间预算。完整清单见 `CHANGELOG.md` 的 1.2.3 条目。

## 改动概要

| 类别 | 内容 |
|---|---|
| Added | 任务定义冻结（标题 / 优先级 / 验收标准 / 免验标记 / 外部验证，进程内存 + current.json 双存）；外部验证 `externalCheck`；`taskStaleMinutes` 与 `watchdogAutoStopMin` |
| Fixed | 指纹 v1 兼容；⚠ 标记去重；看门狗卡住时长不因回到 OK 清零；`机器验收：` 改名与验收标准统一读取；表格反斜杠翻倍 |

## 验证

```text
node selftest.mjs               30/30 PASS
node test-dashboard.mjs         11/11 PASS
node bin/dsh-task --selftest    12/12 PASS
node scripts/check-version.mjs  1.2.3 一致
```

## 发布

```sh
./scripts/release.sh   # push main → npm publish → tag v1.2.3 → GitHub Release
```
