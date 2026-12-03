`dsh-task-suite` 从 1.2.0 更新到 **1.2.2**。只改了 `plugins/dsh-task-suite.json` 的 `version` 和截图链接（截图链接改为指向 `v1.2.2` 这个固定 tag，三张图都能正常访问）。

**1.2.1**
- 新增反馈入口：README 的 Feedback 段、面板页脚链接、`dsh-task --help` 末尾的 Issues 地址，以及 `SECURITY.md`。

**1.2.2**
- 修复：需求方回复中文「通过」时，待验证任务会被打回。原因是答复判定用的正则 `\b` 只识别 ASCII 单词边界；现在三个答复入口共用同一套判定规则。
- 修复：`package.json` / `pyproject.toml` 的依赖段变化和各类 lock 文件改动，现在会被识别为高风险改动；只改 npm script 不算。
- 收紧验收规则：审查判定的 High/Critical 问题如果没修完，任务不会自动验收，也不会到期默认通过；安全类衍生任务要附上审查原文，才能优先排队。
- 新增：待验证任务按「后续使用迹象」排序，单任务时间线 `task_show timeline=true`。
- 新增 `lib/decide.js`、`lib/signals.js`、`lib/timeline.js`，都只调用本地 `git`。没有新增权限，也没有新增出站网络请求。

本地跑了 `node scripts/check.mjs`，只检查这一个条目：`passed: true`，risk `medium`（shell / network / filesystem / not-adapted，均为启发式标记），`integrity` 为 `sha512-AE3VwWjVFtDZaEXw0ylTz2YvOYP8VAg5bhzeoIw+N1P7tpBS51j2MfCtTLXy3b3k8mxXQqbGsLlm4ibVJ/AR1Q==`，与 npm 上 1.2.2 一致，advisories 为空。

npm：https://www.npmjs.com/package/dsh-task-suite/v/1.2.2
Release：https://github.com/qiqll/dsh-task-suite/releases/tag/v1.2.2

🤖 Generated with [Claude Code](https://claude.com/claude-code)
