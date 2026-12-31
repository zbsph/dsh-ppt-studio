/**
 * verify-security.mjs —— §7.7 安全/健壮性回归（只读外部依赖；DSH_HOME 全程隔离到临时目录）
 * 覆盖：模板 trash/pages 越界/symlink/media 子目录；/ppt --dir 拒绝且不写 state；
 * 预览随机 token/方法/CSP/点文件/symlink/并发/LRU；装配竞态（autoPreset=false、3s 迟到、
 * registerFaces 失败、卸载 pending）；原子写/并发 update/ppt_state.set；
 * shotOne 清理；probeOfficeSkills scope；previewOrigin HTTPS/IPv6。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { existsSync, lstatSync, readdirSync, symlinkSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const root = resolve(join(dirname(fileURLToPath(import.meta.url)), '..'))
const tmpRoot = await mkdtemp(join(tmpdir(), 'ppt-sec-verify-'))
process.env.DSH_HOME = join(tmpRoot, 'home')
const homeDir = process.env.DSH_HOME
const userTpl = join(homeDir, 'ppt-studio', 'templates')
const png = await readFile(join(root, 'templates', 'academic-white', 'preview.png'))

let pass = 0
let fail = 0
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('✓ ' + name + (detail ? '  [' + detail + ']' : '')) }
  else { fail++; console.error('✗ ' + name + (detail ? '  [' + detail + ']' : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function throwsWith(fn, re) {
  try { fn(); return false } catch (e) { return re.test(String(e && e.message ? e.message : e)) }
}
async function rejectsWith(fn, re) {
  try { await fn(); return false } catch (e) { return re.test(String(e && e.message ? e.message : e)) }
}

const stateMod = await import('../lib/state.js')
const tplMod = await import('../lib/templates.js')
const cmdMod = await import('../lib/commands.js')
const previewMod = await import('../lib/preview-server.js')
const toolsMod = await import('../lib/tools.js')
const indexMod = await import('../lib/index.js')
const presetMod = await import('../lib/preset-delivery.js')
const capMod = await import('../lib/capabilities.js')

// ── helpers ─────────────────────────────────────────────────────────────────
async function writeDeck(dir) {
  await mkdir(join(dir, 'pages'), { recursive: true })
  await writeFile(join(dir, 'deck.yaml'), [
    'version: 1', 'title: sec-deck', 'size: [960, 540]',
    'theme:', '  colors:', '    primary: "#2563EB"', '  textStyles:', '    b:', '      fontSize: 14',
    'pages:', '  - pages/01.yaml', '',
  ].join('\n'))
  await writeFile(join(dir, 'pages', '01.yaml'), [
    'pageType: content', 'elements:',
    '  - elementId: t1', '    elementType: text', '    bounds: [40, 40, 400, 60]',
    '    content: {text: "hello", style: "$b", color: "$primary"}', '',
  ].join('\n'))
  return dir
}
async function writeTemplateAt(dir, id, pages = ['pages/_cover.yaml']) {
  await mkdir(join(dir, 'pages'), { recursive: true })
  await writeFile(join(dir, 'template.yaml'), ['id: ' + id, 'name: ' + id, 'pages:', ...pages.map((p) => '  - ' + JSON.stringify(p)), ''].join('\n'))
  await writeFile(join(dir, 'deck.yaml'), [
    'version: 1', 'title: ' + id, 'size: [960, 540]',
    'theme:', '  colors:', '    primary: "#2563EB"',
    'pages:', '  - pages/_cover.yaml', '',
  ].join('\n'))
  await writeFile(join(dir, 'pages', '_cover.yaml'), 'pageType: cover\nelements: []\n')
  return dir
}

// ══ 1. 模板：trash / pages 越界 / symlink / media 子目录 / bundled styleaudit 只读 ══
{
  const trashId = 'sec-trash-tpl'
  await writeTemplateAt(join(userTpl, trashId), trashId)
  const rem = await tplMod.removeTemplate(trashId)
  ok('模板软删除：移入回收站（removed=true + trashDir）且原目录消失',
    rem.removed === true && typeof rem.trashDir === 'string' && existsSync(rem.trashDir) && existsSync(join(rem.trashDir, 'template.yaml')) && !existsSync(join(userTpl, trashId)),
    'trash=' + (rem.trashDir || '').replace(homeDir, '<home>'))
  const afterList = await tplMod.listTemplates()
  ok('模板软删除：回收站不进入 listTemplates', !afterList.some((t) => t.id === trashId))

  const evilId = 'sec-evil-pages'
  await writeTemplateAt(join(userTpl, evilId), evilId, ['../outside.yaml'])
  ok('模板 pages ref 越界（..）被 templateWorkspace 拒绝', await rejectsWith(() => tplMod.templateWorkspace(evilId), /越界|不合法/))
  ok('模板 pages ref 越界（..）被 materializeTemplate 拒绝', await rejectsWith(() => tplMod.materializeTemplate(join(tmpRoot, 'evil-ws'), evilId), /越界|不合法/))
  const absId = 'sec-abs-pages'
  await writeTemplateAt(join(userTpl, absId), absId, [join(tmpRoot, 'outside-abs.yaml')])
  ok('模板 pages ref 绝对路径被拒绝', await rejectsWith(() => tplMod.templateWorkspace(absId), /越界|不合法/))

  const mediaId = 'sec-media-tpl'
  const mDir = await writeTemplateAt(join(userTpl, mediaId), mediaId)
  await mkdir(join(mDir, 'media', 'sub'), { recursive: true })
  await writeFile(join(mDir, 'media', 'sub', 'pic.png'), png)
  const tw = await tplMod.templateWorkspace(mediaId)
  const mat = await tplMod.materializeTemplate(join(tmpRoot, 'ws-media'), mediaId)
  ok('模板 media 子目录：templateWorkspace 递归返回 POSIX 相对路径',
    tw.media.length === 1 && tw.media[0] === 'sub/pic.png', JSON.stringify(tw.media))
  ok('模板 media 子目录：materializeTemplate 递归创建目录并拷贝（EISDIR 修复）',
    mat.mediaCount === 1 && existsSync(join(tmpRoot, 'ws-media', 'media', 'sub', 'pic.png')))

  // symlink / junction 模板目录逃逸
  const outTpl = join(tmpRoot, 'outside-tpl')
  await writeTemplateAt(outTpl, 'outside-tpl')
  const linkName = 'sec-link-tpl'
  const linkPath = join(userTpl, linkName)
  let linked = false
  try {
    symlinkSync(outTpl, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch (e) { console.log('  (skip symlink template: ' + (e && e.message) + ')') }
  if (linked) {
    ok('模板目录 symlink/junction 逃逸被 templateDirOf 拒绝', throwsWith(() => tplMod.templateDirOf(linkName), /符号链接|越界/))
    ok('模板目录 symlink/junction 逃逸被 templateWorkspace 拒绝', await rejectsWith(() => tplMod.templateWorkspace(linkName), /符号链接|越界/))
    await rm(linkPath, { recursive: false, force: true }).catch(() => {})
  }

  // bundled styleaudit 拒绝写入（且不改文件）
  const capturedTools = new Map()
  toolsMod.registerTools({
    effect: (cb) => { const d = cb(); return () => { if (typeof d === 'function') d() } },
    tools: { register: (d) => { capturedTools.set(d.name, d); return () => {} } },
    get: () => undefined,
  })
  const tplYamlPath = join(root, 'templates', 'business-blue', 'template.yaml')
  const beforeHash = createHash('sha256').update(readFileSync(tplYamlPath)).digest('hex')
  const auditOut = await capturedTools.get('ppt_template_styleaudit').execute({ id: 'business-blue', auditYaml: 'palette: ["#fff"]' })
  const afterHash = createHash('sha256').update(readFileSync(tplYamlPath)).digest('hex')
  ok('随包模板 styleaudit 写入被拒绝且文件未变',
    String(auditOut).startsWith('✗ 随包模板只读') && beforeHash === afterHash, String(auditOut).slice(0, 40))

  const toolTrashId = 'sec-tool-trash'
  await writeTemplateAt(join(userTpl, toolTrashId), toolTrashId)
  const delText = await capturedTools.get('ppt_template_remove').execute({ id: toolTrashId })
  ok('ppt_template_remove 响应包含回收站/恢复提示',
    String(delText).includes('回收站') && String(delText).includes('恢复'), String(delText).split('\n')[0])
}

// ══ 2. /ppt --dir：必须是已有 deck 工程；无 deck.yaml 拒绝且绝不写 state.json ══
{
  let cmdDef = null
  cmdMod.registerCommands({ commands: { register: (d) => { cmdDef = d } } })
  const invoke = (rawInput, sid = 'sec-cmd') => cmdDef.handler({ agent: { session: { id: sid } }, rawInput })
  const nonDeck = join(tmpRoot, 'non-deck-dir')
  await mkdir(nonDeck, { recursive: true })
  const r1 = await invoke('quality audit --dir ' + nonDeck)
  ok('/ppt quality --dir 非 deck 目录被拒绝且不创建 state.json',
    r1.kind === 'error' && /缺少 deck\.yaml|目录不存在/.test(r1.text) && !existsSync(join(nonDeck, 'state.json')),
    r1.text)
  const missingDir = join(tmpRoot, 'missing-dir')
  const r2 = await invoke('quality quick --dir ' + missingDir)
  ok('/ppt quality --dir 不存在目录被拒绝且不 mkdir', r2.kind === 'error' && !existsSync(missingDir), r2.text)
  const sess1 = await stateMod.loadSession('sec-cmd')
  ok('/ppt quality --dir 被拒绝时会话状态也未被改写', sess1.quality === 'standard', 'quality=' + sess1.quality)

  const deckDir = await writeDeck(join(tmpRoot, 'cmd-deck'))
  const r3 = await invoke('quality audit --dir ' + deckDir)
  ok('/ppt quality --dir 合法 deck：写入项目 state.json 与会话',
    r3.kind === 'success' && (await stateMod.loadProject(deckDir)).quality === 'audit' && (await stateMod.loadSession('sec-cmd')).quality === 'audit', r3.text)
  const r4 = await invoke('pause-after pages --dir ' + deckDir)
  const r5 = await invoke('pause-after layout --dir ' + deckDir)
  const projAfter = await stateMod.loadProject(deckDir)
  const sessAfter = await stateMod.loadSession('sec-cmd')
  ok('/ppt pause-after --dir 合法 deck：项目/会话 pauseAfter 都是数组且追加',
    r4.kind === 'success' && r5.kind === 'success' && Array.isArray(projAfter.pauseAfter) && projAfter.pauseAfter.join(',') === 'pages,layout' && Array.isArray(sessAfter.pauseAfter) && sessAfter.pauseAfter.join(',') === 'pages,layout',
    JSON.stringify(projAfter.pauseAfter))
  const r6 = await invoke('pause-after outline --dir ' + nonDeck)
  ok('/ppt pause-after --dir 非 deck 目录被拒绝且不写 state.json',
    r6.kind === 'error' && !existsSync(join(nonDeck, 'state.json')), r6.text)

  ok('saveProject(nonDeck) 拒绝且不写 state.json',
    await rejectsWith(() => stateMod.saveProject(nonDeck, { quality: 'audit' }), /缺少 deck\.yaml/) && !existsSync(join(nonDeck, 'state.json')))
  ok('saveProject(missingDir) 拒绝且不 mkdir',
    await rejectsWith(() => stateMod.saveProject(join(tmpRoot, 'never-dir'), {}), /目录不存在/) && !existsSync(join(tmpRoot, 'never-dir')))
}

// ══ 3. 状态原子写/并发更新 + ppt_state.set 白名单 ══
{
  const sid = 'sec-concurrent'
  await Promise.all(Array.from({ length: 20 }, (_, i) => stateMod.updateSession(sid, (s) => { s.n = (s.n || 0) + 1; s['k' + i] = true })))
  const s = await stateMod.loadSession(sid)
  ok('updateSession 并发 20 次：无丢更新（n=20 且 20 个 key 全在）',
    s.n === 20 && Array.from({ length: 20 }, (_, i) => s['k' + i]).every(Boolean), 'n=' + s.n)
  await Promise.all([
    stateMod.updateSession(sid, (x) => { x.a = 1 }),
    stateMod.updateSession(sid, (x) => { x.b = 2 }),
  ])
  const s2 = await stateMod.loadSession(sid)
  ok('updateSession 并发字段更新合并（a/b 都在）', s2.a === 1 && s2.b === 2, 'a=' + s2.a + ' b=' + s2.b)
  const sessionFiles = await readdir(join(homeDir, 'ppt-studio'))
  ok('原子写无残留临时文件', !sessionFiles.some((f) => f.endsWith('.tmp')), sessionFiles.filter((f) => f.endsWith('.tmp')).join(','))

  const deckDir = await writeDeck(join(tmpRoot, 'state-deck'))
  await Promise.all([
    stateMod.updateProject(deckDir, (p) => { p.quality = 'audit' }),
    stateMod.updateProject(deckDir, (p) => { p.taskType = 'edit' }),
  ])
  const p = await stateMod.loadProject(deckDir)
  ok('updateProject 并发更新合并（quality/taskType 都在）', p.quality === 'audit' && p.taskType === 'edit', JSON.stringify({ q: p.quality, t: p.taskType }))

  // ppt_state.set
  let stateTool = null
  indexMod.statusToolFor({
    effect: (cb) => { const d = cb(); return () => { if (typeof d === 'function') d() } },
    tools: { register: (d) => { stateTool = d; return () => {} } },
    get: () => undefined,
  }, 'profile')
  const exec = (set, sid2) => stateTool.execute(set ? { set } : {}, { agent: { session: { id: sid2 } } })
  const badSid = 'sec-set-bad'
  const bad1 = JSON.parse(await exec('pauseAfter=x', badSid))
  ok('ppt_state.set pauseAfter=x 被拒绝且不写盘',
    typeof bad1.error === 'string' && /pauseAfter/.test(bad1.error) && !existsSync(join(homeDir, 'ppt-studio', 'session-' + badSid + '.json')), bad1.error || '')
  const bad2 = JSON.parse(await exec('quick=true nope=1', badSid))
  ok('ppt_state.set 未知 key 被拒绝且整批不写盘（无部分写入）',
    typeof bad2.error === 'string' && /未知状态键/.test(bad2.error) && !existsSync(join(homeDir, 'ppt-studio', 'session-' + badSid + '.json')), bad2.error || '')
  const bad3 = JSON.parse(await exec('template=../../evil', badSid))
  ok('ppt_state.set template 路径穿越被拒绝', typeof bad3.error === 'string' && /template 不合法/.test(bad3.error), bad3.error || '')
  const goodSid = 'sec-set-good'
  const good = JSON.parse(await exec('pauseAfter=pages,layout quick=true mode=strict workflowActive=true template=business-blue', goodSid))
  const gs = await stateMod.loadSession(goodSid)
  ok('ppt_state.set 合法值写入：pauseAfter 保持数组 + 布尔/枚举/模板校验生效',
    !good.error && Array.isArray(gs.pauseAfter) && gs.pauseAfter.join(',') === 'pages,layout' && gs.quick === true && gs.routing === 'auto' && gs.mode === 'strict' && gs.workflowActive === true && gs.template === 'business-blue',
    JSON.stringify({ pauseAfter: gs.pauseAfter, quick: gs.quick, mode: gs.mode, tpl: gs.template }))
  const good2 = JSON.parse(await exec('pauseAfter=none workflowActive=false', goodSid))
  const gs2 = await stateMod.loadSession(goodSid)
  ok('ppt_state.set pauseAfter=none 清空为数组 + workflowActive=false 合法',
    !good2.error && Array.isArray(gs2.pauseAfter) && gs2.pauseAfter.length === 0 && gs2.workflowActive === false,
    JSON.stringify({ pauseAfter: gs2.pauseAfter, wa: gs2.workflowActive }))
}

// ══ 4. 预览：随机 token / 方法 / CSP / 点文件 / symlink / 并发 / LRU ══
{
  const deck = await writeDeck(join(tmpRoot, 'preview-deck'))
  await mkdir(join(deck, 'media', 'sub'), { recursive: true })
  await writeFile(join(deck, 'media', 'sub', 'pic.png'), png)
  const previewRoot = previewMod.previewRoot()
  const pv = await previewMod.buildPreview(deck)
  ok('预览 token 为 32 hex 随机值（非 md5(dir) 前缀）', /^[a-f0-9]{32}$/.test(pv.token) && pv.token !== createHash('md5').update(deck).digest('hex').slice(0, 10), pv.token)
  ok('预览：.meta.json 移出被服务根（previewRoot/<token>.meta.json），根内无 .meta.json',
    existsSync(join(previewRoot, pv.token + '.meta.json')) && !existsSync(join(pv.previewRoot, '.meta.json')))
  ok('预览：media 子目录递归镜像', existsSync(join(pv.previewRoot, 'media', 'sub', 'pic.png')))

  const conc = await Promise.all([previewMod.buildPreview(deck), previewMod.buildPreview(deck)])
  ok('并发 buildPreview 同 deck：串行完成、token 不同、根完整、无 staging 残留',
    conc[0].token !== conc[1].token
    && existsSync(join(conc[0].previewRoot, 'pages', 'deck.html')) && existsSync(join(conc[1].previewRoot, 'pages', 'deck.html'))
    && conc.every((x) => existsSync(join(x.previewRoot, 'media', 'sub', 'pic.png')))
    && !(await readdir(previewRoot)).some((n) => n.startsWith('.staging-')))

  const pf = previewMod.previewFileFor
  ok('previewFileFor 拒绝点文件（.meta.json）与隐藏段',
    pf(pv.previewRoot, '.meta.json') === null && pf(pv.previewRoot, 'media/.secret') === null)
  ok('previewFileFor 仍放行 a..b.png 这类合法文件名',
    pf(pv.previewRoot, 'media/a..b.png') !== null)
  const secretDir = join(tmpRoot, 'outside-secret')
  await mkdir(secretDir, { recursive: true })
  await writeFile(join(secretDir, 'secret.txt'), 'TOP-SECRET')
  const linkDir = join(pv.previewRoot, 'media', 'linkdir')
  let linkMade = false
  try { symlinkSync(secretDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir'); linkMade = true } catch (e) { console.log('  (skip preview symlink: ' + (e && e.message) + ')') }
  if (linkMade) {
    ok('previewFileFor 拒绝指向预览根外的 symlink/junction',
      pf(pv.previewRoot, 'media/linkdir/secret.txt') === null)
  }

  // 路由 handler：方法/CSP/点文件/旧 token/symlink
  let route = null
  const ws = {
    prefixes: new Map(),
    register: (r) => { ws.prefixes.set(r.path, r); route = r; return () => ws.prefixes.delete(r.path) },
  }
  const disposeRoute = previewMod.registerPreviewRoute({
    get: (k) => (k === 'webServer' ? ws : undefined),
    effect: (cb) => { const d = cb(); return () => { if (typeof d === 'function') d() } },
  })
  const call = async (method, url) => {
    const res = {
      status: 0, headers: {}, body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers || {} },
      end(body) { if (body !== undefined && body !== null) this.body = Buffer.isBuffer(body) ? body.toString('utf8') : String(body) },
    }
    await route.handler({ method, url }, res)
    return res
  }
  const getPage = await call('GET', '/ppt-preview/' + pv.token + '/pages/deck.html')
  ok('预览 GET：200 + text/html + CSP/nosniff/Referrer-Policy 安全头',
    getPage.status === 200 && /text\/html/.test(getPage.headers['Content-Type'] || '')
    && getPage.headers['X-Content-Type-Options'] === 'nosniff'
    && typeof getPage.headers['Referrer-Policy'] === 'string'
    && typeof getPage.headers['Content-Security-Policy'] === 'string'
    && /default-src 'none'/.test(getPage.headers['Content-Security-Policy'])
    && getPage.body.includes('<html'), getPage.status + ' csp=' + String(getPage.headers['Content-Security-Policy'] || '').slice(0, 40))
  const headPage = await call('HEAD', '/ppt-preview/' + pv.token + '/pages/deck.html')
  ok('预览 HEAD：200 且无响应体、保留 Content-Length', headPage.status === 200 && headPage.body === '' && Number(headPage.headers['Content-Length']) > 0, String(headPage.status))
  const postPage = await call('POST', '/ppt-preview/' + pv.token + '/pages/deck.html')
  ok('预览 POST：405 + Allow: GET, HEAD', postPage.status === 405 && postPage.headers.Allow === 'GET, HEAD', String(postPage.status))
  const metaReq = await call('GET', '/ppt-preview/' + pv.token + '/.meta.json')
  ok('预览路由 .meta.json 不可访问（404）', metaReq.status === 404, String(metaReq.status))
  const oldToken = createHash('md5').update(deck).digest('hex').slice(0, 10)
  const oldReq = await call('GET', '/ppt-preview/' + oldToken + '/pages/deck.html')
  ok('预览旧 md5 token 不再可服务（404）', oldReq.status === 404, String(oldReq.status))
  const travReq = await call('GET', '/ppt-preview/' + pv.token + '/%2e%2e/%2e%2e/secret.txt')
  ok('预览路由 .. 穿越（编码）404', travReq.status === 404, String(travReq.status))
  if (linkMade) {
    const linkReq = await call('GET', '/ppt-preview/' + pv.token + '/media/linkdir/secret.txt')
    ok('预览路由 symlink 逃逸文件 404', linkReq.status === 404, String(linkReq.status))
  }
  const mediaReq = await call('GET', '/ppt-preview/' + pv.token + '/media/sub/pic.png')
  ok('预览路由 media 子目录 PNG 200', mediaReq.status === 200 && /image\/png/.test(mediaReq.headers['Content-Type'] || ''), String(mediaReq.status))
  if (typeof disposeRoute === 'function') disposeRoute()
  await sleep(20)

  // LRU：超过上限后最旧根与元数据被清理
  let first = null
  let last = null
  const total = previewMod.PREVIEW_TOKEN_LIMIT + 3
  for (let i = 0; i < total; i++) {
    const x = await previewMod.buildPreview(deck)
    if (i === 0) first = x
    last = x
  }
  ok('预览 LRU：超过上限后最旧 token 根与元数据被清理，最新根仍在',
    !existsSync(first.previewRoot) && !existsSync(join(previewRoot, first.token + '.meta.json')) && existsSync(last.previewRoot) && existsSync(join(previewRoot, last.token + '.meta.json')),
    'limit=' + previewMod.PREVIEW_TOKEN_LIMIT + ' firstExists=' + existsSync(first.previewRoot))
}

// ══ 5. 装配健康竞态 ══
{
  const resetCore = () => { delete globalThis.__pptCoreReg; delete globalThis.__pptScopeApplied }
  const resetStatus = () => presetMod.notePresetStatus({ declared: false, via: '', reason: '尚未装配', rows: 0, selfRow: false, health: 'unknown', isolation: 'unknown', latePresetIgnored: false, facesFailed: null })
  const makeCounts = () => ({ tools: 0, cmds: 0, skills: 0, listeners: 0 })
  const makeCtx = (counts, opts = {}) => {
    const skillsSvc = {
      register: () => { counts.skills++; return () => {} },
      get: async () => undefined,
    }
    const registry = opts.registry
    return {
      tools: { register: () => { if (opts.toolsFail) throw new Error('tools boom'); counts.tools++; return () => {} } },
      commands: { register: () => { if (opts.commandsFail) throw new Error('commands boom'); counts.cmds++ } },
      get(k) {
        if (k === 'skills') return skillsSvc
        if (k === 'agentPresets') return registry
        if (k === 'webServer') return undefined
        return undefined
      },
      inject(deps, fn) {
        if (deps.includes('agentPresets') && registry) fn({ get: (k) => (k === 'agentPresets' ? registry : undefined) })
      },
      on() { counts.listeners++ },
      effect(cb) { const d = cb(); return () => { if (typeof d === 'function') d() } },
      logger: () => ({ info() {}, warn() {} }),
    }
  }

  // 5a. autoPreset=false：立即回落（不等 3s）且原因准确
  {
    resetCore(); resetStatus()
    const counts = makeCounts()
    const t0 = Date.now()
    indexMod.apply(makeCtx(counts), { autoPreset: false, presetIds: ['ppt'] })
    await sleep(50)
    const elapsed = Date.now() - t0
    const st = presetMod.presetDeliveryStatus()
    ok('autoPreset=false：立即回落全局能力面（<1s，不再空等 3s）',
      elapsed < 1000 && counts.tools === 22 && counts.cmds >= 1 && st.isolation === 'profile-fallback',
      'elapsed=' + elapsed + ' tools=' + counts.tools + ' isolation=' + st.isolation)
    ok('autoPreset=false：原因准确包含 autoPreset=false（非“注册表不可见”）',
      /autoPreset=false/.test(String(st.reason)) && !/不可见/.test(String(st.reason)), String(st.reason).slice(0, 80))
  }

  // 5b. registerFaces 失败：不得发布 preset 信号
  {
    resetCore(); resetStatus()
    const counts = makeCounts()
    indexMod.apply(makeCtx(counts, { toolsFail: true, commandsFail: true }), { scope: 'preset', autoPreset: false, presetIds: ['ppt'] })
    await sleep(20)
    const st = presetMod.presetDeliveryStatus()
    ok('registerFaces 失败：不发布 __pptScopeApplied（不伪报 preset）',
      (globalThis.__pptScopeApplied?.at ?? 0) === 0 && Array.isArray(st.facesFailed) && st.facesFailed.length >= 2,
      'at=' + (globalThis.__pptScopeApplied?.at ?? 0) + ' facesFailed=' + (st.facesFailed || []).length)
  }

  // 5c. 3s 超时回落 + 迟到成功：不得覆盖 fallback / 不得再注册双份
  {
    resetCore(); resetStatus()
    const counts = makeCounts()
    let resolveReg = null
    const registry = { register: () => new Promise((res) => { resolveReg = res }) }
    indexMod.apply(makeCtx(counts, { registry }), { presetIds: ['ppt'] })
    await sleep(3150)
    const mid = presetMod.presetDeliveryStatus()
    const midCounts = { ...counts }
    ok('3s 兜底超时：声明未落地且无信号 → 回落全局能力面',
      mid.isolation === 'profile-fallback' && counts.tools === 22 && counts.cmds >= 1,
      'isolation=' + mid.isolation + ' tools=' + counts.tools)
    if (typeof resolveReg === 'function') resolveReg(async () => {})
    await sleep(80)
    // 迟到的预设档实例 apply
    const lateCtx = makeCtx(counts, {})
    indexMod.apply(lateCtx, { scope: 'preset', autoPreset: false, presetIds: ['ppt'] })
    await sleep(20)
    const st = presetMod.presetDeliveryStatus()
    ok('3s 超时后迟到成功：isolation 保持 profile-fallback（不被覆盖 preset），latePresetIgnored 记录',
      st.isolation === 'profile-fallback' && st.latePresetIgnored === true,
      'isolation=' + st.isolation + ' late=' + String(st.latePresetIgnored))
    ok('3s 超时后迟到预设档实例：不再注册第二份能力面、不发布隔离信号',
      counts.tools === midCounts.tools && counts.cmds === midCounts.cmds && counts.skills === midCounts.skills
      && (globalThis.__pptScopeApplied?.at ?? 0) === 0,
      'tools=' + counts.tools + '/' + midCounts.tools + ' cmds=' + counts.cmds + '/' + midCounts.cmds + ' skills=' + counts.skills + '/' + midCounts.skills)
  }

  // 5d. 卸载时 register pending：晚到 disposer 必须被调用，不置 declared
  {
    resetCore(); resetStatus()
    let releaseCleanup = null
    let resolveReg = null
    let disposerCalls = 0
    const settled = []
    const registry = { register: () => new Promise((res) => { resolveReg = res }) }
    const ctx = {
      inject(deps, fn) { if (deps.includes('agentPresets')) fn({ get: (k) => (k === 'agentPresets' ? registry : undefined) }) },
      effect(cb) { releaseCleanup = cb(); return releaseCleanup },
      logger: () => ({ info() {}, warn() {} }),
    }
    presetMod.declareAgentPreset(ctx, {}, { selfRow: true, onSettled: (h) => settled.push(h) })
    await sleep(0)
    const cleanupPromise = releaseCleanup()
    if (typeof resolveReg === 'function') resolveReg(async () => { disposerCalls++ })
    await cleanupPromise
    await sleep(20)
    ok('卸载 pending register：晚到 disposer 被调用一次，declared 不置 true，不误报成功 onSettled',
      disposerCalls === 1 && presetMod.presetDeliveryStatus().declared === false && !settled.some((x) => x && x.ok),
      'disposerCalls=' + disposerCalls + ' declared=' + presetMod.presetDeliveryStatus().declared + ' settled=' + JSON.stringify(settled.map((x) => x && x.ok)))
  }
}

// ══ 6. shotOne 临时 profileDir 清理与 60s 定时器（错误路径即可验证 finally） ══
{
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-ppt-shot-')))
  let err = null
  try {
    await toolsMod.shotOne(join(tmpRoot, 'no-such-edge.exe'), join(tmpRoot, 'no-such.html'), join(tmpRoot, 'shot-out.png'), { width: 100, height: 100 }, 1)
  } catch (e) { err = e }
  const after = readdirSync(tmpdir()).filter((n) => n.startsWith('dsh-ppt-shot-') && !before.has(n))
  ok('shotOne 失败路径：清理临时 profileDir（无 dsh-ppt-shot-* 残留）且定时器清理',
    !!err && after.length === 0, 'err=' + (err && err.message) + ' left=' + after.join(','))
}

// ══ 7. probeOfficeSkills scope ══
{
  const agent = { session: { id: 'sec-scope-agent' } }
  const calls = []
  const skills = { get: async (...args) => { calls.push(args); return (args[1] && args[1].scope === agent) ? { provider: 'dsh-office', source: 'bundled', content: 'x' } : undefined } }
  const ctx = { get: (k) => (k === 'skills' ? skills : undefined) }
  const all = await capMod.probeOfficeSkills(ctx, { scope: agent })
  ok('probeOfficeSkills 传 scope：查询到 preset 层 office 技能',
    all.available === true && calls.length === 1 && calls[0][0] === 'office' && calls[0][1] && calls[0][1].scope === agent,
    JSON.stringify(all))
  const calls2 = []
  const skills2 = { get: async (...args) => { calls2.push(args); return undefined } }
  const none = await capMod.probeOfficeSkills({ get: (k) => (k === 'skills' ? skills2 : undefined) })
  ok('probeOfficeSkills 无 scope 保持旧一参调用兼容',
    none.available === false && calls2.length === 1 && calls2[0].length === 1, 'args=' + calls2[0].length)

  // ppt_state 的 capabilities.officeSkills 也带 scope
  let stateTool2 = null
  indexMod.statusToolFor({
    effect: (cb) => { const d = cb(); return () => { if (typeof d === 'function') d() } },
    tools: { register: (d) => { stateTool2 = d; return () => {} } },
    get: (k) => (k === 'skills' ? skills : undefined),
  }, 'profile')
  const out = JSON.parse(await stateTool2.execute({}, { agent }))
  ok('ppt_state：capabilities.officeSkills 使用 agent scope 探测（隔离模式不再误报不可用）',
    out.capabilities && out.capabilities.officeSkills && out.capabilities.officeSkills.available === true,
    JSON.stringify(out.capabilities && out.capabilities.officeSkills))
}

// ══ 8. previewOrigin 协议与 IPv6 ══
{
  const po = toolsMod.previewOrigin
  ok('previewOrigin 既有行为保持（IPv4/通配回退/无 ws/localhost）',
    po({ port: 3080, host: '127.0.0.1' }) === 'http://127.0.0.1:3080'
    && po({ port: 8080, host: '0.0.0.0' }) === 'http://127.0.0.1:8080'
    && po(null) === ''
    && po({ port: 9000, host: 'localhost' }) === 'http://localhost:9000')
  ok('previewOrigin 读取 ws.protocol=https: → https://',
    po({ port: 443, host: '127.0.0.1', protocol: 'https:' }) === 'https://127.0.0.1:443')
  ok('previewOrigin 裸 IPv6 自动加方括号（::1 / fd00::1）',
    po({ port: 3080, host: '::1' }) === 'http://[::1]:3080'
    && po({ port: 3080, host: 'fd00::1', protocol: 'https:' }) === 'https://[fd00::1]:3080')
  ok('previewOrigin 已带括号 IPv6 不重复加括号',
    po({ port: 3080, host: '[::1]' }) === 'http://[::1]:3080')
  ok('previewOrigin IPv6 zone id 编码 %25',
    po({ port: 3080, host: 'fe80::1%eth0' }) === 'http://[fe80::1%25eth0]:3080')
}

console.log('')
console.log('==== verify-security 结果：' + pass + ' 通过 / ' + fail + ' 失败 ====')
await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
process.exit(fail > 0 ? 1 : 0)
