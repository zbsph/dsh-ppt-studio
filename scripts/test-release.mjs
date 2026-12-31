#!/usr/bin/env node
/**
 * 发版档（`npm run test:release`）——**发版与批次边界**跑这一档。
 *
 * 与 `npm test` 的区别：`npm test` 是"核心门禁全量"（CI 与本地都跑）；本档在它之上再加
 * e2e / 隔离矩阵 / 原生图表自证 / 损失审计自证 / 安装路径自证。
 *
 * **并行/串行**：Office COM 相关任务（core 的 smoke 真渲染 / e2e 的真渲染 / 原生图表自证）必须串行；
 * 隔离矩阵等可并行。
 *
 * **pass / skip / fail 语义（2026-12-31 修）**：
 *   · 每个任务有 must（缺省 true）。必需任务失败或出现 SKIP 标记 ⇒ 整体 FAIL。
 *   · 可选任务（must:false，本档仅原生图表自证——是否依赖 Office/LibreOffice）默认也严格；
 *     仅显式 `--allow-skip`（本地/非严格）时才允许可选任务用 SKIP 降级，并单独计入 SKIP 而不是 PASS。
 *   · `--strict`：忽略 --allow-skip，全部任务按必需处理（发布/发版用）。
 *   · `--skip-core`：不跑 core（npm test），供 CI 在独立 job 已跑 npm test 后只跑其余发布项。
 *   · `--only=<子串,...>`：只跑名字匹配的任务。
 *
 * 每条子进程输出写 `<tmp>/dsh-test-release/<name>.log`，失败时打印日志末尾。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { root } from './test-map.mjs'

const args = process.argv.slice(2)
const ALLOW_SKIP = args.includes('--allow-skip') && !args.includes('--strict')
const SKIP_CORE = args.includes('--skip-core')
const only = (args.find((a) => a.startsWith('--only=')) ?? '').slice(7)

const logDir = join(tmpdir(), 'dsh-test-release')
mkdirSync(logDir, { recursive: true })

// serial: true ⇒ Office COM / 可写仓库的互斥任务；其余并行
// must: false 仅用于"可能因缺 Office/LibreOffice 而整项 SKIP"的可选任务；其余全部必需。
const TASKS = [
  { name: 'core（build+LF+smoke 全量+预设门禁+审计+包/供应链/工作流守卫）', cmd: 'npm test', serial: true, must: true },
  { name: 'e2e（1.0 端到端）', cmd: 'node scripts/e2e-1.0.mjs', serial: true, must: true },
  { name: '隔离矩阵（真宿主作用域）', cmd: 'node scripts/verify-preset-scope.mjs --strict', must: true },
  { name: '原生图表自证（COM+反读+负对照）', cmd: 'node scripts/verify-native-charts.mjs', serial: true, must: false, allowSkipEnv: true },
  { name: '导入保真回归（issue #2）', cmd: 'node scripts/verify-import-fidelity.mjs', must: true },
  { name: '门禁语义回归', cmd: 'node scripts/verify-gates.mjs', must: true },
  { name: 'parity 回归', cmd: 'node scripts/verify-parity.mjs', must: true },
  { name: '安全/健壮性回归', cmd: 'node scripts/verify-security.mjs', must: true },
  { name: '静默数据/校验缺口回归', cmd: 'node scripts/verify-silent-data.mjs', must: true },
  { name: '损失审计自证', cmd: 'node scripts/verify-loss-audit.mjs', must: true },
  { name: '安装路径自证（bundle/预设声明）', cmd: 'node scripts/verify-bundle-install.mjs', must: true },
  { name: '手册事实审计', cmd: 'node scripts/audit-manual-facts.mjs', must: true },
]

let picked = only ? TASKS.filter((t) => only.split(',').some((o) => t.name.includes(o))) : TASKS
if (SKIP_CORE) picked = picked.filter((t) => t.cmd !== 'npm test')
const skipMarker = /(?:⏭\s*SKIP|^SKIP\s{2,})/m

function launch(t) {
  return new Promise((resolve) => {
    const logPath = join(logDir, `${t.name.replace(/[^\w\u4e00-\u9fa5]+/g, '_')}.log`)
    const env = { ...process.env }
    // 仅在显式 --allow-skip 时为可选任务开启脚本级降级；否则一律严格。
    if (ALLOW_SKIP && t.must === false && t.allowSkipEnv) env.PPT_STUDIO_ALLOW_SKIP_OFFICE = '1'
    const p = spawn(t.cmd, { shell: true, cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    const onData = (d) => { buf += d.toString() }
    p.stdout.on('data', onData)
    p.stderr.on('data', onData)
    p.on('close', (code) => {
      writeFileSync(logPath, `$ ${t.cmd}\n${buf}`, 'utf8')
      const exit = code ?? 1
      const skipped = skipMarker.test(buf)
      let status
      if (exit === 0) status = skipped ? 'skip' : 'pass'
      else if (exit === 2 && t.must === false) status = 'skip'
      else status = 'fail'
      // 必需任务出现 SKIP 标记（即使 exit 0）也按失败处理："必需跳过=红"
      if (status === 'skip' && t.must !== false) status = 'fail'
      const note = status === 'fail' && t.must !== false && skipped && exit === 0 ? '（必需任务出现 SKIP 标记）' : ''
      resolve({ ...t, status, code: exit, logPath, note, tail: buf.split(/\r?\n/).filter((l) => l.trim()).slice(-6).join('\n') })
    })
  })
}

console.log(`==== 发版档（test:release）：并行 ${picked.filter((t) => !t.serial).length} 项 + 串行 ${picked.filter((t) => t.serial).length} 项｜模式 ${ALLOW_SKIP ? '本地允许可选跳过（必需仍严格）' : '严格（含可选任务）'}｜日志目录 ${logDir} ====`)
const t0 = Date.now()
const results = []
results.push(...(await Promise.all(picked.filter((t) => !t.serial).map(launch))))
for (const t of picked.filter((t) => t.serial)) results.push(await launch(t))
const wall = ((Date.now() - t0) / 1000).toFixed(1)
for (const r of results) {
  const mark = r.status === 'pass' ? '✓' : r.status === 'skip' ? '⏭ SKIP' : '✗'
  console.log(`${mark} ${r.name}（${r.status.toUpperCase()}${r.note || ''}）→ ${r.logPath}`)
}
const passed = results.filter((r) => r.status === 'pass')
const skipped = results.filter((r) => r.status === 'skip')
const failed = results.filter((r) => r.status === 'fail')
console.log(`==== 发版档结果：${passed.length} 通过 / ${skipped.length} 跳过 / ${failed.length} 失败（共 ${results.length}）｜墙钟 ${wall}s ====`)
if (skipped.length) console.log(`⏭ 跳过项（未验证，不计 PASS）：${skipped.map((r) => r.name).join('、')}`)
for (const f of failed) {
  console.log(`\n── ✗ ${f.name} 的日志末尾（完整：${f.logPath}）──\n${f.tail}`)
}
const empty = results.filter((r) => readFileSync(r.logPath, 'utf8').trim().split(/\r?\n/).length < 2)
if (empty.length) console.log(`⚠ 这些任务的日志是空的（并行捕获可能失败）：${empty.map((e) => e.name).join('、')}`)
process.exit(failed.length ? 1 : 0)
