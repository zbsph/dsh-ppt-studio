#!/usr/bin/env node
/**
 * 供应链可复现守卫（§7.9，无网络、秒级）：
 *   ① 必须存在 package-lock.json，且锁定 yaml 版本/integrity 与 package.json 依赖一致；
 *   ② package.json 的 packageManager 必须是精确 pnpm 版本，workflows 里安装 pnpm 必须同版本精确值；
 *   ③ 所有 workflow 的 setup-node 必须是精确 24.22.3（禁止浮动 24）；
 *   ④ workflows 安装项目依赖必须用 npm ci（禁止浮动 `npm install`；`npm install -g` 全局工具允许）；
 *   ⑤ 所有 actions `uses:` 必须钉死 40 位 commit SHA；
 *   ⑥ peerDependencies 下限须与 DSH 0.4.1 契约一致（cordis >=4.3.1-alpha.1；dsh-skill/dsh-tools >=0.4.1-alpha.1；optional）；
 *   ⑦ 新门禁已接入 npm test（audit-manual-facts / check-package / check-supply-chain / check-workflows）。
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const fail = []
const ok = (m) => console.log('✓ ' + m)
const must = (cond, msg) => { if (cond) ok(msg); else fail.push(msg) }
const read = (p) => readFileSync(join(ROOT, p), 'utf8')

const pkg = JSON.parse(read('package.json'))
const target = JSON.parse(read('dsh-target.json')).dsh

// ① lockfile
let lock = null
if (!existsSync(join(ROOT, 'package-lock.json'))) fail.push('缺少 package-lock.json（依赖不可复现）')
else {
  try { lock = JSON.parse(read('package-lock.json')) } catch (e) { fail.push('package-lock.json 解析失败：' + e.message) }
}
if (lock) {
  const rootPkg = lock.packages?.[''] ?? {}
  const yamlLock = lock.packages?.['node_modules/yaml'] ?? {}
  must(lock.name === pkg.name && lock.version === pkg.version, `lockfile 版本与 package.json 一致（${pkg.name}@${pkg.version}）`)
  must(JSON.stringify(rootPkg.dependencies ?? {}) === JSON.stringify(pkg.dependencies ?? {}), 'lockfile 根依赖与 package.json dependencies 一致')
  must(typeof yamlLock.version === 'string' && /^\d+\.\d+\.\d+/.test(yamlLock.version) && typeof yamlLock.integrity === 'string' && yamlLock.integrity.startsWith('sha512-'),
    `yaml 已锁定（${yamlLock.version}｜integrity=${String(yamlLock.integrity).slice(0, 24)}…）`)
  must(JSON.stringify(rootPkg.peerDependencies ?? {}) === JSON.stringify(pkg.peerDependencies ?? {}), 'lockfile 记录的 peerDependencies 与 package.json 一致（改动 peer 后需重生成 lockfile）')
}

// ② packageManager / pnpm 精确版本
const pm = String(pkg.packageManager ?? '')
const pmMatch = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pm)
must(pmMatch !== null, `package.json packageManager 为精确 pnpm 版本（${pm || '(缺失)'}）`)
const pinnedPnpm = pmMatch ? pmMatch[1] : null

// ③④⑤ workflows
const wfDir = join(ROOT, '.github', 'workflows')
const wfFiles = readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f))
let pnpmInstallCount = 0
for (const f of wfFiles) {
  const raw = readFileSync(join(wfDir, f), 'utf8')
  let doc = null
  try { doc = YAML.parse(raw) } catch (e) { fail.push(`${f}: YAML 解析失败 — ${e.message.split('\n')[0]}`); continue }
  const uses = [...raw.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((m) => m[1].replace(/^["']|["']$/g, ''))
  for (const u of uses) must(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/.test(u), `${f}: actions 已钉 SHA（${u.split('@')[0]}@${u.split('@')[1]?.slice(0, 10)}…）`)
  for (const m of raw.matchAll(/pnpm@([^\s"'`]+)/g)) {
    pnpmInstallCount++
    must(m[1] === pinnedPnpm, `${f}: pnpm 安装为精确版本 ${m[1]}（与 packageManager ${pinnedPnpm} 一致）`)
  }
  if (/Install dependencies|run:\s*npm (?:install|ci)\b/.test(raw)) must(/npm ci\b/.test(raw), `${f}: 安装项目依赖使用 npm ci`)
  must(!/\bnpm install(?!\s+-g\b)/.test(raw), `${f}: 不含浮动 npm install（仅允许 npm install -g 全局工具）`)
  for (const [jid, job] of Object.entries(doc?.jobs ?? {})) {
    for (const st of job?.steps ?? []) {
      if (typeof st?.uses === 'string' && st.uses.startsWith('actions/setup-node@')) {
        const nv = String(st.with?.['node-version'] ?? '')
        must(nv === '24.22.3', `${f}:${jid} setup-node 固定 24.22.3（当前 ${nv || '(缺失)'}）`)
      }
    }
  }
}
must(pnpmInstallCount > 0, `workflows 中至少安装一次精确 pnpm@${pinnedPnpm}（当前 ${pnpmInstallCount} 处）`)

// ⑥ peerDependencies 与 0.4.1 契约
const peers = pkg.peerDependencies ?? {}
const peerMeta = pkg.peerDependenciesMeta ?? {}
const expectPeers = {
  '@deepseek-ai/cordis': '>=4.3.1-alpha.1 <5',
  '@deepseek-ai/dsh-skill': '>=0.4.1-alpha.1 <2',
  '@deepseek-ai/dsh-tools': '>=0.4.1-alpha.1 <2',
}
for (const [name, spec] of Object.entries(expectPeers)) {
  must(peers[name] === spec, `peerDependencies ${name} = ${spec}（当前 ${peers[name] ?? '(缺失)'}）`)
  must(peerMeta[name]?.optional === true, `peerDependenciesMeta ${name} optional=true`)
}
must(pkg.dsh?.engines?.dsh === `^${target}`, `dsh.engines.dsh = ^${target}（当前 ${pkg.dsh?.engines?.dsh ?? '(缺失)'}）`)
must(target === '0.4.1-alpha.1', `dsh-target.json = 0.4.1-alpha.1（当前 ${target}）`)

// ⑦ 新门禁接入 npm test
const testScript = String(pkg.scripts?.test ?? '')
for (const g of ['audit-manual-facts.mjs', 'verify-import-fidelity.mjs', 'verify-gates.mjs', 'verify-parity.mjs', 'verify-security.mjs', 'verify-silent-data.mjs', 'check-supply-chain.mjs', 'check-package.mjs', 'check-workflows.mjs']) {
  must(testScript.includes(g), `npm test 链路包含 ${g}`)
}

if (fail.length) {
  console.error('✗ 供应链守卫失败：')
  for (const m of fail) console.error('  · ' + m)
  process.exit(1)
}
console.log(`✓ 供应链守卫通过：lockfile 锁定 yaml@${lock.packages['node_modules/yaml'].version}｜pnpm@${pinnedPnpm}｜Node 24.22.3｜${wfFiles.length} 个 workflow 全钉 SHA 且 npm ci｜peer 下限对齐 0.4.1｜新门禁已入 npm test`)
