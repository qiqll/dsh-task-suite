# 面板截图规范

目标是让读者在 README 第一屏看到“真实面板”，而不是示意图。

## 必需文件

| 文件 | 状态 | 内容 |
|---|---|---|
| `dashboard-overview.png` | 已有 | 真实面板：任务池、Agent、指标、事件流；1130×1505，已裁掉工作区路径 |
| `dashboard-running.png` | 已有 | 真实 T-009 运行中：当前任务、worker、指标、事件流；1128×1536，无本地路径 |
| `pipeline-overview.png` | 已有 | 流程示意：主 Agent 调度 → 后台 worker → 机器验收；2560×1120 |
| `dashboard-verify.png` | 已有 | 真实「待验证」态：T-018 展开显示验收标准、怎么验与默认通过日；1126×1662，无本地路径 |
| `dashboard.gif` | 已有 | 60 秒演示：真实截图 + 运镜 + 字幕，800×450 / 13 fps / 7.6 MB；由 `scripts/dashboard_gif.py` 生成 |

**当前状态（2026-12-08）**：4 张 PNG 已全部就位，`dashboard-verify.png` 是 T-018 处于「待验证」时从真实面板截的（验收标准 + 怎么验 + 默认通过日同屏）。

`dashboard.gif` 已补：**它是「真实截图 + 运镜 + 字幕」的合成动画，不是屏幕录制**——每一帧里的面板内容都取自上面那 4 张真实 PNG，没有重绘、没有假数据；但滚动和字幕是脚本加的。重新生成：

```bash
python3 scripts/dashboard_gif.py              # 60 秒完整版（约 10 秒渲染）
python3 scripts/dashboard_gif.py --seconds 8  # 短预览，调分镜时用
```

分镜对应 `docs/demo.md` 的六段：标题 → 面板总览 → 运行中 → 待验证 → 流程示意 → 安装 + 仓库地址。要换成新截图，直接替换本目录同名 PNG 后重跑脚本即可。

仓库根目录的 [`screenshots.json`](../../screenshots.json) 是 dsh-market 详情页截图的唯一来源：路径相对该文件、指向本目录已有 PNG，1–8 张，首项即市场卡片的动图/首图。市场展示顺序即数组顺序（当前为 `dashboard.gif` → `dashboard-overview` → `dashboard-running` → `dashboard-verify` → `pipeline-overview`）；增删截图时同步更新该文件。

## 录制要求

1. 使用独立演示工作区，不要用真实客户项目。
2. 任务标题用虚构示例，例如：
   - `给 /health 增加超时检查`
   - `补一个失败用例并修复`
   - `更新健康检查文档`
3. 面板中不要出现：
   - API Key、npm token、GitHub token
   - 真实公司名、客户名、内部域名
   - 个人绝对路径（如 `/Users/<name>/...`）
4. 浏览器窗口宽度至少 1280；推荐 1440。
5. 截图为 PNG，保留 Retina 2x；不要加厚重滤镜。
6. GIF 控制在 8 MB 内，帧率 12–15 fps，时长 45–60 秒。

## macOS 截图

```text
Cmd + Shift + 4 → 框选面板区域
```

或只截窗口：

```text
Cmd + Shift + 4 → 空格 → 点击 DSH 窗口
```

保存后移动到：

```text
docs/screenshots/dashboard-overview.png
```

## 演示状态怎么造

参考 [`docs/demo.md`](../demo.md) 的「三个必录状态」：

1. **空池**：只有任务池，没有进行中任务
2. **执行中**：`auto/current.json` 指向一个 running 任务，Agent 行有 worker
3. **待验证**：任务从「进行中」进入「待验证」，验收门禁显示通过

不要为了截图伪造“已完成”状态；面板只读，状态应由真实任务流产生。

## 检查

- [ ] 图片路径在 README 中可渲染
- [ ] GitHub 与 npm 页面都能显示
- [ ] 截图中没有敏感信息
- [ ] 图片小于 5 MB（GIF 小于 8 MB）
