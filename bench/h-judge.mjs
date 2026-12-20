#!/usr/bin/env node
/**
 * 工程对比评测：用隐藏测试数交付里的真实 bug，不看交付自己的测试。
 * 用法：node bench/h-judge.mjs <交付目录> [...]
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const run = promisify(execFile)
const HIDDEN = '/tmp/h-golden/hidden.test.js'

for (const dir of process.argv.slice(2)) {
  // 把隐藏测试拷进交付目录跑，跑完删掉，不留痕迹
  const target = join(dir, '__hidden__.test.js')
  await copyFile(HIDDEN, target)
  let out = ''
  try {
    const r = await run('node', ['--test', '__hidden__.test.js'], { cwd: dir, maxBuffer: 10 * 1024 * 1024 })
    out = r.stdout
  } catch (e) {
    out = e.stdout || ''
  }
  await rm(target, { force: true })

  const pass = Number((/^ℹ pass (\d+)$/m.exec(out) || [])[1] || 0)
  const fail = Number((/^ℹ fail (\d+)$/m.exec(out) || [])[1] || 0)
  const failed = [...out.matchAll(/^✖ (.+?) \(/gm)].map(m => m[1])

  console.log(`\n=== ${dir} ===`)
  console.log(`隐藏测试：${pass} pass / ${fail} fail  →  bug 数 = ${fail}`)
  if (failed.length) for (const f of failed) console.log(`  ✖ ${f}`)
}
