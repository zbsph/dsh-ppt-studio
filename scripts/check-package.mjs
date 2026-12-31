#!/usr/bin/env node
/**
 * 打包与安装一致性（P3）。本机/CI 可跑（不依赖 cmd.exe）；现已接入 npm test。
 * ① npm pack 出 tarball ⇒ 断言必含发行所需目录/文件；
 * ② 装到干净临时目录 ⇒ 动态 import 入口可用；
 * ③ 扫描装出的树 ⇒ 不得含已移除方案痕迹；手画回归语料不入包；
 * ④ 敏感模式扫描（个人路径/邮箱/旧商业模板名）与 skills 维护命令扫描：
 *    默认打印命中清单（不阻断，便于逐步清洗）；`--strict-sensitive` 下任何命中即失败（发布门禁用）。
 * 注：Windows 上 npm/tar 是垫片 ⇒ npm/tar 用 shell；Node 入口检查用子进程 + 临时 .mjs（跨平台）。
 */
import { execSync, execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync, statSync, mkdtempSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { extractTgz } from './tar-extract.mjs'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const STRICT_SENSITIVE = process.argv.includes('--strict-sensitive')
const tmp = mkdtempSync(join(tmpdir(), 'pptd-pkg-'))
const MUST = ['package/package.json', 'package/README.md', 'package/cordis.patch.yml']
const MUSTDIR = ['package/lib', 'package/skills', 'package/agent-presets', 'package/docs', 'package/templates']
const TERM = /图族|diagram-families|diagram-ir|FAMILIES|d1_|diagram:|diagram\.style|layoutDiagram|validateDiagram|图编译/
const PRIVACY = [
  ['Windows 用户名 11867', /11867/],
  ['个人邮箱', /1186788349@qq\.com/i],
  ['本机路径 SharkCode', /SharkCode/],
  ['本机路径 fighter_capacity', /fighter_capacity/],
  ['桌面模板库绝对路径', /Desktop[/\\]ppt模板库/],
  ['旧商业模板名', /深蓝质感论文答辩|简约商务|实用毕业设计论文答辩|极简实用部门工作总结/],
]
const SKILL_MAINT = [
  ['git reset --hard', /git reset --hard/],
  ['git checkout -- examples', /git checkout -- examples/],
  ['gh run cancel', /gh run cancel/],
  ['npm publish', /npm publish/],
  ['node scripts/smoke.mjs', /node scripts\/smoke\.mjs/],
  ['node scripts/ 维护脚本调用', /node scripts\/[a-z0-9-]+\.mjs/i],
  ['Remove-Item examples', /Remove-Item examples/],
]

console.log('… ① npm pack')
const out = execSync('npm pack --pack-destination "' + tmp + '"', { cwd: ROOT, encoding: 'utf8' }).trim()
const tgz = join(tmp, out.split('\n').pop().trim())
console.log('   ' + tgz.split(/[\\/]/).pop() + '（' + Math.round(statSync(tgz).size / 1024) + ' KB）')
const extractDir = join(tmp, 'extract')
extractTgz(tgz, extractDir)
const list = []
const walkTar = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (e.isDirectory()) walkTar(p)
    else list.push(p.slice(extractDir.length + 1).replace(/\\/g, '/'))
  }
}
walkTar(extractDir)
let bad = 0
for (const m of MUST) if (!list.includes(m)) { console.log('   ✗ 缺 ' + m); bad++ }
for (const d of MUSTDIR) if (!list.some((l) => l.startsWith(d + '/'))) { console.log('   ✗ 缺目录 ' + d); bad++ }
if (list.some((l) => l.startsWith('package/examples/hand-drawn'))) { console.log('   ✗ 手画回归语料竟被打包'); bad++ }
if (list.some((l) => l.startsWith('package/src/'))) { console.log('   ✗ src 被打包（应只发 lib）'); bad++ }
console.log('   包内文件 ' + list.length + ' 个｜必需项 ' + (bad ? '✗ ' + bad + ' 项不符' : '✓ 全部存在'))
if (bad) process.exit(1)

console.log('… ② 装到干净临时目录并动态 import 入口')
const inst = join(tmp, 'inst')
mkdirSync(inst, { recursive: true })
writeFileSync(join(inst, 'package.json'), '{"name":"pkgtest","private":true}\n')
execSync('npm install --no-save --silent "' + tgz + '"', { cwd: inst, stdio: 'inherit' })
const entry = join(inst, 'node_modules', 'dsh-ppt-studio', 'lib', 'index.js')
if (!existsSync(entry)) { console.log('   ✗ 入口不存在：' + entry); process.exit(1) }
const probe = join(tmp, 'import-entry.mjs')
writeFileSync(probe, "const m = await import(process.argv[2]); console.log(Object.keys(m).join(' '))\n", 'utf8')
const keys = execFileSync(process.execPath, [probe, pathToFileURL(entry).href], { encoding: 'utf8' }).trim()
const kn = keys ? keys.split(/\s+/).length : 0
console.log('   ✓ 入口可 import，导出 ' + kn + ' 项：' + (keys ? keys.split(/\s+/).slice(0, 10).join(' ') : '') + (kn > 10 ? ' …' : ''))

console.log('… ③ 装出的树里不得含已移除方案的痕迹')
const pkgRoot = join(inst, 'node_modules', 'dsh-ppt-studio')
const SKIP_FILES = new Set(['scripts/check-package.mjs', 'scripts/check-removed-traces.mjs'])
const hits = []
const privacyHits = []
const skillHits = []
const relOf = (p) => p.slice(pkgRoot.length + 1).replace(/\\/g, '/')
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (/\.(png|jpg|pptx|tgz|zip)$/.test(e.name)) continue
    if (e.isDirectory()) { walk(p); continue }
    if (!/\.(js|mjs|cjs|md|ya?ml|json|txt|ps1|sh|html|css)$/.test(e.name)) continue
    const rel = relOf(p)
    if (SKIP_FILES.has(rel)) continue
    const lines = readFileSync(p, 'utf8').split('\n')
    lines.forEach((l, i) => {
      if (TERM.test(l)) hits.push(rel + ':' + (i + 1))
      for (const [label, re] of PRIVACY) if (re.test(l)) privacyHits.push({ rel, line: i + 1, label, text: l.trim().slice(0, 140) })
      if (rel.startsWith('skills/')) for (const [label, re] of SKILL_MAINT) if (re.test(l)) skillHits.push({ rel, line: i + 1, label, text: l.trim().slice(0, 140) })
    })
  }
}
walk(pkgRoot)
console.log('   已移除方案痕迹命中 ' + hits.length + ' 处' + (hits.length ? '（' + hits.slice(0, 5).join(', ') + '）' : ' ✓'))
if (hits.length) process.exit(1)
console.log('   敏感模式命中 ' + privacyHits.length + ' 处｜skills 维护命令命中 ' + skillHits.length + ' 处' + (STRICT_SENSITIVE ? '（严格模式：命中即失败）' : '（默认报告清单；--strict-sensitive 时失败）'))
for (const h of privacyHits.slice(0, 40)) console.log('   ⚠ 敏感 [' + h.label + '] ' + h.rel + ':' + h.line + ' — ' + h.text)
if (privacyHits.length > 40) console.log('   … 另有 ' + (privacyHits.length - 40) + ' 处敏感命中（省略）')
for (const h of skillHits.slice(0, 40)) console.log('   ⚠ skills 维护命令 [' + h.label + '] ' + h.rel + ':' + h.line + ' — ' + h.text)
if (skillHits.length > 40) console.log('   … 另有 ' + (skillHits.length - 40) + ' 处 skills 命中（省略）')
if (STRICT_SENSITIVE && (privacyHits.length || skillHits.length)) {
  console.log('   ✗ --strict-sensitive：敏感/维护命令命中未清零')
  process.exit(1)
}
console.log('==== 打包与安装一致性：通过 ====')
