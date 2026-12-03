### Update: `1.2.2` is published. The 1.2.0 submission is still valid.

`dsh-task-suite@1.2.2` is on npm (`latest`). Tag `v1.2.2` → `9346dbe6add88addb2563586b81b9eb25240c386`. Release: https://github.com/qiqll/dsh-task-suite/releases/tag/v1.2.2

**What changes for this submission**

- `packageManifest` / `dshWorkshop` is **byte-identical** to 1.2.0: same permissions, install mode and lifecycle.
- No new permissions and no outbound network. The new modules (`lib/decide.js`, `lib/signals.js`, `lib/timeline.js`) only call local `git`.
- 1.2.2 contents: a fix for answer routing (a Chinese “通过” reply was treated as a rejection), dependency-section/lock-file changes are now flagged as high-risk, unfixed High/Critical review findings block auto-acceptance, plus a look-first ordering and a per-task timeline.

**Status of this Issue**

The preflight failure analysed above has not changed. It is the new-project `untested` count gate, and #185 still fixes it. Nothing on our side needs to change for that.

I am **not** editing the Issue body or opening a new one, to avoid duplicate intake records. If you'd rather admit `1.2.2` directly, only the `release` block and `management.instructions` differ. Both are below. With them swapped in, the full manifest passes `node scripts/intake.mjs validate` on current `main` (`submission accepted for pending review; no repository code was executed`).

```json
"release": {
  "version": "1.2.2",
  "ref": "9346dbe6add88addb2563586b81b9eb25240c386",
  "updatedAt": "2026-12-03",
  "channel": "stable",
  "compatibility": "DeepSeek Harness 0.2.1-rc.5（作者本机验证，Node.js >= 20）；未在 Workshop 当前基线 @deepseek-ai/dsh@0.1.0-rc.6 上验证。",
  "changelog": "https://github.com/qiqll/dsh-task-suite/releases/tag/v1.2.2",
  "capabilities": {
    "requiresFabric": false,
    "deepHook": false,
    "restartRequired": true
  },
  "profileBundle": {
    "packageName": "dsh-task-suite",
    "spec": "1.2.2"
  },
  "updateFrom": null
}
```

`management.instructions`: `dsh plugin --profile desktop add dsh-task-suite@1.2.2（Web profile 改为 --profile web；首次安装后需完整重启 DSH）`

Happy to update the Issue body instead if that's your preferred flow.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
