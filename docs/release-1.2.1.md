# 1.2.1 — 反馈入口

发布日期：2026-11-30（待发布）

## 这版解决什么

1.2.0 之后有人在用，但**没有任何显式反馈入口**：README 里没有 Feedback 段，面板页脚没有链接，`dsh-task --help` 也没提 Issues。用户装完发现不对，大概率直接卸载，而不是去 npm 页点 Repository。

1.2.1 把「怎么反馈」铺到用户真正会经过的地方。

## 改动

| 位置 | 改动 |
|---|---|
| `README.md` / `README.zh-CN.md` | 安装段之后新增 `## Feedback` / `## 反馈`：Issues（bug / 功能）、Discussions、私密安全报告 |
| `client.js` | 仪表盘页脚新增「反馈 / Report an issue」，新开标签页 |
| `bin/dsh-task` | `-h` 末尾补 Issues 与安全报告地址 |
| `SECURITY.md` | 新增：支持版本、私密报告、范围内/外（门禁绕过、路径逃逸、跨工作区泄漏） |
| `CHANGELOG.md` | 1.2.1 条目 |

## 验证

```text
node selftest.mjs               18/18 PASS
node test-dashboard.mjs         11/11 PASS
node bin/dsh-task --selftest     8/8  PASS
node scripts/check-version.mjs  1.2.1 一致
```

## 发布

```sh
cd /Users/yjqi/Documents/mywork/project/ai_lib/dsh-task-suite
npm publish --otp=<6 位>
git tag v1.2.1 && git push origin v1.2.1
gh release create v1.2.1 --title 1.2.1 --notes-file <(sed -n '/^## 1.2.1/,/^## /p' CHANGELOG.md)
```

## 发布前手动做的一件事

开启 GitHub Discussions（设置里点一下）：

https://github.com/qiqll/dsh-task-suite/settings → **Features** → 勾选 **Discussions**

否则 README 与 issue 模板里的 Discussions 链接会是 404。
