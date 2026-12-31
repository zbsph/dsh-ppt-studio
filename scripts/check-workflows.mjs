#!/usr/bin/env node
/**
 * .github/workflows 守卫（无网络、秒级）。
 *
 * 校验：① YAML 可解析；② 顶层有 name / on / jobs；③ 每个 job 有 runs-on 与 steps；
 *       ④ 每个 step 有 uses 或 run；⑤ 所有 name 是字符串（含 `: ` 的纯量会被 YAML 解析器先抓住）；
 *       ⑥ 所有 actions `uses:` 钉死 40 位 commit SHA；
 *       ⑦ 任何 `run:` 脚本不得直接插值 `${{ ... }}`（须经 env 注入，杜绝 inputs/tag 注入 shell）；
 *       ⑧ publish.yml 专项：tag 格式校验、tgz 内 name/version == tag 校验、发布前包内容敏感检查、
 *          等待循环次数与文案一致、job timeout 覆盖等待上限（≥36 分钟）。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIR = join(ROOT, '.github', 'workflows')
const fail = []
let files = []
try { files = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f)) } catch { fail.push(`找不到目录 ${DIR}`) }

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
for (const f of files) {
  const rel = `.github/workflows/${f}`
  const raw = readFileSync(join(DIR, f), 'utf8')
  let doc
  try { doc = YAML.parse(raw) } catch (e) { fail.push(`${rel}: YAML 解析失败 — ${e.message.split('\n')[0]}`); continue }
  if (!isPlainObject(doc)) { fail.push(`${rel}: 顶层不是映射`); continue }
  for (const k of ['name', 'on', 'jobs']) if (!(k in doc)) fail.push(`${rel}: 缺少顶层键 ${k}`)
  if (typeof doc.name !== 'string' || !doc.name.trim()) fail.push(`${rel}: name 必须是非空字符串`)
  if (!isPlainObject(doc.jobs) || Object.keys(doc.jobs).length === 0) fail.push(`${rel}: jobs 必须是非空映射`)
  for (const [jid, job] of Object.entries(doc.jobs ?? {})) {
    if (!isPlainObject(job)) { fail.push(`${rel}: jobs.${jid} 不是映射`); continue }
    if (!('runs-on' in job) && !('uses' in job)) fail.push(`${rel}: jobs.${jid} 缺少 runs-on / uses`)
    if ('uses' in job) continue
    if (!Array.isArray(job.steps) || job.steps.length === 0) fail.push(`${rel}: jobs.${jid} 缺少 steps`)
    for (const [i, st] of (job.steps ?? []).entries()) {
      if (!isPlainObject(st)) { fail.push(`${rel}: jobs.${jid}.steps[${i}] 不是映射`); continue }
      const at = `${rel}: jobs.${jid}.steps[${i}]`
      if (!('uses' in st) && !('run' in st)) fail.push(`${at} 既无 uses 也无 run`)
      if ('name' in st && typeof st.name !== 'string') fail.push(`${at}.name 不是字符串`)
      if (typeof st.uses === 'string' && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/.test(st.uses)) {
        fail.push(`${at}.uses 未钉死 commit SHA：${st.uses}（应为 owner/repo@<40位sha>）`)
      }
      if (typeof st.run === 'string' && /\$\{\{/.test(st.run)) {
        fail.push(`${at}.run 直接包含 \${{ ... }} 插值：所有输入须先经 env 注入，避免 shell 注入`)
      }
    }
  }
}

// ── publish.yml 专项静态断言 ──────────────────────────────────────────────────
const pubPath = join(DIR, 'publish.yml')
let pubRaw = ''
try { pubRaw = readFileSync(pubPath, 'utf8') } catch { fail.push('.github/workflows/publish.yml 不存在') }
if (pubRaw) {
  const pubDoc = YAML.parse(pubRaw)
  const job = pubDoc?.jobs?.publish ?? {}
  if (!/grep -Eq '\^v\?\[0-9\]\+/.test(pubRaw)) fail.push('publish.yml: 缺少 tag 语义化版本格式校验（grep -Eq ^v?[0-9]+...）')
  if (!/TAG_INPUT/.test(pubRaw) || !/TAG_RELEASE/.test(pubRaw)) fail.push('publish.yml: 缺少 inputs.tag / release.tag_name 经 env 注入的 TAG_INPUT / TAG_RELEASE 通道')
  if (!/TAG_NUM=/.test(pubRaw)) fail.push('publish.yml: 缺少去除可选 v 前缀的 TAG_NUM 归一化')
  if (!/package\/package\.json/.test(pubRaw)) fail.push('publish.yml: 缺少从 tgz 读取 package/package.json 的版本校验')
  if (!/PACKAGE_NAME/.test(pubRaw) || !/dsh-ppt-studio/.test(pubRaw)) fail.push('publish.yml: 缺少 tgz 内包名校验')
  if (!/if \[ "\$VERSION" != "\$TAG_NUM" \]/.test(pubRaw)) fail.push('publish.yml: 缺少 v${version} == TAG 的硬校验（VERSION != TAG_NUM 即失败）')
  if (!/敏感模式/.test(pubRaw) || !/--exclude=check-package\.mjs/.test(pubRaw)) fail.push('publish.yml: 缺少发布前包内容敏感模式检查（含排除检查器自身）')
  const idxVersion = pubRaw.indexOf('if [ "$VERSION" != "$TAG_NUM" ]')
  const idxPublish = pubRaw.indexOf('npm publish ./dist/')
  const idxSensitive = pubRaw.indexOf('敏感模式')
  if (idxVersion < 0 || idxPublish < 0 || idxVersion > idxPublish) fail.push('publish.yml: 版本==tag 校验必须先于 npm publish')
  if (idxSensitive < 0 || idxSensitive > idxPublish) fail.push('publish.yml: 包内容敏感检查必须先于 npm publish')
  // 等待循环：每个 for i in $(seq 1 N) 必须有对应的 $i/N 文案，且不得出现未配对 N
  const loops = [...pubRaw.matchAll(/for i in \$\(seq 1 (\d+)\)/g)].map((m) => Number(m[1]))
  if (!loops.length) fail.push('publish.yml: 未找到等待循环（seq 1 N）')
  for (const n of loops) if (!pubRaw.includes(`$i/${n}`)) fail.push(`publish.yml: 循环 seq 1 ${n} 的进度文案不是 $i/${n}（文案与循环次数不一致）`)
  for (const m of pubRaw.matchAll(/\$i\/(\d+)/g)) if (!loops.includes(Number(m[1]))) fail.push(`publish.yml: 出现 $i/${m[1]} 但没有对应的 seq 1 ${m[1]}`)
  if (/\$i\/20/.test(pubRaw)) fail.push('publish.yml: 仍残留旧的 $i/20 文案')
  const timeout = Number(job['timeout-minutes'])
  const waitMinutes = loops.reduce((a, n) => a + n * 30 / 60, 0)
  if (!Number.isFinite(timeout) || timeout < waitMinutes + 5) fail.push(`publish.yml: job timeout-minutes=${job['timeout-minutes']} 未覆盖两段等待（${waitMinutes} 分钟）+5 分钟余量`)
  if (!/npm publish --provenance|npm publish \.\/dist/.test(pubRaw)) fail.push('publish.yml: 未发现 npm publish 步骤')
}

if (fail.length) {
  console.error('✗ 工作流静态检查：失败')
  for (const f of fail) console.error('  · ' + f)
  process.exit(1)
}
console.log(`✓ 工作流静态检查：${files.length} 个文件全部可解析；actions 全钉 SHA；run 无直接表达式插值；publish 校验/循环/超时/包内容检查齐全`)
