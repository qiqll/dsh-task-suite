# 中文长文（掘金 / 知乎 / 博客园 / SegmentFault / dev.to 通用）

> 用途：技术社区的**文章**位，不是短帖。长度 1000–1300 汉字，平台通用。
> 事实口径见 [README.md](README.md)；短帖版见 [zh-v2ex-jike.md](zh-v2ex-jike.md)。
> 发布方式：用户自己的账号手动发布，不代发、不 @ 人。

---

## 标题（三选一）

1. `用 Agent 写代码，真正难的是「敢不敢放手」`
2. `我给 DeepSeek Harness 写了个任务流水线：主 Agent 只派活，验收交给机器`
3. `让 Agent 自己跑一晚：一个 Markdown 任务池 + 四道机器验收`

> 掘金偏 1 或 2；知乎偏 1（问题式）；博客园偏 2（说明式）。

---

## 正文（直接复制）

用 Agent 写代码，累的往往不是写，是「陪」。

它做一件，我等一件；想到新需求，得等它忙完才能说；上下文一长，它开始忘事；最难受的是，它说「做完了」，我还得从头看一遍 diff，因为我不知道它有没有偷偷把失败的测试改掉。

所以我写了个 DeepSeek Harness 插件，叫 `dsh-task-suite`。它做的事很简单：把需求变成仓库里的 Markdown 任务，主 Agent 只负责派活和验收，真正写代码的是后台 subagent，每次都在全新上下文里开工。

### 一、先把「任务」变成文件

任务池就在项目目录里：

```text
.dsh/tasks/backlog.md       待办
.dsh/tasks/dev-progress.md  已归档
.dsh/tasks/auto/run.log     运行流水
```

一条任务包含：ID、标题、模块、优先级、依赖、验收标准。没有数据库，没有后台服务，git 里能 review，出问题能直接手改。

实际长这样：

```text
### T-021 给面板加导出按钮
- 模块：dashboard
- 优先级：P2
- 依赖：T-014
- 验收：npm run test:dashboard 通过；按钮在窄屏不换行；截图更新到 docs/screenshots/
```

验收标准写得越具体，机器越好判，人也越省心。

主会话不再写代码。它的循环是：挑一条任务 → 打包成一段 briefing → 派给后台 subagent → 等它交报告 → 交给机器验收 → 过了才进「待验证」。

### 二、四道关，换一个「完成」

这是整个插件唯一重要的部分。

**1. 一次性 nonce。** 派活时生成，写进 briefing；worker 的报告必须带同一个 nonce。伪造的、从上一轮复制的，直接丢。

**2. 提交归属。** git 任务里，commit message 必须包含任务 ID；非 git 目录则比对开工快照和现在的差异。没有归属的改动不算交付。

**3. 基线重跑。** worker 说「这 2 个测试本来就挂」，不算数。验收时回到开工那次的 commit（START_SHA）单独跑一遍：只有基线也失败的用例才算「既有失败」，新出现的失败一律打回。

**4. 改弱审计。** 删断言、加 skip、把 `expect` 改宽、偷偷只跑单个文件——这些都会被比对出来，不会因为「测试绿了」就放行。

四道全过，任务才进「待验证」。注意是「待验证」，不是「已完成」：最后一步永远是人点确认。

### 三、跑起来是什么样

下班前我往池子里丢三条任务，然后关掉窗口。

接下来的几个小时里，主 Agent 一条一条派：挑任务、发 nonce、等报告、跑验收。worker 卡住超过阈值，watchdog 会把它标成停滞并写进流水；一条任务结束，会有一条通知告诉我它是「待验证」还是「打回」。

第二天早上我只看两个列表：**待验证**（机器认为可以了，等我点确认）和**待决策**（它自己判断不了，需要我拍板）。其余都不看。

这就是「敢不敢放手」的具体含义：不是相信模型，而是相信那四道关能拦住它。

### 四、一个被拦下来的真实例子

给只读面板补截图那次，worker 干得很快，报告也漂亮。但验收直接失败：它动了我开工前就没提交的脏文件。

这不是「代码写错了」，而是越过了边界——开工时就存在的脏文件属于基线的噪音，谁动的都必须显式说明。机器不关心报告写得多诚恳，只比对开工快照和现在的工作区。

这类事人眼很难发现，机器一秒就发现。

### 五、它不解决什么

- **不支持并行。** 同一时刻只跑一个 worker，串行。并行听起来很美，但验收成本会指数上升，我宁可选慢。
- **面板是只读的。** 要改任务，改 Markdown，或者让主 Agent 改。
- **装完要完整重启一次 DSH。** 面板依赖 `dsh-better-sidebar`，客户端插件在进程启动时组合，刷新页面不生效。
- **git 不是必需。** 没有仓库时用文件快照，能力比 git 模式弱。

### 六、现在的状态

- 版本 `1.2.1`，MIT
- 这个插件自己的开发也走这套流程：19 个任务归档，打回 0 次
- 刚发布，**1 个 star**，冷启动阶段，没有任何用户量可以吹
- 已收录进 DSH Go 市场和 awesome-dsh-plugin

安装：

```sh
dsh plugin --profile desktop add dsh-task-suite
# Web 版用 --profile web
```

仓库：https://github.com/qiqll/dsh-task-suite

介绍页：https://qiqll.github.io/dsh-task-suite/

### 七、想问你一个问题

如果你的 Agent 从明天开始，只把结果放进「待验证」列表等你，你会先让它干什么？补测试、写文档，还是改一个你一直不想碰的旧模块？

评论区聊聊。用出问题直接开 issue，模板会问 DSH 版本和插件版本，一般这就够复现了。

---

## 平台适配

| 平台 | 语言 | 注意 | UTM |
|---|---|---|---|
| 掘金 | 中文 | 标题用 1 或 2；首图放 `dashboard-running.png`；正文代码块直接粘 | `?utm_source=juejin&utm_medium=article` |
| 知乎 | 中文 | 标题用 1；知乎对「引流」敏感，**结尾别加二维码/群**，只留仓库链接 | `?utm_source=zhihu&utm_medium=article` |
| 博客园 | 中文 | 标题用 2；可加「分类：AI / 效率工具」；支持 Markdown 源码模式 | `?utm_source=cnblogs&utm_medium=article` |
| SegmentFault | 中文 | 需选标签 `ai`、`开源`；文末可挂 GitHub 链接 | `?utm_source=segmentfault&utm_medium=article` |
| dev.to | 英文 | 需另写英文版（见下）；`#ai #opensource #productivity` | `?utm_source=devto&utm_medium=article` |

**配图顺序**（3 张，全部来自 `docs/screenshots/`）：

1. `dashboard-overview.png` —— 面板总览
2. `dashboard-running.png` —— 运行中的任务与 worker
3. `pipeline-overview.png` —— 主 Agent → worker → 验收

图片先传到平台自带图床（掘金/知乎/博客园都支持直接上传）；**不要贴本地路径**，也不要出现 `/Users/...` 或密钥。

## 发前核对（逐条打勾）

- [ ] 版本写 `1.2.1`
- [ ] star 写 1，没有编造用户量、下载量、运行数字
- [ ] 四道关顺序：nonce → 提交归属 → 基线比对 → 改弱审计
- [ ] 完成态写「待验证」，不是「已完成 / 自动上线」
- [ ] 安装命令写全 `--profile desktop`
- [ ] 面板依赖 `dsh-better-sidebar`、需完整重启
- [ ] 写了「不支持并行」「面板只读」这两个限制
- [ ] 没有「最强 / 第一 / 唯一 / 彻底解决」这类词
- [ ] 链接带对应平台的 `utm_source`

## 英文版（dev.to 用，另写）

dev.to 不必直译，改成 700 词左右、以「四道关」为骨架的英文短文即可；素材可复用 [en-discord-discussions.md](en-discord-discussions.md) 的两段，加长第三节的验收例子。需要时再单独产出。
