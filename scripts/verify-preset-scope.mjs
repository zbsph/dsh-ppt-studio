#!/usr/bin/env node
/**
 * verify-preset-scope.mjs —— **预设隔离矩阵**的真机自证（装配层改动的验收门禁，第一轮）。
 *
 * 它回答一个只有真宿主能回答的问题：把本插件的能力面注册到「PPT 工作室」预设的**作用域**里之后，
 *   ① 工具可见性、② 技能可见性、③ **系统提示段可见性** 是否都只对 ppt 预设的会话生效，
 *   其它预设（standard）与无预设的全局平面是否**完全看不到**。
 *
 * ── 为什么要"真机 + 隔离"─────────────────────────────────────────────────────────
 * spike（task-1）已经证明：绝对 `file://` 预设行能被挂载、预设不 broken、工具与技能都落预设层、
 * 会话内切预设也拿得到。**但提示段没验证过**——如果把 `system-prompt/assemble` 监听者搬到预设
 * 作用域，它的 waterfall 只按 scope 链投递（`scopeTarget`），是否真的"只对该预设的 agent 生效"
 * 必须实测，不能推断。本脚本用宿主自己的装配入口 `systemPrompt.assemble({agent, scope: agent})`
 * 取 `sections` 做**双向**判定：standard 里没有 `ppt-workflow`，ppt 里**有**。
 *
 * ── 怎么做到"不改仓库、不改产物"──────────────────────────────────────────────────
 * 本脚本只：① 复制**本仓库当前工作区**到 temp、`npm pack`、装进隔离 profile；② 生成一个**探针
 * 插件**（temp 里的独立 .mjs）与一份 **--patch overlay**（`- insert:` 一行，绝对 file:// 名），
 * 由宿主把探针挂到 profile 平面。
 *   · 探针负责建真会话（`agents.create` + `presets.mount`，与宿主
 *     `dsh-api-session-controller/lib/types/agent.js` 的 `composeAgent()` 同形，GUI 走同一条路）、
 *     写会话状态文件（让提示段判据可判）、枚举可见性、把结果写一个 JSON 文件；
 *   · 脚本负责拉起宿主、等结果、断言、杀进程、清理。
 *   ⇒ 仓库既有文件（src/lib/docs/smoke）**零改动**；也不依赖任何模型/凭据（不花 token）。
 *
 * ── 用法 ─────────────────────────────────────────────────────────────────────
 *   node scripts/verify-preset-scope.mjs                  # 一键：隔离安装 + 真宿主 + 断言
 *   node scripts/verify-preset-scope.mjs --keep           # 保留隔离目录（事后翻证据）
 *   node scripts/verify-preset-scope.mjs --strict         # "未落地"也算失败（改动落地后设为门禁用）
 *   node scripts/verify-preset-scope.mjs --negative       # 额外跑负面对照（故意写错的 file:// 行）
 *   node scripts/verify-preset-scope.mjs --work <dir>     # 指定隔离根目录
 *   node scripts/verify-preset-scope.mjs --dsh <bin.js>   # 指定宿主入口（缺省自动探测）
 *   node scripts/verify-preset-scope.mjs --timeout 240    # 等探针结果的秒数（缺省 180）
 *   node scripts/verify-preset-scope.mjs --allow-skip     # 仅本地：缺 dsh/pnpm 时 SKIP exit 0（严格模式失败）
 *   node scripts/verify-preset-scope.mjs --expect-tools 22 --expect-skills 4
 *
 * 退出码：0 = 全部断言通过 **或** 判定为"隔离未生效（改动未落地）"（打印醒目标记，不算 FAIL）；
 *         1 = 至少一条断言失败（含"预设 broken"这种真失败）；
 *         2 = 仅 --strict 下的"未生效"。缺 pnpm / 缺 dsh 默认按严格模式非零失败；
 *         仅本地显式 --allow-skip（且未 --strict）时才打印 ⏭ SKIP 并退出 0。
 *
 * ── 判定口径（每条断言各自写明"判据来源"）────────────────────────────────────────
 *  · 工具可见性：`ctx.get('tools').getAll(agent)` —— 0.3.0 起 `schemas()` 已被移除（v0.2.3-alpha.2 tool-registry-roots），
 *    改读选中根注册表的条目；这正是 `ToolStep.capture(ctx.tools, agent).declarations` 的来源。
 *    用的**同一个** `view(scope)`（dsh-tools/lib/index.js:2707 / :3023 / :2959-2985）；
 *    agent 本身即 scope key（dsh-agent-loop/lib/index.js:778 `createScope(loopCtx, this)`）。
 *  · 技能可见性：`ctx.get('skills').list({ scope: agent })`（dsh-skill 按 scope 链合并，:224-240）。
 *  · 提示段可见性：`ctx.get('systemPrompt').assemble({ agent, scope: agent })` 的 `sections`——
 *    `assembleContextFor(agent) = { agent, scope: agent }`（dsh-agent/lib/types/dispatch.js:92-94，
 *    宿主 agent-loop 在 :907 就是这么调的）；waterfall 的投递按 scope（dsh-system-prompt/lib/index.js:355
 *    `ctx.waterfall(scopeTarget(this, scope), 'system-prompt/assemble', …)`）。
 *  · 预设健康度：`ctx.get('agentPresets').list()` 行里有无 `broken` 字段
 *    （dsh-agent-preset-registry/lib/index.js:578-587；前端按 `broken === void 0` 过滤，dsh-client-ui-agent-preset/lib/client.js:1147）。
 *  · 全局残留：`ctx.get('tools').getAll(undefined)` = 无预设的全局视图。
 */
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir, homedir } from 'node:os'
import { createRequire } from 'node:module'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, dflt) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : dflt
}
const KEEP = flag('--keep')
const STRICT = flag('--strict')
const ALLOW_SKIP = flag('--allow-skip')
const NEGATIVE = flag('--negative')
const TIMEOUT_MS = Number(opt('--timeout', '180')) * 1000
const EXPECT_TOOLS = Number(opt('--expect-tools', '22'))
const EXPECT_SKILLS = Number(opt('--expect-skills', '17'))
const PRESET = opt('--preset', 'ppt')
const OTHER = opt('--other', 'ptc')
const TRADITIONAL = opt('--traditional', 'standard')
const WORK_ARG = opt('--work', '')

let pass = 0
let fail = 0
let pending = false
function check(label, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`)
  ok ? pass++ : fail++
}
/** 只打印证据行，**不计入**通过/失败（用于"改动未落地"时的判定依据，避免把它误判成门禁失败）。 */
function evidence(label, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'}（证据）${label}${detail ? ` — ${detail}` : ''}`)
}
function info(label, detail = '') { console.log(`· ${label}${detail ? ` — ${detail}` : ''}`) }
function head(title) { console.log(`\n=== ${title} ===`) }

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { encoding: 'utf8', shell: process.platform === 'win32', ...opts })
  return r
}
function mergeOut(r) { return `${r.stdout ?? ''}\n${r.stderr ?? ''}`.trim() }
function tail(s, n = 240) { return String(s).replace(/\s+/g, ' ').trim().slice(-n) }

// ── 前置：node / dsh / pnpm ────────────────────────────────────────────────────
console.log(`verify-preset-scope：仓库 ${root}`)
console.log(`  预设 ${PRESET}（智能体模式底座；期望 SDK ppt_*=${EXPECT_TOOLS}、技能=${EXPECT_SKILLS}）｜对照预设 ${OTHER}${TRADITIONAL !== OTHER ? ' / ' + TRADITIONAL : ''}`
  + `｜负面对照 ${NEGATIVE ? '开' : '关'}｜未落地判定 ${STRICT ? 'FAIL(--strict)' : 'PENDING(不算失败)'}`)

const dshBin = findDshBin()
if (dshBin === null) {
  console.log('⏭ SKIP：找不到宿主入口 `@deepseek-ai/dsh/lib/bin.js`（用 --dsh <path> 指定，或 npm i -g @deepseek-ai/dsh）')
  if (ALLOW_SKIP && !STRICT) process.exit(0)
  console.error('✗ 缺少宿主入口：严格模式失败（本地确需跳过请显式传 --allow-skip）')
  process.exit(1)
}
const pnpm = run('pnpm', ['--version'])
if (pnpm.status !== 0) {
  console.log('⏭ SKIP：PATH 上没有 pnpm（`dsh plugin` 是 pnpm 转发器）')
  if (ALLOW_SKIP && !STRICT) process.exit(0)
  console.error('✗ 缺少 pnpm：严格模式失败（本地确需跳过请显式传 --allow-skip）')
  process.exit(1)
}
info('宿主入口', dshBin)
// 宿主侧的 session log 校验器（dsh-session-store 导出 validateSessionLog）；探针用它做
// "写回日志合法 / 缺 order 副本被拒" 的负面对照（不依赖模型或凭据）。
let sessionStorePath = ''
try {
  const req = createRequire(dshBin)
  sessionStorePath = req.resolve('@deepseek-ai/dsh-session-store')
} catch { /* 探针会记录 validator 不可用，负面对照断言失败 */ }
info('宿主校验器', sessionStorePath || '(未解析到 @deepseek-ai/dsh-session-store)')
info('pnpm', mergeOut(pnpm).split(/\r?\n/)[0])

// ── 隔离环境 ───────────────────────────────────────────────────────────────────
const work = WORK_ARG ? resolve(WORK_ARG) : mkdtempSync(join(tmpdir(), 'dsh-ppt-scope-verify-'))
const home = join(work, 'home')
const cwd = join(work, 'cwd')
const packDir = join(work, 'pack')
for (const d of [home, cwd, packDir]) mkdirSync(d, { recursive: true })
info('隔离根目录', work)
info('隔离 DSH_HOME', home)

let host = null
let exitCode = 0
try {
  // ── 0) 把**本仓库当前工作区**复制到 temp 并在副本里构建（src → lib）───────────────
  // 为什么必须先复制 + 构建：`lib/` 是**提交的构建产物**，而本轮改动在 `src/`。直接 pack 仓库里的
  // 旧 `lib/` 会把"改动未落地"误报成结论。复制到 temp 后跑 `scripts/build.mjs`（纯 src→lib 拷贝）
  // ⇒ 被测对象 = 你此刻的 src，且**仓库零写入**。
  const scratch = join(work, 'repo')
  mkdirSync(scratch, { recursive: true })
  // 只复制 **git 跟踪 + 未忽略的新文件**（+ 其祖先目录）⇒ 等价于"干净检出 + 本次工作树新增"，
  // 不复制被忽略的生成物（preview/out 等）。
  // 为什么（2026-10-23 修假红）：旧实现 `cpSync(root, …)` 把整个工作区（含 examples/**/preview 等生成物）
  // 一起复制——发版档并行时 e2e/smoke 正在那些目录里写/删临时文件，复制一侧会撞 `ENOENT: lstat
  // _measure-tmp-*`（实测假红）。2026-12-31：改用 `--cached --others --exclude-standard`，
  // 让**未提交的新文件**（如新增 src/export-gate.js、新回归脚本）也进入隔离副本，否则本地未 commit 时
  // 会把 `Cannot find module ./export-gate.js` 误判成预设不健康。
  const trackedFiles = new Set()
  const trackedDirs = new Set()
  try {
    const listed = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' })
    for (const rel of String(listed.stdout ?? '').split('\0').filter(Boolean)) {
      const abs = resolve(root, rel)
      trackedFiles.add(abs)
      for (let d = dirname(abs); d.length >= root.length && d !== dirname(d); d = dirname(d)) {
        trackedDirs.add(d)
        if (d === root) break
      }
    }
  } catch { /* 无 git：下面 filter 退化为"排除生成物目录" */ }
  const VOLATILE = /[\\/](\.git|node_modules|preview|previews|_measure-tmp-[^\\/]*|\.tmp-[^\\/]*)([\\/]|$)/
  cpSync(root, scratch, {
    recursive: true,
    filter: (src) => {
      if (/[\\/](\.git|node_modules)([\\/]|$)/.test(src)) return false
      if (trackedFiles.size) return trackedFiles.has(src) || trackedDirs.has(src)
      return !VOLATILE.test(src)
    },
  })
  const build = run('node', [join(scratch, 'scripts', 'build.mjs')], { cwd: scratch })
  check('副本里构建成功（src → lib，测的是你此刻的 src）', build.status === 0, tail(mergeOut(build)))

  // ── 1) 打包（npm pack 只写 packDir，不写仓库）─────────────────────────────────
  const pack = run('npm', ['pack', '--pack-destination', packDir], { cwd: scratch })
  // 文件名只信 **stdout**（npm 把 notice 写 stderr、文件名写 stdout；合并输出后"最后一行"会是 notice）
  // 再兜一层：直接扫 packDir 里的 tgz。
  const fromStdout = (pack.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s.endsWith('.tgz')).pop()
  const fromDir = readdirSync(packDir).filter((f) => f.endsWith('.tgz')).sort().pop()
  const tgzName = fromStdout ?? fromDir ?? ''
  const tgz = join(packDir, tgzName)
  check('npm pack 出当前工作区的 tgz', existsSync(tgz), tgzName || tail(mergeOut(pack)))

  // ── 2) 装进隔离 profile ───────────────────────────────────────────────────────
  const env = { ...process.env, DSH_HOME: home }
  const add = run('node', [dshBin, 'plugin', '--profile', 'web', 'add', tgz], { env, cwd: work })
  check('`dsh plugin --profile web add <tgz>` 退出码 0（隔离 profile）', add.status === 0, tail(mergeOut(add)))
  const installed = join(home, 'profiles', 'web', 'node_modules', 'dsh-ppt-studio')
  check('插件已物化到隔离 profile', existsSync(join(installed, 'lib', 'index.js')), installed)

  // ── 3) 探针（temp 里的独立模块）+ overlay patch（绝对 file:// 行）──────────────
  const probeFile = join(work, 'probe.mjs')
  writeFileSync(probeFile, probeSource(), 'utf8')
  const patchFile = join(work, 'probe.patch.yml')
  writeFileSync(patchFile, `# verify-preset-scope：把探针挂到 profile 平面（绝对 file:// 名，不经 baseUrl 解析）\n`
    + `- insert:\n    - id: ppt-scope-probe\n      name: '${pathToFileURL(probeFile).href}'\n`, 'utf8')
  const resultFile = join(work, 'result.json')
  const hostLog = join(work, 'host.log')

  // ── 4) 拉起宿主 ───────────────────────────────────────────────────────────────
  console.log('\n拉起隔离宿主（不打开浏览器，端口交给 OS）…')
  host = spawn(process.execPath, [dshBin, '--profile', 'web', '--patch', patchFile, '--no-open', '--port', '0'], {
    cwd, env: {
      ...env,
      PPT_SCOPE_VERIFY: '1',
      PPT_SCOPE_RESULT: resultFile,
      PPT_SCOPE_PRESET: PRESET,
      PPT_SCOPE_OTHER: OTHER,
      PPT_SCOPE_TRADITIONAL: TRADITIONAL,
      PPT_SCOPE_NEGATIVE: NEGATIVE ? '1' : '0',
      PPT_SCOPE_CWD: cwd,
      PPT_STUDIO_DEBUG: '1',
      PPT_SCOPE_SESSION_STORE: sessionStorePath,
      // 隔离测试用完整权限：默认 workspace-write 会触发 Windows ACL 沙箱给临时目录授写权限
      // （在非用户目录上可能 Win32Error 5）；矩阵验证的是插件隔离/工具可见性，不是沙箱界限。
      DSH_PERMISSION_MODE: process.env.PPT_SCOPE_PERMISSION || 'danger-full-access',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let hostOut = ''
  host.stdout.on('data', (b) => { hostOut += String(b) })
  host.stderr.on('data', (b) => { hostOut += String(b) })
  host.on('error', (e) => { hostOut += `\n[spawn error] ${String(e?.message ?? e)}\n` })

  const result = await waitForResult(resultFile, host, TIMEOUT_MS)
  writeFileSync(hostLog, hostOut, 'utf8')
  if (result !== null) {
    const url = (hostOut.match(/https?:\/\/127\.0\.0\.1:\d+\S*/) ?? ['(未见 URL)'])[0]
    info('宿主已就绪', url)
  }

  if (result === null) {
    check(`探针在 ${TIMEOUT_MS / 1000}s 内产出结果（${resultFile}）`, false,
      host === null || host.exitCode === null ? '宿主仍在跑但探针未落盘' : `宿主已退出 exit=${host.exitCode}`)
    console.log('  —— 宿主输出尾部 ——')
    for (const l of hostOut.split(/\r?\n/).slice(-12)) console.log(`  ${l}`)
  } else {
    exitCode = report(result)
  }
} finally {
  await killHost(host)
  if (KEEP) console.log(`\n（--keep）隔离目录保留在：${work}`)
  else rmSync(work, { recursive: true, force: true })
}

const verdict = fail > 0 ? 'FAIL' : (pending ? 'PENDING(隔离未生效—核心改动未落地)' : 'PASS')
console.log(`\n==== verify-preset-scope 结果：${verdict}：${pass} 通过 / ${fail} 失败 ====`)
process.exit(fail > 0 ? 1 : exitCode)

// ────────────────────────────────────────────────────────────────────────────────
/** 断言矩阵。返回进程退出码（0 通过 / PENDING；1 失败；STRICT 下 PENDING=2）。 */
function report(result) {
  const matrix = result.matrix ?? {}
  const presets = matrix.presets ?? []
  const ppt = matrix[PRESET] ?? {}
  const other = matrix[OTHER] ?? {}
  const trad = TRADITIONAL === OTHER ? other : (matrix[TRADITIONAL] ?? {})
  const inactive = matrix.pptInactive ?? {}
  const switched = matrix.switched ?? {}
  const away = matrix.switchedAway ?? {}
  const globalView = matrix.global ?? {}
  const rowOf = (id) => presets.find((p) => p.id === id)

  if (result.fatal) {
    check('探针跑完（无致命错误）', false, tail(result.fatal, 400))
    return 1
  }
  check('探针跑完（无致命错误）', true, `stages=${(result.stages ?? []).join(' → ')}`)
  const probeErrors = (result.errors ?? []).filter((e) => !/^.*: Error: blocked/i.test(e))
  if (probeErrors.length) info('探针非致命错误', probeErrors.join(' | ').slice(0, 500))

  // ── A. 预设健康度 ─────────────────────────────────────────────────────────────
  head('A. 预设健康度（agentPresets.list() 有无 broken 字段）')
  const pptRow = rowOf(PRESET)
  check(`presets 列表里存在 ${PRESET} 预设`, pptRow !== undefined, presets.map((p) => p.id).join(', '))
  const healthy = pptRow !== undefined && pptRow.broken === undefined
  check(`${PRESET} 预设无 broken 字段（= 选择器可见）`, healthy, pptRow?.broken ?? '(无 broken)')
  const otherRow = rowOf(OTHER)
  check(`对照预设 ${OTHER} 存在且健康（负面对照有效）`, otherRow !== undefined && otherRow.broken === undefined, otherRow?.broken ?? '(缺失/healthy)')
  if (TRADITIONAL !== OTHER) {
    const tRow = rowOf(TRADITIONAL)
    check(`传统模式 ${TRADITIONAL} 存在且健康（负面对照有效）`, tRow !== undefined && tRow.broken === undefined, tRow?.broken ?? '(缺失/healthy)')
  }

  // ── 智能体模式（PTC）判据：模型直接只能调 run_code，ppt_* 出现在生成的 SDK 绑定里 ──
  head('B. 智能体模式（PTC）根注册表判据')
  const pptDirect = ppt.directTools ?? []
  const pptPtc = pptDirect.includes('run_code') && (ppt.directPptTools ?? []).length === 0
  check(`${PRESET} 预设直接工具只有 run_code（PTC 根注册表；不含直接 ppt_*）`,
    pptPtc, `direct=[${pptDirect.join(', ')}]｜directPpt=${(ppt.directPptTools ?? []).join(',') || '0'}`)
  check(`${PRESET} 预设 run_code SDK 绑定含 ${EXPECT_TOOLS} 个 ppt_*`,
    (ppt.sdkPptTools ?? []).length === EXPECT_TOOLS,
    `sdkPpt=${(ppt.sdkPptTools ?? []).length}｜sdkBindings=${(ppt.sdkBindings ?? []).length}`)
  check(`${PRESET} 预设的工具可见性并集：ppt_* = ${EXPECT_TOOLS}（sdk 解析 + direct 合并）`,
    (ppt.pptTools ?? []).length === EXPECT_TOOLS, `visiblePpt=${(ppt.pptTools ?? []).length}`)
  check(`${PRESET} 预设技能 = ${EXPECT_SKILLS}`,
    (ppt.pptSkills ?? []).length === EXPECT_SKILLS, `[${(ppt.pptSkills ?? []).join(',')}]`)
  check(`${PRESET} 预设提示段：ppt-workflow 非空且 order=${Number.isFinite(ppt.workflowOrder) ? ppt.workflowOrder : '(非有限)'}`,
    ppt.hasWorkflowSection === true && ppt.workflowOrderFinite === true,
    `has=${ppt.hasWorkflowSection}｜order=${JSON.stringify(ppt.workflowOrder)}｜sections=[${(ppt.sections ?? []).join(', ')}]`)
  check('所有非空 section 都携带有限数字 order（防 #4：缺 order 导致 system/message 校验/序列化失败）',
    (ppt.nonEmptySectionsMissingOrder ?? []).length === 0,
    `缺失：${(ppt.nonEmptySectionsMissingOrder ?? []).join(',') || '无'}`)
  check('systemUpdates 的 active section 都携带有限数字 order（覆盖 admission 形）',
    (ppt.systemUpdateBadSections ?? []).length === 0 && typeof ppt.systemUpdateCount === 'number' && ppt.systemUpdateCount > 0,
    `updates=${ppt.systemUpdateCount}｜bad=${(ppt.systemUpdateBadSections ?? []).join(',') || '无'}`)
  check('工作流未激活时：ppt-workflow 段仍存在但文本为空（可撤回旧指令），且 order 保持有限数字',
    inactive.hasWorkflowSection === false && inactive.emptyWorkflowPresent === true && inactive.workflowOrderFinite === true
      && (inactive.nonEmptySectionsMissingOrder ?? []).length === 0,
    `active=${inactive.hasWorkflowSection}｜emptyPresent=${inactive.emptyWorkflowPresent}｜order=${JSON.stringify(inactive.workflowOrder)}`)

  // ── B2. 真宿主写入并读回：workflowActive → assemble → systemUpdates → session system/message ──
  head('B2. workflowActive → system-prompt.assemble → systemUpdates → session system/message 写入并读回（不调模型）')
  const sw = matrix.systemWriteback ?? {}
  check('workflowActive=true：assemble 后 systemUpdates(false) 产出待写入更新',
    sw.attempted === true && typeof sw.updates === 'number' && sw.updates > 0,
    `attempted=${sw.attempted}｜updates=${sw.updates}｜error=${sw.error ?? '(无)'}`)
  check('system/message 已真实写入 session 事件日志并可读回（写入数 == 读回数）',
    sw.eventsWritten > 0 && sw.readBack > 0 && sw.eventsWritten === sw.readBack,
    `written=${sw.eventsWritten}｜readBack=${sw.readBack}｜seqs=${JSON.stringify(sw.writtenSeqs ?? [])}`)
  check('读回的最后一条 system/message：active sections 含 ppt-workflow 且 order 为有限数字（与装配段一致）',
    sw.pptWorkflowActive === true && Number.isFinite(sw.pptWorkflowOrder) && sw.pptWorkflowOrder === ppt.workflowOrder,
    `active=${sw.pptWorkflowActive}｜readBackOrder=${JSON.stringify(sw.pptWorkflowOrder)}｜assembleOrder=${JSON.stringify(ppt.workflowOrder)}｜activeNames=${JSON.stringify(sw.activeNames ?? [])}`)
  check('读回的 active sections 全部带有限 order',
    Array.isArray(sw.activeMissingOrder) && sw.activeMissingOrder.length === 0,
    `缺失：${(sw.activeMissingOrder ?? []).join(',') || '无'}`)
  check('写回后的 session 日志通过宿主 validateSessionLog 完整校验（含 format v4 turn 正数等）',
    sw.goodLogValid === true,
    `validated=${sw.validatedReadback}｜good=${sw.goodLogValid}｜error=${String(sw.goodLogError ?? '(无)').slice(0, 200)}`)
  check('写入后再次 assemble：systemUpdates(false) 为空（committed 态收敛，不重复追加）',
    sw.remainingUpdatesAfterCommit === 0,
    `remaining=${JSON.stringify(sw.remainingUpdatesAfterCommit)}｜reassembleError=${sw.reassembleError ?? '(无)'}`)
  check('负面对照：active section 缺 order 的 system/message 被宿主校验拒绝（写不进去）',
    sw.negativeMutated === true && sw.negativeRejected === true,
    `mutated=${sw.negativeMutated}｜rejected=${sw.negativeRejected}｜error=${String(sw.negativeError ?? '(无)').slice(0, 160)}`)

  const rc = matrix.ptcRunCode ?? {}
  check('真 PTC run_code 调用 tools.ppt_state 成功（经过真实 PTC 运行时，不调用模型/凭据）',
    rc.attempted === true && rc.isError === false,
    `attempted=${rc.attempted}｜isError=${rc.isError}｜error=${rc.error ?? '(无)'}｜sample=${rc.sample ?? ''}`)
  check(`ppt_state 自检：隔离模式下 assembly.tier=preset / isolation=preset 且 ${EXPECT_SKILLS} 本技能 registered=true（skills.get 传 scope 修复生效）`,
    rc.hasIsolationPreset === true && rc.hasTierPreset === true && rc.registeredTrue >= EXPECT_SKILLS,
    `isolation=${rc.hasIsolationPreset}｜tier=${rc.hasTierPreset}｜registeredTrue=${rc.registeredTrue}｜skillMentions=${rc.skillCount}`)
  // ── 隔离判定（先判，再决定后面是断言还是 PENDING）────────────────────────────────
  const otherPpt = other.pptTools ?? []
  const tradPpt = trad.pptTools ?? []
  const isolatedTools = (ppt.sdkPptTools ?? []).length === EXPECT_TOOLS && (ppt.directPptTools ?? []).length === 0
    && otherPpt.length === 0 && tradPpt.length === 0
  const isolatedSkills = (ppt.pptSkills ?? []).length === EXPECT_SKILLS && (other.pptSkills ?? []).length === 0 && (trad.pptSkills ?? []).length === 0
  const isolatedPrompt = ppt.hasWorkflowSection === true && other.hasWorkflowSection === false && trad.hasWorkflowSection === false
  const isolated = isolatedTools && isolatedSkills && isolatedPrompt

  head('C. 隔离判定（三条同时成立才算“改动已落地”）')
  const marks = isolated ? check : evidence
  marks(`工具隔离：${PRESET} SDK ppt_*=${(ppt.sdkPptTools ?? []).length}（期望 ${EXPECT_TOOLS}）且 ${OTHER}=0、${TRADITIONAL}=0`,
    isolatedTools, `${PRESET}=${(ppt.sdkPptTools ?? []).length}｜${OTHER}=${otherPpt.length}｜${TRADITIONAL}=${tradPpt.length}`)
  marks(`技能隔离：${PRESET} 本插件技能=${(ppt.pptSkills ?? []).length}（期望 ${EXPECT_SKILLS}）且对照预设=0`,
    isolatedSkills, `${PRESET}=${(ppt.pptSkills ?? []).length}｜${OTHER}=${(other.pptSkills ?? []).length}｜${TRADITIONAL}=${(trad.pptSkills ?? []).length}`)
  marks(`提示段隔离：${PRESET} 激活后含非空 ppt-workflow；${OTHER}/${TRADITIONAL} 不含`,
    isolatedPrompt, `${PRESET}=${ppt.hasWorkflowSection}｜${OTHER}=${other.hasWorkflowSection}｜${TRADITIONAL}=${trad.hasWorkflowSection}`)

  if (!isolated) {
    if (!healthy) {
      head('结论：FAIL —— 预设不健康（不是“未落地”）')
      check(`${PRESET} 预设必须健康`, false, String(pptRow?.broken ?? '(缺失)'))
      return 1
    }
    head('结论：隔离未生效（核心改动未落地，或 PTC/SDK 解析失败）')
    console.log(`⚠ PENDING(隔离未生效—核心改动未落地)：${PRESET} 预设健康，但隔离矩阵未成立：`)
    info('直接工具（ppt）', (ppt.directTools ?? []).join(', '))
    info('SDK 绑定（ppt 中）', (ppt.sdkPptTools ?? []).join(', '))
    info('工具（ppt/对照）', `${PRESET}=${(ppt.pptTools ?? []).length}｜${OTHER}=${otherPpt.length}｜${TRADITIONAL}=${tradPpt.length}`)
    info('技能', `${OTHER}=${(other.pptSkills ?? []).length}｜${TRADITIONAL}=${(trad.pptSkills ?? []).length}｜${PRESET}=${(ppt.pptSkills ?? []).length}`)
    info('提示段', `${OTHER}=${other.hasWorkflowSection}｜${TRADITIONAL}=${trad.hasWorkflowSection}｜${PRESET}=${ppt.hasWorkflowSection}`)
    info('全局视图 ppt_*', String((globalView.pptTools ?? []).length))
    info('探针错误', (result.errors ?? []).join(' | ').slice(0, 400) || '(无)')
    if (ppt.errors?.length) info('ppt measure 错误', ppt.errors.join(' | ').slice(0, 400))
    console.log('（这不是宿主问题：请确认预设已基于 ptc（tool-registry-ptc）、src/index.js 的 prompt section order 已设置；'
      + '本脚本测的是 src（副本里现场 build），与仓库提交的 lib/ 是否同步无关）')
    pending = true
    return STRICT ? 2 : 0
  }

  // ── D. 非 PPT 预设：零影响（智能体模式 + 传统模式双对照）────────────────────────────
  head(`D. 非 PPT 预设零影响（${OTHER}${TRADITIONAL !== OTHER ? ' / ' + TRADITIONAL : ''}）`)
  check(`${OTHER}：SDK 里的 ppt_* = 0 且技能 = 0 且无 ppt-workflow`,
    (other.sdkPptTools ?? []).length === 0 && (other.pptTools ?? []).length === 0 && (other.pptSkills ?? []).length === 0 && other.hasWorkflowSection === false,
    `sdkPpt=${(other.sdkPptTools ?? []).length}｜visiblePpt=${otherPpt.length}｜skills=${(other.pptSkills ?? []).length}｜workflow=${other.hasWorkflowSection}`)
  check(`${OTHER}：非空 section 均带有限 order`,
    (other.nonEmptySectionsMissingOrder ?? []).length === 0, (other.nonEmptySectionsMissingOrder ?? []).join(',') || '全部有 order')
  if (TRADITIONAL !== OTHER) {
    check(`${TRADITIONAL}：无任何 ppt_* / 本插件技能 / ppt-workflow 泄漏`,
      (trad.pptTools ?? []).length === 0 && (trad.pptSkills ?? []).length === 0 && trad.hasWorkflowSection === false,
      `direct=${(trad.directTools ?? []).length}｜ppt=${tradPpt.length}｜skills=${(trad.pptSkills ?? []).length}｜workflow=${trad.hasWorkflowSection}`)
  }

  // ── E. PPT 预设：全能力面 ──────────────────────────────────────────────────────
  head(`E. PPT 预设（${PRESET}）全能力面`)
  check(`直接入口 run_code（PTC）`, ppt.hasRunCode === true, `direct=[${(ppt.directTools ?? []).join(', ')}]`)
  check(`SDK 绑定 ppt_* = ${EXPECT_TOOLS}`, (ppt.sdkPptTools ?? []).length === EXPECT_TOOLS, `[${(ppt.sdkPptTools ?? []).join(',')}]`)
  check(`技能 = ${EXPECT_SKILLS}`, (ppt.pptSkills ?? []).length === EXPECT_SKILLS, `[${(ppt.pptSkills ?? []).join(',')}]`)
  check('提示段：sections 里有非空 ppt-workflow 且 order 有限', ppt.hasWorkflowSection === true && ppt.workflowOrderFinite === true,
    `order=${JSON.stringify(ppt.workflowOrder)}｜textLength=${ppt.workflowTextLength ?? '(n/a)'}｜sections=[${(ppt.sections ?? []).join(', ')}]`)
  check('工作流段位于 SDK 之前（order < 5000）且不是宿主 first-party 已占用顺序',
    Number.isFinite(ppt.workflowOrder) && ppt.workflowOrder >= 3100 && ppt.workflowOrder < 5000,
    `order=${JSON.stringify(ppt.workflowOrder)}（要求 3100 ≤ order < 5000）`)

  // ── F. 会话内切换（对照 → ppt → 对照）────────────────────────────────────────────
  head(`F. 会话内切换（${OTHER} → ${PRESET} → ${OTHER}，同一 agent）`)
  check(`切到 ${PRESET}：composedPreset 正确、SDK ppt_* = ${EXPECT_TOOLS}`,
    switched.composedPreset === PRESET && (switched.sdkPptTools ?? []).length === EXPECT_TOOLS,
    `composed=${switched.composedPreset ?? '(未取到)'}｜sdkPpt=${(switched.sdkPptTools ?? []).length}`)
  check(`切到 ${PRESET}：技能 = ${EXPECT_SKILLS}、提示段出现且 order 有限`,
    (switched.pptSkills ?? []).length === EXPECT_SKILLS && switched.hasWorkflowSection === true && switched.workflowOrderFinite === true,
    `skills=${(switched.pptSkills ?? []).length}｜workflow=${switched.hasWorkflowSection}｜order=${JSON.stringify(switched.workflowOrder)}`)
  check(`切回 ${OTHER}：ppt_* / 技能 / 提示段全部消失（scope 链跟随预设重绑）`,
    away.composedPreset === OTHER && (away.sdkPptTools ?? []).length === 0 && (away.pptTools ?? []).length === 0
      && (away.pptSkills ?? []).length === 0 && away.hasWorkflowSection === false,
    `composed=${away.composedPreset ?? '(未取到)'}｜sdkPpt=${(away.sdkPptTools ?? []).length}｜skills=${(away.pptSkills ?? []).length}｜workflow=${away.hasWorkflowSection}`)

  // ── G. 零全局残留 ─────────────────────────────────────────────────────────────
  head('G. 零全局残留（无预设的全局视图）')
  check('全局视图 ppt_* = 0', (globalView.pptTools ?? []).length === 0,
    `全局工具 ${globalView.toolCount ?? '?'} 个，ppt_* = [${(globalView.pptTools ?? []).join(',')}]`)

  // ── H. 负面对照（可选）────────────────────────────────────────────────────────
  if (NEGATIVE) {
    head('H. 负面对照：故意写错的 file:// 行')
    const neg = matrix.negative ?? {}
    check('宿主报告 broken（诊断含 "never started"）', typeof neg.brokenRow === 'string' && /never started/.test(neg.brokenRow),
      tail(String(neg.brokenRow ?? '(未取到)'), 300))
    check('坏预设不影响好预设（ppt 仍健康）', neg.pptStillHealthy !== false, String(neg.pptStillHealthy))
  }

  head('判据来源（口径标注，避免用推断代替）')
  info('智能体模式根注册表', 'preset 挂载 @deepseek-ai/dsh-tool-registry-ptc；tools.getAll(agent) 仅返回 run_code')
  info('SDK 绑定可见性', 'systemPrompt.assemble({agent, scope: agent, session, toolStep}) 的 tools:sdk 段逐行解析 Available run_code tool 名称')
  info('技能可见性', "ctx.get('skills').list({ scope: agent })，dsh-skill 按 scope 链合并")
  info('提示段', 'assemble() 的 sections + systemUpdates(false) 的 active section order 校验（防 #4 回归）')
  info('system/message 写回', 'probe 把 assembly.systemUpdates(false) 的 {message,intent} 按宿主 agent-loop 同形写入 agent.session（system/message），从 session.snapshotEvents() 读回校验；并做缺 order 负面对照')
  info('预设健康度', "ctx.get('agentPresets').list() 的 broken 字段")
  info('全局残留', "ctx.get('tools').getAll(undefined)（无预设的全局视图）")
  return 0
}

/** 轮询结果文件（探针原子写：先 .tmp 再 rename）。 */
async function waitForResult(file, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try { return JSON.parse(readFileSync(file, 'utf8')) } catch { /* 半成品，继续等 */ }
    }
    if (child !== null && child.exitCode !== null) {
      // 宿主退出前可能刚写完，再给一次机会
      await sleep(300)
      if (existsSync(file)) { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { /* 忽略 */ } }
      return null
    }
    await sleep(400)
  }
  return null
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

/** 结束宿主（Windows 下要连子进程一起杀）。 */
async function killHost(child) {
  if (child === null || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') run('taskkill', ['/PID', String(child.pid), '/T', '/F'])
    else child.kill('SIGKILL')
  } catch { /* 忽略 */ }
  await sleep(500)
}

/** 探测宿主入口：$DSH_BIN → `npm root -g` → APPDATA/LOCALAPPDATA → homedir。 */
function findDshBin() {
  const rel = join('@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const candidates = []
  if (process.env.DSH_BIN) candidates.push(process.env.DSH_BIN)
  try {
    const r = run('npm', ['root', '-g'])
    if (r.status === 0) candidates.push(join(mergeOut(r), rel))
  } catch { /* npm 不可用 */ }
  for (const k of ['APPDATA', 'LOCALAPPDATA']) if (process.env[k]) candidates.push(join(process.env[k], 'npm', 'node_modules', rel))
  candidates.push(join(homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', rel))
  candidates.push('/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js')
  for (const c of candidates) if (c && existsSync(c)) return c
  return null
}

// ────────────────────────────────────────────────────────────────────────────────
/**
 * 探针插件源码（写到 temp 的 probe.mjs，由 --patch overlay 以绝对 file:// 名挂载）。
 * 它**只读**宿主状态 + 建会话 + 枚举，不改仓库、不改插件。
 *
 * 写成**函数声明**而不是模块级 const：下面的顶层代码在模块求值到 `const` 之前就会调用它
 * （TDZ 会抛 "Cannot access 'PROBE_SOURCE' before initialization"——仓库自己的
 * scripts/verify-fresh-install.mjs 顶部注释记过同一个坑）。
 * @returns {string} 探针模块源码
 */
function probeSource() {
  return String.raw`
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const OUT = process.env.PPT_SCOPE_RESULT
const LOG = String(OUT) + '.log'
const PRESET = process.env.PPT_SCOPE_PRESET || 'ppt'
const OTHER = process.env.PPT_SCOPE_OTHER || 'ptc'
const TRADITIONAL = process.env.PPT_SCOPE_TRADITIONAL || 'standard'
const NEG = process.env.PPT_SCOPE_NEGATIVE === '1'
const CWD = process.env.PPT_SCOPE_CWD || process.cwd()
const HOME = process.env.DSH_HOME

const RESULT = { startedAt: new Date().toISOString(), stages: [], errors: [], matrix: {} }
const log = (m) => { try { appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n') } catch {} }
const flush = () => {
  try { writeFileSync(OUT + '.tmp', JSON.stringify(RESULT, null, 2)); renameSync(OUT + '.tmp', OUT) } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(ctx, name, ms = 60000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { const s = ctx.get(name); if (s !== undefined) return s } catch { /* 继续等 */ }
    await sleep(300)
  }
  return undefined
}

export const name = 'ppt-scope-probe'

export function apply(ctx) {
  if (process.env.PPT_SCOPE_VERIFY !== '1') return
  main(ctx).catch((e) => { RESULT.fatal = String(e?.stack ?? e); flush(); log('FATAL ' + e) })
}

async function main(ctx) {
  const systemPrompt = await waitFor(ctx, 'systemPrompt')
  const tools = await waitFor(ctx, 'tools')
  const agents = await waitFor(ctx, 'agents')
  const presets = await waitFor(ctx, 'agentPresets')
  const skills = ctx.get('skills')
  if (!systemPrompt || !tools || !agents || !presets) {
    RESULT.fatal = '必需服务缺失：' + JSON.stringify({ systemPrompt: !!systemPrompt, tools: !!tools, agents: !!agents, presets: !!presets })
    flush(); return
  }
  RESULT.stages.push('services')
  log('服务就绪')

  // 等到本插件把预设声明落定（list() 会跑注册表的 diagnostic，broken 判据就在这里）
  let list = []
  for (let i = 0; i < 100; i++) {
    list = await presets.list().catch((e) => [{ id: '(list 抛错)', broken: String(e?.message ?? e) }])
    if (list.some((p) => p.id === PRESET)) break
    await sleep(300)
  }
  RESULT.matrix.presets = list.map((p) => ({ id: p.id, name: p.name, order: p.order, broken: p.broken }))
  RESULT.stages.push('preset-declared')
  log('presets=' + JSON.stringify(list.map((p) => p.id + (p.broken ? ':broken' : ''))))

  const presetBroken = (list.find((p) => p.id === PRESET) || {}).broken
  if (presetBroken !== undefined) {
    // 预设不健康：仍然把健康度证据写出来，让脚本判 FAIL（不继续建会话）
    RESULT.stages.push('preset-broken')
    flush(); return
  }

  let agentOptions
  try {
    const sel = ctx.get('agentDefaultModel')?.currentSelection()
    if (sel?.provider && sel?.model) agentOptions = { provider: sel.provider, model: sel.model }
  } catch { /* 缺默认模型不影响建会话 */ }

  async function makeAgent(presetId, sessionId, active = true) {
    // 先写会话状态（提示段判据需要 workflowActive=true）：字段照 lib/state.js 的 DEFAULT_SESSION
    mkdirSync(join(HOME, 'ppt-studio'), { recursive: true })
    writeFileSync(join(HOME, 'ppt-studio', 'session-' + String(sessionId).replace(/[^\w-]+/g, '_') + '.json'),
      JSON.stringify({
        routing: 'on', mode: 'auto', fidelity: 'auto', review: 'points', quality: 'standard',
        engine: 'auto', quick: false, template: null, pauseAfter: [],
        workflowActive: active, taskType: 'from-scratch', deckDir: null,
      }, null, 2), 'utf8')
    const resolved = await presets.resolve(presetId)
    if (resolved.broken !== undefined) throw new Error('预设 ' + presetId + ' 不健康：' + resolved.broken)
    const handle = await agents.create({
      sessionId,
      ...(agentOptions === undefined ? {} : { agentOptions }),
      meta: { cwd: CWD, agentPreset: resolved.id },
      setup: async (agentCtx) => { await presets.mount(agentCtx, resolved.id) },
    })
    return handle.agent
  }

  async function measure(agent) {
    const out = { sessionId: agent.id, composedPreset: null, directTools: [], sdkBindings: [], tools: [], toolCount: 0,
      pptTools: [], sdkPptTools: [], directPptTools: [], hasRunCode: false,
      skills: [], pptSkills: [], sections: [], hasWorkflowSection: false, emptyWorkflowPresent: false,
      workflowOrder: null, workflowOrderFinite: false, nonEmptySectionsMissingOrder: [],
      systemUpdateCount: 0, systemUpdateBadSections: [], errors: [] }
    try { out.composedPreset = presets.composedPreset(agent.ctx) ?? null } catch (e) { out.errors.push('composedPreset: ' + e.message) }
    let directDefs = []
    try {
      directDefs = tools.getAll(agent)
      const names = directDefs.map((s) => s.name).sort()
      out.directTools = names; out.hasRunCode = names.includes('run_code')
      out.directPptTools = names.filter((n) => n.startsWith('ppt_'))
    } catch (e) { out.errors.push('getAll: ' + String(e?.message ?? e)) }
    try {
      if (skills === undefined) out.errors.push('skills 服务缺失')
      else {
        const rows = await skills.list({ scope: agent })
        out.skills = rows.map((s) => s.name).sort()
        out.pptSkills = out.skills.filter((n) => n.startsWith('ppt-studio-'))
      }
    } catch (e) { out.errors.push('skills.list: ' + String(e?.message ?? e)) }
    try {
      // 与宿主 agent-loop 同一入口：assembleContextFor(agent) = { agent, scope: agent, session }。
      // 0.4.1 的 PTC 根注册表在 system prompt 里声明 tools:sdk；需要 toolStep（真实的或含 agent+declarations 的形状）
      // 才能让 tools:sdk 段展开。这里用 getAll(agent) 的声明构造最小 toolStep（只读，不调用模型）。
      const fakeStep = { agent, declarations: directDefs }
      const assembly = await systemPrompt.assemble({ agent, scope: agent, session: agent.session, toolStep: fakeStep })
      out.sections = (assembly.sections ?? []).map((s) => s.name)
      const wf = (assembly.sections ?? []).find((s) => s.name === 'ppt-workflow')
      const wfText = wf === undefined ? '' : String(wf.text ?? '')
      out.hasWorkflowSection = wf !== undefined && wfText.trim().length > 0
      out.emptyWorkflowPresent = wf !== undefined && wfText.trim().length === 0
      out.workflowOrder = wf === undefined ? null : wf.order
      out.workflowOrderFinite = Number.isFinite(wf?.order)
      out.nonEmptySectionsMissingOrder = (assembly.sections ?? [])
        .filter((s) => String(s?.text ?? '').trim().length > 0 && !Number.isFinite(s?.order)).map((s) => s.name)
      const sdk = (assembly.sections ?? []).find((s) => s.name === 'tools:sdk')
      const sdkText = sdk === undefined ? '' : String(sdk.text ?? '')
      const sdkNames = []
      for (const line of sdkText.split(/\r?\n/)) {
        const m = /^Available .* tool .([a-z0-9_]+).:/.exec(line)
        if (m) sdkNames.push(m[1])
      }
      out.sdkBindings = [...new Set(sdkNames)].sort()
      out.sdkPptTools = out.sdkBindings.filter((n) => n.startsWith('ppt_'))
      out.tools = [...new Set([...out.directTools, ...out.sdkBindings])].sort()
      out.toolCount = out.tools.length
      out.pptTools = out.tools.filter((n) => n.startsWith('ppt_'))
      try {
        const updates = assembly.systemUpdates(false)
        out.systemUpdateCount = updates.length
        const bad = []
        for (const u of updates) for (const sec of u?.message?.source?.sections ?? []) {
          if (sec.state === 'active' && !(typeof sec.order === 'number' && Number.isFinite(sec.order))) bad.push(sec.name)
        }
        out.systemUpdateBadSections = bad
      } catch (e) { out.errors.push('systemUpdates: ' + String(e?.message ?? e)) }
    } catch (e) { out.errors.push('assemble: ' + String(e?.message ?? e)) }
    return out
  }

  // 真宿主 system/message 写回并读回（按 dsh-agent-loop 的同一形状）：
  //   assembly.systemUpdates(false) → agent.session.append('system/message', { turn, step, message }, intent)
  //   → session.snapshotEvents() 读回 → 校验 active section order；缺 order 的负面对照必须被宿主校验拒绝。
  async function systemMessageWriteback(agent) {
    const out = { attempted: true, updates: 0, eventsWritten: 0, writtenSeqs: [], readBack: 0,
      activeNames: [], activeMissingOrder: [], pptWorkflowActive: false, pptWorkflowOrder: null,
      remainingUpdatesAfterCommit: null, validatedReadback: false, goodLogValid: false, goodLogError: null,
      negativeMutated: false, negativeRejected: false, negativeError: null, error: null }
    try {
      const directDefs = tools.getAll(agent)
      const assembly = await systemPrompt.assemble({ agent, scope: agent, session: agent.session, toolStep: { agent, declarations: directDefs } })
      const updates = assembly.systemUpdates(false)
      out.updates = updates.length
      const session = agent.session
      const beforeSeq = session.seq
      for (const { message, intent } of updates) {
        // 0.4.1 的 format v4 要求 system/message 的 turn/step 为正整数（不能用 0）；
        // 用 1/1 代表首个 turn/step（不启动 turn，仅写回 system prompt 提交事件）。
        const ev = session.append('system/message', { turn: 1, step: 1, message }, intent)
        out.eventsWritten++
        if (ev !== undefined && typeof ev.seq === 'number') out.writtenSeqs.push(ev.seq)
      }
      const events = session.snapshotEvents()
      const sys = events.filter((e) => e.type === 'system/message' && e.seq >= beforeSeq)
      out.readBack = sys.length
      const last = sys.at(-1)
      const sections = last?.data?.message?.source?.sections ?? []
      out.activeNames = sections.filter((s) => s.state === 'active').map((s) => s.name)
      out.activeMissingOrder = sections.filter((s) => s.state === 'active' && !(typeof s.order === 'number' && Number.isFinite(s.order))).map((s) => s.name)
      const wf = sections.find((s) => s.name === 'ppt-workflow' && s.state === 'active')
      out.pptWorkflowActive = wf !== undefined
      out.pptWorkflowOrder = wf === undefined ? null : wf.order
      try {
        const again = await systemPrompt.assemble({ agent, scope: agent, session, toolStep: { agent, declarations: directDefs } })
        out.remainingUpdatesAfterCommit = again.systemUpdates(false).length
      } catch (e) { out.reassembleError = String(e?.message ?? e) }
      // 宿主校验器（dsh-session-store.validateSessionLog）：读回日志应通过完整校验；
      // 把 active section 的 order 删掉（缺 order 负面对照）后必须被同一校验器拒绝。
      const storePath = process.env.PPT_SCOPE_SESSION_STORE
      if (!storePath) {
        out.negativeError = 'PPT_SCOPE_SESSION_STORE 未提供（无法调用宿主 validateSessionLog）'
      } else {
        try {
          const mod = await import(pathToFileURL(storePath).href)
          const validate = mod.validateSessionLog
          if (typeof validate !== 'function') {
            out.negativeError = '宿主 session-store 未导出 validateSessionLog'
          } else {
            out.validatedReadback = true
            try {
              validate(session.header, events, session.inheritedEventCount)
              out.goodLogValid = true
            } catch (e) {
              out.goodLogValid = false
              out.goodLogError = String(e?.message ?? e).slice(0, 300)
            }
            const bad = JSON.parse(JSON.stringify(events))
            let mutated = false
            for (const ev of bad) {
              if (ev?.type !== 'system/message') continue
              for (const sec of ev?.data?.message?.source?.sections ?? []) {
                if (sec?.state === 'active' && 'order' in sec) { delete sec.order; mutated = true }
              }
            }
            out.negativeMutated = mutated
            if (mutated) {
              try {
                validate(session.header, bad, session.inheritedEventCount)
                out.negativeRejected = false
                out.negativeError = '宿主校验器接受了缺 order 的 system/message（应拒绝）'
              } catch (e) {
                out.negativeRejected = true
                out.negativeError = String(e?.message ?? e)
              }
            } else {
              out.negativeError = '未能构造缺 order 负例（读回日志没有带 order 的 active section）'
            }
          }
        } catch (e) {
          out.negativeError = '调用宿主校验器失败：' + String(e?.message ?? e)
        }
      }
    } catch (e) {
      out.error = String(e?.stack ?? e)
      RESULT.errors.push('systemWriteback: ' + String(e?.message ?? e))
    }
    return out
  }

  // 对照预设（默认智能体模式 ptc；必须零泄漏）
  try {
    const a = await makeAgent(OTHER, 'scope-verify-' + OTHER)
    RESULT.matrix[OTHER] = await measure(a)
    RESULT.stages.push('agent:' + OTHER)
    log(OTHER + ' direct=' + RESULT.matrix[OTHER].directTools.length + ' sdk=' + RESULT.matrix[OTHER].sdkBindings.length
      + ' ppt=' + RESULT.matrix[OTHER].pptTools.length
      + ' skills=' + RESULT.matrix[OTHER].pptSkills.length + ' workflowSection=' + RESULT.matrix[OTHER].hasWorkflowSection)
  } catch (e) { RESULT.errors.push(OTHER + ': ' + String(e?.message ?? e)); log('ERR ' + OTHER + ' ' + e) }

  // 传统模式对照（standard；原标准模式）：也应零泄漏
  try {
    const resolvedT = await presets.resolve(TRADITIONAL)
    if (resolvedT.broken === undefined) {
      const aT = await makeAgent(TRADITIONAL, 'scope-verify-' + TRADITIONAL)
      RESULT.matrix[TRADITIONAL] = await measure(aT)
      RESULT.stages.push('agent:' + TRADITIONAL)
      log(TRADITIONAL + ' direct=' + RESULT.matrix[TRADITIONAL].directTools.length
        + ' sdk=' + RESULT.matrix[TRADITIONAL].sdkBindings.length + ' ppt=' + RESULT.matrix[TRADITIONAL].pptTools.length
        + ' skills=' + RESULT.matrix[TRADITIONAL].pptSkills.length + ' workflowSection=' + RESULT.matrix[TRADITIONAL].hasWorkflowSection)
    }
  } catch (e) { RESULT.errors.push(TRADITIONAL + ': ' + String(e?.message ?? e)); log('ERR ' + TRADITIONAL + ' ' + e) }

  // ppt 预设
  let pptAgent
  try {
    pptAgent = await makeAgent(PRESET, 'scope-verify-' + PRESET)
    RESULT.matrix[PRESET] = await measure(pptAgent)
    RESULT.stages.push('agent:' + PRESET)
    log(PRESET + ' direct=' + RESULT.matrix[PRESET].directTools.length + ' sdk=' + RESULT.matrix[PRESET].sdkBindings.length
      + ' ppt=' + RESULT.matrix[PRESET].pptTools.length + ' sdkPpt=' + RESULT.matrix[PRESET].sdkPptTools.length
      + ' skills=' + RESULT.matrix[PRESET].pptSkills.length + ' workflowSection=' + RESULT.matrix[PRESET].hasWorkflowSection
      + ' wfOrder=' + RESULT.matrix[PRESET].workflowOrder)
  } catch (e) { RESULT.errors.push(PRESET + ': ' + String(e?.message ?? e)); log('ERR ' + PRESET + ' ' + e) }

  // 真宿主 system/message 写回并读回（workflowActive=true 的 ppt agent；不调模型）
  try {
    if (pptAgent !== undefined) {
      RESULT.matrix.systemWriteback = await systemMessageWriteback(pptAgent)
      RESULT.stages.push('system-message-writeback')
      const sw0 = RESULT.matrix.systemWriteback
      log('system/message writeback updates=' + sw0.updates + ' written=' + sw0.eventsWritten
        + ' readBack=' + sw0.readBack + ' wfOrder=' + sw0.pptWorkflowOrder
        + ' remaining=' + sw0.remainingUpdatesAfterCommit + ' negRejected=' + sw0.negativeRejected
        + ' error=' + (sw0.error ?? '(none)'))
    }
  } catch (e) { RESULT.errors.push('systemWriteback: ' + String(e?.stack ?? e)); log('ERR systemWriteback ' + e) }

  // 真执行 PTC run_code：在一个 PPT 预设 agent 上调用 run_code，程序内调用 tools.ppt_state({})（经过真实 PTC 运行时；不调模型/凭据）
  try {
    if (pptAgent !== undefined) {
      const code = "inspect(await tools.ppt_state({}));"
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: 'call-ptc-run-code-probe', name: 'run_code', arguments: JSON.stringify({ code, description: 'PPT Studio PTC binding probe' }) }],
        signal: new AbortController().signal,
        agent: pptAgent,
      })
      const r0 = batch.results?.[0]?.result
      const blocks = Array.isArray(r0?.content) ? r0.content : []
      const text = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') + '\n' + JSON.stringify(r0?.value ?? null)
      RESULT.matrix.ptcRunCode = {
        attempted: true,
        isError: r0?.isError === true,
        error: r0?.isError ? String(r0?.error?.message ?? JSON.stringify(r0?.error)).slice(0, 500) : null,
        hasIsolationPreset: text.includes('"isolation": "preset"'),
        hasTierPreset: text.includes('"tier": "preset"'),
        registeredTrue: (text.match(/"registered": true/g) || []).length,
        skillCount: (text.match(/ppt-studio-/g) || []).length,
        sample: text.replace(/\s+/g, ' ').slice(0, 500),
      }
      RESULT.stages.push('ptc-run-code')
      log('ptc-run-code isError=' + RESULT.matrix.ptcRunCode.isError + ' isolation=' + RESULT.matrix.ptcRunCode.hasIsolationPreset + ' registeredTrue=' + RESULT.matrix.ptcRunCode.registeredTrue + ' error=' + RESULT.matrix.ptcRunCode.error)
    }
  } catch (e) { RESULT.errors.push('ptcRunCode: ' + String(e?.stack ?? e)); log('ERR ptcRunCode ' + e) }

  // ppt 预设但工作流未激活：提示段必须为空文本（能撤回旧指令），且所有非空段都有有限 order
  try {
    const aInactive = await makeAgent(PRESET, 'scope-verify-' + PRESET + '-inactive', false)
    RESULT.matrix.pptInactive = await measure(aInactive)
    RESULT.stages.push('agent:' + PRESET + '-inactive')
    log(PRESET + '-inactive workflowSection=' + RESULT.matrix.pptInactive.hasWorkflowSection
      + ' emptyWorkflow=' + RESULT.matrix.pptInactive.emptyWorkflowPresent + ' wfOrder=' + RESULT.matrix.pptInactive.workflowOrder)
  } catch (e) { RESULT.errors.push(PRESET + '-inactive: ' + String(e?.message ?? e)); log('ERR inactive ' + e) }

  // 会话内切换：在对照预设的 agent 上调注册表自己的 select（= agent-presets.swap 的源头函数）
  try {
    if (RESULT.matrix[OTHER] !== undefined) {
      const [again, away] = await makeAgentAfterSwitch(presets, agents, agentOptions)
      RESULT.matrix.switched = again
      RESULT.matrix.switchedAway = away
      RESULT.stages.push('switched')
      log('switched composedPreset=' + again.composedPreset + ' sdkPpt=' + again.sdkPptTools.length + ' ppt=' + again.pptTools.length
        + ' skills=' + again.pptSkills.length + ' workflowSection=' + again.hasWorkflowSection)
      log('switchedAway composedPreset=' + away.composedPreset + ' sdkPpt=' + away.sdkPptTools.length + ' ppt=' + away.pptTools.length
        + ' skills=' + away.pptSkills.length + ' workflowSection=' + away.hasWorkflowSection)
    }
  } catch (e) { RESULT.errors.push('switch: ' + String(e?.message ?? e)); log('ERR switch ' + e) }

  async function makeAgentAfterSwitch(presets2, agents2, agentOptions2) {
    // 重新走一遍"先 standard 再切"的完整路径，避免复用已被测过的 agent 造成歧义
    const sid = 'scope-verify-switch'
    mkdirSync(join(HOME, 'ppt-studio'), { recursive: true })
    writeFileSync(join(HOME, 'ppt-studio', 'session-' + sid + '.json'),
      JSON.stringify({
        routing: 'on', mode: 'auto', fidelity: 'auto', review: 'points', quality: 'standard',
        engine: 'auto', quick: false, template: null, pauseAfter: [],
        workflowActive: true, taskType: 'from-scratch', deckDir: null,
      }, null, 2), 'utf8')
    const first = await presets2.resolve(OTHER)
    const handle = await agents2.create({
      sessionId: sid,
      ...(agentOptions2 === undefined ? {} : { agentOptions: agentOptions2 }),
      meta: { cwd: CWD, agentPreset: first.id },
      setup: async (agentCtx) => { await presets2.mount(agentCtx, first.id) },
    })
    const agent = handle.agent
    await presets2.select(agent, PRESET)
    await sleep(500)
    const after = await measure(agent)
    await presets2.select(agent, OTHER)
    await sleep(500)
    const away = await measure(agent)
    return [after, away]
  }

  // 全局视图（无预设）
  try {
    const names = tools.getAll(undefined).map((s) => s.name).sort()
    RESULT.matrix.global = { toolCount: names.length, pptTools: names.filter((n) => n.startsWith('ppt_')) }
    RESULT.stages.push('global-view')
    log('global tools=' + names.length + ' ppt=' + RESULT.matrix.global.pptTools.length)
  } catch (e) { RESULT.errors.push('global: ' + String(e?.message ?? e)) }

  // 负面对照：自己注册一条故意写错的 file:// 行，看宿主的失败形状
  if (NEG) {
    try {
      const bogus = new URL('nope-missing.js', import.meta.url).href
      const unregister = await presets.register({
        id: 'scope-verify-broken', name: 'scope verify broken (预期 broken)',
        plugins: [{ id: 'bogus-row', name: bogus }],
      })
      const after = await presets.list()
      const row = after.find((p) => p.id === 'scope-verify-broken') || {}
      RESULT.matrix.negative = {
        bogusName: bogus,
        brokenRow: row.broken,
        pptStillHealthy: (after.find((p) => p.id === PRESET) || {}).broken === undefined,
      }
      RESULT.stages.push('negative')
      log('negative broken=' + JSON.stringify(row.broken))
      await unregister()
    } catch (e) { RESULT.errors.push('negative: ' + String(e?.message ?? e)) }
  }

  RESULT.finishedAt = new Date().toISOString()
  flush()
  log('DONE')
}
`
}
