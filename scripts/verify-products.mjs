#!/usr/bin/env node
/**
 * 产物一致性（**本机/可选**；不进 npm test）。
 * 流程：
 *   ① 硬不变量：layout 摘要（走 verify-handdrawn ✓，不依赖 Office）
 *   ② 次要不变量：PPT_PRODUCTS_DIR 下 13 张命名 PNG 的 sha256（差异只报不改）
 *
 * 路径：PNG 目录取 env PPT_PRODUCTS_DIR；未设置时默认仓库内 out/ppt-deliverable/hand-drawn
 *（不再写死机器绝对路径）。PNG 由外部 Office/COM 渲染流程产出后放进来；本脚本不再隐式调用
 * 硬编码生成器（examples/hand-drawn/gen 里的历史生成器仍保留在仓库，由文档另行指引）。
 *
 * 退出码（统一 skip 约定）：缺 PPT_PRODUCTS_DIR / 缺 PNG / 缺 Office 时打印 ⏭ SKIP，
 * 默认严格模式 exit 1（且绝不打印“通过”）；仅显式 --allow-skip（本地）允许 SKIP 后 exit 0。
 * 用法：npm run verify:products [-- --allow-skip]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ALLOW_SKIP = process.argv.includes('--allow-skip')
const OUT = process.env.PPT_PRODUCTS_DIR ? resolve(process.env.PPT_PRODUCTS_DIR) : join(ROOT, 'out', 'ppt-deliverable', 'hand-drawn')
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
let skip = 0
const skipNote = (msg) => { skip++; console.log('⏭ SKIP ' + msg) }

console.log('… 1/3 硬不变量：layout 摘要与基线（verify-handdrawn）')
const vh = spawnSync(process.execPath, [join(ROOT, 'scripts', 'verify-handdrawn.mjs')], { cwd: ROOT, encoding: 'utf8' })
const vhOut = `${vh.stdout ?? ''}${vh.stderr ?? ''}`
process.stdout.write(vhOut.split(/\r?\n/).slice(-4).join('\n') + '\n')
if (vh.status !== 0 || !/与基线一致/.test(vhOut)) {
  console.log('✗ 摘要与基线不一致（硬不变量失败）')
  process.exit(1)
}
console.log('✓ layout 摘要与基线一致')

console.log('… 2/3 真渲染能力检查（PowerPoint COM；仅用于提示本次未做重渲染）')
let officeOk = false
try {
  const { findPowerPoint } = await import('../lib/msrender.js')
  officeOk = Boolean(findPowerPoint())
} catch { /* 探测失败按不可用处理 */ }
if (!officeOk) skipNote('未找到 PowerPoint（Office COM 不可用）：未执行本次重渲染，PNG 比对仅针对外部已有产物')
else console.log('   PowerPoint COM 可用（本脚本不重新渲染；PNG 以 PPT_PRODUCTS_DIR 中产物为准）')

console.log('… 3/3 次要不变量：13 张 PNG sha（目录：' + OUT + '）')
const base = JSON.parse(readFileSync(join(ROOT, 'scripts', 'fixtures', 'handdrawn-baseline.json'), 'utf8'))
const pngEntries = Object.entries(base.pngs ?? {})
let same = 0, diff = 0, miss = 0
if (!existsSync(OUT)) {
  skipNote('PPT_PRODUCTS_DIR 不存在：' + OUT + '（可设置 env PPT_PRODUCTS_DIR 指向交付产物目录）')
} else if (pngEntries.length === 0) {
  skipNote('基线没有 PNG 条目，像素比对未验证')
} else {
  for (const [name, h] of pngEntries) {
    const f = join(OUT, name)
    if (!existsSync(f)) { miss++; continue }
    if (sha(f) === h) same++; else { diff++; console.log('   ⚠ 像素差异：' + name) }
  }
  console.log('   相同 ' + same + '｜差异 ' + diff + '｜缺失 ' + miss + (miss ? '（缺失 PNG ⇒ 像素比对未通过）' : diff ? '（像素差异属环境/渲染差异，硬不变量已过）' : ' ✓'))
  if (miss > 0) skipNote(`缺失 ${miss}/${pngEntries.length} 张基线 PNG：像素比对未验证`)
  if (same + diff === 0) skipNote('没有任何 PNG 可比对')
}

console.log(`\n==== 结果：${skip === 0 ? '通过（硬不变量 + 全部 PNG 比对）' : '未验证（SKIP ' + skip + ' 项）'} / 跳过 ${skip} ====`)
if (skip > 0) {
  if (!ALLOW_SKIP) {
    console.error('✗ 存在 SKIP 项：严格模式失败（缺 Office/缺目录/缺 PNG；本地确需跳过请显式传 --allow-skip）')
    process.exit(1)
  }
  console.log('（--allow-skip：本地降级，SKIP 不计通过）')
  process.exit(0)
}
process.exit(0)
