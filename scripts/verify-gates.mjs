/**
 * 门禁语义回归（2026-12-31）：ppt_export / ppt_patch / ppt_splice 在写盘前必须跑最新渲染+verify+媒体存在检查；
 * 有 [✗] 或缺失媒体时拒绝写出（force=true 才可带病导出并醒目标注）。同时验证 stale preview/layout.json 不会被误用。
 */
import { mkdtemp, writeFile, readFile, rm, mkdir, copyFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const libFile = (...p) => pathToFileURL(join(root, 'lib', ...p)).href
const { resolveDeck } = await import(libFile('pptd', 'schema.js'))
const { renderDeck } = await import(libFile('pptd', 'render-html.js'))
const { exportPptx } = await import(libFile('pptd', 'export-pptx.js'))
const { registerTools } = await import(libFile('tools.js'))
const { runExportGate } = await import(libFile('export-gate.js'))
const { commitTempExport, quarantineTemp, makeTempExportPath, resolveExportPath } = await import(libFile('export-commit.js'))
const { deliveryReportPath, presentHint } = await import(libFile('delivery-report.js'))
const stateMod = await import(libFile('state.js'))

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + String(extra).slice(0, 300) : ''}`); cond ? pass++ : fail++ }
const work = await mkdtemp(join(tmpdir(), 'verify-gates-'))
const writeDeck = async (dir, pageYaml) => {
  await mkdir(join(dir, 'pages'), { recursive: true })
  await writeFile(join(dir, 'deck.yaml'), ['version: 1', 'title: gates', 'size: [960, 540]', 'theme:', '  colors: {primary: "#2563EB", ink: "#1F2937"}', '  textStyles:', '    body: {fontSize: 16, color: "$ink"}', 'pages:', '  - pages/01.yaml', ''].join('\n'))
  await writeFile(join(dir, 'pages', '01.yaml'), pageYaml)
}
const cleanPage = ['pageType: content', 'elements:', '  - elementId: t1', '    elementType: text', '    bounds: [60, 60, 400, 40]', '    content: {text: "门禁测试", style: "$body"}', ''].join('\n')
const badPage = ['pageType: content', 'elements:', '  - elementId: t1', '    elementType: text', '    bounds: [60, 60, 400, 40]', '    content: {text: "门禁测试", style: "$body"}', '  - elementId: bad', '    elementType: shape', '    kind: rect', '    bounds: [900, 520, 100, 60]', '    fill: "#2563EB"', ''].join('\n')
const missingPage = ['pageType: content', 'elements:', '  - elementId: t1', '    elementType: text', '    bounds: [60, 60, 400, 40]', '    content: {text: "缺图", style: "$body"}', '  - elementId: pic', '    elementType: image', '    bounds: [60, 140, 200, 100]', '    src: "media/missing.png"', ''].join('\n')

try {
  const cleanDir = join(work, 'clean'), badDir = join(work, 'bad'), missDir = join(work, 'miss'), staleDir = join(work, 'stale'), multiDir = join(work, 'multi')
  await writeDeck(cleanDir, cleanPage); await writeDeck(badDir, badPage); await writeDeck(missDir, missingPage); await writeDeck(staleDir, cleanPage); await writeDeck(multiDir, cleanPage)
  // 多页 deck：page1 bad / page2 clean，用于 pageFilter 单测
  await writeFile(join(multiDir, 'deck.yaml'), ['version: 1', 'title: gates', 'size: [960, 540]', 'theme:', '  colors: {primary: "#2563EB", ink: "#1F2937"}', '  textStyles:', '    body: {fontSize: 16, color: "$ink"}', 'pages:', '  - pages/01.yaml', '  - pages/02.yaml', ''].join('\n'))
  await writeFile(join(multiDir, 'pages', '01.yaml'), badPage)
  await writeFile(join(multiDir, 'pages', '02.yaml'), cleanPage)
  // staleDir：先渲染生成干净的 preview/layout.json，再把 page 改成 out-of-page（旧实现 verify 会读旧快照/导出不校验）
  await renderDeck(await resolveDeck(staleDir), {})
  await writeFile(join(staleDir, 'pages', '01.yaml'), badPage)

  const captured = new Map()
  registerTools({ effect: (cb) => { cb(); return () => {} }, tools: { register: (def) => { captured.set(def.name, def) } }, get: () => undefined })
  const exportTool = captured.get('ppt_export')
  const patchTool = captured.get('ppt_patch')
  const spliceTool = captured.get('ppt_splice')
  ok('工具面已注册 ppt_export/ppt_patch/ppt_splice', !!exportTool && !!patchTool && !!spliceTool)
  ok('ppt_export schema 暴露 force 逃生门（boolean）', exportTool.parameters.properties?.force?.type === 'boolean', JSON.stringify(exportTool.parameters.properties?.force))

  const cleanOut = await exportTool.execute({ dir: cleanDir, out: 'out.pptx' }, {})
  ok('干净 deck：ppt_export 正常导出 ✓ 且文件存在', /^✓ 已导出/m.test(cleanOut) && existsSync(join(cleanDir, 'out.pptx')), cleanOut.split('\n')[0])
  // A1：成功导出生成交付报告 + present 指引；报告只写机器事实与未验证项
  const cleanReport = join(cleanDir, 'out.delivery.md')
  const cleanReportText = existsSync(cleanReport) ? await readFile(cleanReport, 'utf8') : ''
  ok('A1：成功导出自动写 out.delivery.md（与产物同目录同 stem）',
    existsSync(cleanReport) && cleanReportText.includes('# 交付说明') && cleanReportText.includes(join(cleanDir, 'out.pptx')), cleanReport)
  ok('A1：成功导出输出含 present 交付指引与报告路径；报告含未验证项/不伪称已审阅',
    /present/.test(cleanOut) && cleanOut.includes('out.delivery.md') && /视觉审阅/.test(cleanReportText) && /浏览器实测/.test(cleanReportText) && /本报告不以机器名义声称/.test(cleanReportText) && /显式字体/.test(cleanReportText),
    cleanOut.split('\n').filter((l) => l.includes('present') || l.includes('交付说明')).join(' | ').slice(0, 240))
  // A3：helper 单测（成功原子替换/失败隔离/唯一路径/路径语义）
  {
    const cdir = join(work, 'commit-helper'); await mkdir(cdir, { recursive: true })
    const finalP = join(cdir, 'deck.pptx')
    await writeFile(finalP, 'OLD_GOOD_SENTINEL')
    const t1 = makeTempExportPath(finalP); await writeFile(t1, 'NEW_GOOD')
    const committed = await commitTempExport(t1, finalP)
    ok('A3 helper：成功 commit 原子替换旧文件（旧临时文件消失）',
      committed === finalP && (await readFile(finalP, 'utf8')) === 'NEW_GOOD' && !existsSync(t1), finalP)
    await writeFile(finalP, 'OLD_GOOD_SENTINEL')
    const t2 = makeTempExportPath(finalP); await writeFile(t2, 'BAD_NEW')
    const q1 = await quarantineTemp(t2, finalP)
    ok('A3 helper：后置失败隔离不覆盖旧好稿，调试稿唯一且带 UNVERIFIED',
      q1 !== finalP && /UNVERIFIED/.test(q1) && existsSync(q1) && (await readFile(finalP, 'utf8')) === 'OLD_GOOD_SENTINEL' && (await readFile(q1, 'utf8')) === 'BAD_NEW', q1)
    const t3 = makeTempExportPath(finalP); await writeFile(t3, 'BAD_2')
    const q2 = await quarantineTemp(t3, finalP)
    ok('A3 helper：调试路径冲突时自动唯一（不覆盖上一份调试稿）',
      q2 !== q1 && existsSync(q2) && (await readFile(q1, 'utf8')) === 'BAD_NEW' && (await readFile(q2, 'utf8')) === 'BAD_2', q2)
    ok('A3 helper：resolveExportPath 绝对原样 / 相对 deck 目录',
      resolveExportPath(cdir, 'x.pptx') === join(cdir, 'x.pptx') && resolveExportPath(cdir, finalP) === finalP)
    ok('A1 helper：deliveryReportPath 与 presentHint（仅可交付才提示 present）',
      deliveryReportPath(finalP) === join(cdir, 'deck.delivery.md') &&
      presentHint({ deliverable: false, pptxPath: finalP, reportPath: 'r.md' }) === '' &&
      /present/.test(presentHint({ deliverable: true, pptxPath: finalP, reportPath: 'r.md' })))
  }
  // A3：成功路径产物字节与直接 exportPptx 一致（事务封装不改变产物）
  {
    const directPptx = join(work, 'direct-clean.pptx')
    await exportPptx(await resolveDeck(cleanDir), { out: directPptx, engine: 'pptd' })
    const { createHash } = await import('node:crypto')
    const { zipRead } = await import(libFile('zips.js'))
    const digestZip = async (p) => {
      const z = zipRead(await readFile(p))
      return [...z.keys()].filter((k) => k !== 'docProps/core.xml').sort()
        .map((k) => k + ':' + createHash('sha256').update(z.get(k)).digest('hex')).join('|')
    }
    ok('A3：成功导出产物与直接 exportPptx 的条目内容一致（除文档时间戳；成功路径无回归）',
      (await digestZip(join(cleanDir, 'out.pptx'))) === (await digestZip(directPptx)))
  }

  const badOut = await exportTool.execute({ dir: badDir, out: 'out.pptx' }, {})
  ok('有 [✗] 错误：ppt_export 拒绝写出（输出含门禁拦截与 out-of-page，文件不存在）',
    /门禁拦截/.test(badOut) && /out-of-page/.test(badOut) && /force=true/.test(badOut) && !existsSync(join(badDir, 'out.pptx')), badOut.split('\n').slice(0, 4).join(' | '))

  const forced = await exportTool.execute({ dir: badDir, out: 'forced.pptx', force: true }, {})
  ok('force=true：允许带病导出但醒目标注“强制导出/不应交付”', /强制导出/.test(forced) && /不应/.test(forced) && existsSync(join(badDir, 'forced.pptx')), forced.split('\n').slice(0, 3).join(' | '))
  ok('A1：force 导出不出现可交付的 present 指引；强制报告标注调试/强制',
    !/交付下一步：最终交付时用/.test(forced) && existsSync(join(badDir, 'forced.delivery.md')) && /强制导出\/调试稿/.test(await readFile(join(badDir, 'forced.delivery.md'), 'utf8')),
    forced.split('\n').filter((l) => l.includes('present')).slice(0, 1).join(' | '))

  const missOut = await exportTool.execute({ dir: missDir, out: 'out.pptx' }, {})
  ok('缺失媒体：ppt_export 拒绝写出（列出缺失媒体、不落盘）',
    /门禁拦截/.test(missOut) && /缺失媒体/.test(missOut) && /media\/missing\.png/.test(missOut) && !existsSync(join(missDir, 'out.pptx')), missOut.split('\n').slice(0, 4).join(' | '))
  const missForced = await exportTool.execute({ dir: missDir, out: 'forced.pptx', force: true }, {})
  ok('缺失媒体 + force=true：导出并标注缺失媒体/强制导出', /强制导出/.test(missForced) && /缺失媒体/.test(missForced) && existsSync(join(missDir, 'forced.pptx')), missForced.split('\n').slice(0, 2).join(' | '))

  const staleOut = await exportTool.execute({ dir: staleDir, out: 'out.pptx' }, {})
  ok('stale preview/layout.json 不得绕过门禁：导出前重新渲染并拦截 out-of-page',
    /门禁拦截/.test(staleOut) && /out-of-page/.test(staleOut) && !existsSync(join(staleDir, 'out.pptx')), staleOut.split('\n').slice(0, 3).join(' | '))

  const gMulti = await resolveDeck(multiDir)
  const gAll = await runExportGate(gMulti, multiDir)
  const gP2 = await runExportGate(gMulti, multiDir, { pageFilter: [2] })
  const gP1 = await runExportGate(gMulti, multiDir, { pageFilter: [1] })
  ok('门禁 pageFilter：整册不通过 / 只验第 2 页通过 / 只验第 1 页不通过', gAll.ok === false && gP2.ok === true && gP1.ok === false && gP1.errors.some((e) => e.page === 1 && e.code === 'out-of-page'), JSON.stringify({ all: gAll.ok, p2: gP2.ok, p1: gP1.ok }))

  // /ppt template 写入会话 → ppt_new 未显式传 template 时自动采用；显式 template 覆盖、none 忽略
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(work, 'home')
  await stateMod.saveSession('sess-tpl', { ...stateMod.DEFAULT_SESSION(), template: 'business-blue' })
  const newTool = captured.get('ppt_new')
  const autoDir = join(work, 'tpl-auto'), noneDir = join(work, 'tpl-none'), overDir = join(work, 'tpl-over')
  const autoOut = await newTool.execute({ dir: autoDir }, { agent: { session: { id: 'sess-tpl' } } })
  ok('会话默认模板被 ppt_new 自动消费（/ppt template → state.template → materializeTemplate）',
    /已从模板/.test(autoOut) && /采用会话默认模板：business-blue/.test(autoOut) && existsSync(join(autoDir, 'deck.yaml')), autoOut.split('\n')[0])
  const noneOut = await newTool.execute({ dir: noneDir, template: 'none' }, { agent: { session: { id: 'sess-tpl' } } })
  ok('template=none 显式忽略会话模板，生成样例工程', /已生成样例工程/.test(noneOut) && !/采用会话默认模板/.test(noneOut) && existsSync(join(noneDir, 'deck.yaml')), noneOut.split('\n')[0])
  const overOut = await newTool.execute({ dir: overDir, template: 'academic-white' }, { agent: { session: { id: 'sess-tpl' } } })
  ok('显式 template=<id> 覆盖会话默认模板', /已从模板/.test(overOut) && !/采用会话默认模板/.test(overOut) && existsSync(join(overDir, 'deck.yaml')), overOut.split('\n')[0])
  if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome

  // 用干净 deck 导出模板 pptx，验证 patch / splice 的门禁
  const tpl = join(work, 'tpl.pptx')
  await exportPptx(await resolveDeck(cleanDir), { out: tpl, engine: 'pptd' })
  // 1.3.0：ppt_splice 保留源备注；工作区本页的新 notes 暂不写入，但必须明确警告（不静默丢讲稿）
  const noteSrcDir = join(work, 'note-src'), noteWorkDir = join(work, 'note-work'), noteSameDir = join(work, 'note-same')
  const withNotes = (base, note) => base.replace(/^pageType: content/, `pageType: content\nnotes: "${note}"`)
  const noteSrcPage = withNotes(cleanPage, '源讲稿')
  const noteNewPage = withNotes(cleanPage, '新讲稿')
  const noteSamePage = withNotes(cleanPage, '源讲稿')
  await writeDeck(noteSrcDir, noteSrcPage)
  const noteSrcPptx = join(work, 'note-src.pptx')
  await exportPptx(await resolveDeck(noteSrcDir), { out: noteSrcPptx, engine: 'pptd' })
  await writeDeck(noteWorkDir, noteNewPage)
  const noteSpliceOut = await spliceTool.execute({ dir: noteWorkDir, source: noteSrcPptx, page: 1, out: 'spliced-notes.pptx' }, {})
  ok('ppt_splice：工作区新 notes 未写入替换页时明确警告（保留源备注，不静默）',
    /新讲稿未写入替换页/.test(noteSpliceOut) && /暂不支持写入新备注/.test(noteSpliceOut) && existsSync(join(noteWorkDir, 'spliced-notes.pptx')),
    noteSpliceOut.split('\n').filter((l) => l.includes('讲稿') || l.includes('备注')).join(' | '))
  await writeDeck(noteSameDir, noteSamePage)
  const noteSameOut = await spliceTool.execute({ dir: noteSameDir, source: noteSrcPptx, page: 1, out: 'spliced-same.pptx' }, {})
  ok('ppt_splice：工作区 notes 与源页相同 → 不产生未写入警告',
    !/新讲稿未写入替换页/.test(noteSameOut) && existsSync(join(noteSameDir, 'spliced-same.pptx')),
    noteSameOut.split('\n').filter((l) => l.includes('讲稿') || l.includes('备注')).join(' | '))
  const patchOut = await patchTool.execute({ template: tpl, dir: badDir, out: 'patched.pptx' }, {})
  ok('ppt_patch：deck 有 [✗] 时拒绝写出并提示门禁', /门禁拦截/.test(patchOut) && !existsSync(join(badDir, 'patched.pptx')), patchOut.split('\n').slice(0, 3).join(' | '))
  const spliceOut = await spliceTool.execute({ dir: badDir, source: tpl, page: 1, out: 'spliced.pptx' }, {})
  ok('ppt_splice：目标页有 [✗] 时拒绝写出并提示门禁', /门禁拦截/.test(spliceOut) && !existsSync(join(badDir, 'spliced.pptx')), spliceOut.split('\n').slice(0, 3).join(' | '))


  // 强制参数必须严格 boolean：字符串 'false' 不得绕过
  const strForce = await exportTool.execute({ dir: badDir, out: 'strforce.pptx', force: 'false' }, {})
  ok('force 必须是 boolean true：字符串 "false" 不得绕过门禁', /门禁拦截/.test(strForce) && !existsSync(join(badDir, 'strforce.pptx')), strForce.split('\n')[0])

  // URL / data: 图片不是本地缺失媒体（渲染预览可显示；导出器写占位并警告），不得被门禁误判成缺失文件
  const urlDir = join(work, 'url-media')
  const dataPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  await writeDeck(urlDir, [
    'pageType: content',
    'background: {type: image, src: "https://example.com/bg.png"}',
    'elements:',
    '  - elementId: t1',
    '    elementType: text',
    '    bounds: [60, 60, 400, 40]',
    '    content: {text: "URL图", style: "$body"}',
    '  - elementId: u1',
    '    elementType: image',
    '    bounds: [60, 140, 100, 60]',
    '    src: "https://example.com/a.png"',
    '  - elementId: d1',
    '    elementType: image',
    '    bounds: [200, 140, 100, 60]',
    '    src: "' + dataPng + '"',
    ''].join('\n'))
  const urlOut = await exportTool.execute({ dir: urlDir, out: 'out.pptx' }, {})
  ok('URL/data: 背景与图片不被缺失媒体门禁误拦（导出成功并警告占位）',
    !/门禁拦截/.test(urlOut) && /^✓ 已导出/m.test(urlOut) && existsSync(join(urlDir, 'out.pptx')), urlOut.split('\n').slice(0, 3).join(' | '))

  // auto-fit 是安全网，不绕过默认硬门禁：text-overflow 仍拒绝；force=true 才导出并报告 auto-fit
  const ovDir = join(work, 'overflow')
  await writeDeck(ovDir, [
    'pageType: content', 'elements:',
    '  - elementId: ov', '    elementType: text', '    bounds: [60, 60, 120, 30]',
    '    content: {text: "这是一段非常长的测试文本用来触发自动缩字并仍溢出", fontSize: 24, color: "$ink", wrap: true}',
    ''].join('\n'))
  const ovOut = await exportTool.execute({ dir: ovDir, out: 'out.pptx' }, {})
  ok('auto-fit 可缩字不绕过默认硬门禁：text-overflow 仍被拦截且不落盘', /门禁拦截/.test(ovOut) && /text-overflow/.test(ovOut) && !existsSync(join(ovDir, 'out.pptx')), ovOut.split('\n').slice(0, 4).join(' | '))
  const ovForced = await exportTool.execute({ dir: ovDir, out: 'forced.pptx', force: true }, {})
  ok('force=true：带 text-overflow 可导出且首行醒目标注，自动缩字/floorHit 仍报告', /^⚠ 已强制导出/m.test(ovForced) && /auto-fit|达到缩字下限/.test(ovForced) && existsSync(join(ovDir, 'forced.pptx')), ovForced.split('\n').slice(0, 3).join(' | '))

  // 模板会话边界：失效模板给出可行动提示；None 大小写与空串都忽略会话模板
  await stateMod.saveSession('sess-bad-tpl', { ...stateMod.DEFAULT_SESSION(), template: 'no-such-template' })
  const badTplOut = await newTool.execute({ dir: join(work, 'tpl-bad') }, { agent: { session: { id: 'sess-bad-tpl' } } })
  ok('会话默认模板已失效：给出 /ppt template 重置/显式覆盖提示，不静默回落样例', /已失效或不存在/.test(badTplOut) && /template=none/.test(badTplOut) && !existsSync(join(work, 'tpl-bad', 'deck.yaml')), badTplOut.split('\n').slice(0, 2).join(' | '))
  const noneCapOut = await newTool.execute({ dir: join(work, 'tpl-none2'), template: 'None' }, { agent: { session: { id: 'sess-tpl' } } })
  ok('template=None（大小写无关）忽略会话模板', /已生成样例工程/.test(noneCapOut) && !/采用会话默认模板/.test(noneCapOut) && existsSync(join(work, 'tpl-none2', 'deck.yaml')), noneCapOut.split('\n')[0])
  const emptyOut = await newTool.execute({ dir: join(work, 'tpl-empty'), template: '' }, { agent: { session: { id: 'sess-tpl' } } })
  ok('template="" 忽略会话模板（不当作未传）', /已生成样例工程/.test(emptyOut) && !/采用会话默认模板/.test(emptyOut) && existsSync(join(work, 'tpl-empty', 'deck.yaml')), emptyOut.split('\n')[0])

  // H5：ppt_patch 门禁只检查实际写入模板的 deck 页（含 surgicalMap / 多出页 / 模板页数上限）；不检查 deck 媒体
  const writePages = async (dir, pages, extra = '') => {
    await mkdir(join(dir, 'pages'), { recursive: true })
    await writeFile(join(dir, 'deck.yaml'), ['version: 1', 'title: gates-multi', 'size: [960, 540]', 'theme:', '  colors: {primary: "#2563EB", ink: "#1F2937"}', '  textStyles:', '    body: {fontSize: 16, color: "$ink"}', extra, 'pages:', ...pages.map((_, i) => `  - pages/0${i + 1}.yaml`), ''].filter((l, i, a) => l !== '' || i === a.length - 1).join('\n'))
    for (let i = 0; i < pages.length; i++) await writeFile(join(dir, 'pages', `0${i + 1}.yaml`), pages[i])
  }
  const clean3Dir = join(work, 'clean3'), surgicalDir = join(work, 'surgical3'), tpl2Dir = join(work, 'tpl2')
  await writePages(clean3Dir, [cleanPage, cleanPage, badPage])
  await writePages(surgicalDir, [cleanPage, cleanPage, badPage], 'surgicalMap: {1: 3}')
  await writePages(tpl2Dir, [cleanPage, cleanPage])
  const tpl2 = join(work, 'tpl2.pptx')
  await exportPptx(await resolveDeck(tpl2Dir), { out: tpl2, engine: 'pptd' })
  const patchExtra = await patchTool.execute({ template: tpl2, dir: clean3Dir, out: 'p-extra.pptx' }, {})
  ok('ppt_patch：deck 多出的第 3 页不会被模板使用，其错误不误拦 patch', /^✓ 手术完成/m.test(patchExtra) && existsSync(join(clean3Dir, 'p-extra.pptx')), patchExtra.split('\n').slice(0, 3).join(' | '))
  const patchMappedBad = await patchTool.execute({ template: tpl2, dir: clean3Dir, map: '{"1":3}', out: 'p-map.pptx' }, {})
  ok('ppt_patch：map 把模板第 1 页映射到有错误的 deck 第 3 页 → 门禁拦截', /门禁拦截/.test(patchMappedBad) && /out-of-page/.test(patchMappedBad) && !existsSync(join(clean3Dir, 'p-map.pptx')), patchMappedBad.split('\n').slice(0, 3).join(' | '))
  const patchSm = await patchTool.execute({ template: tpl2, dir: surgicalDir, out: 'p-sm.pptx' }, {})
  ok('ppt_patch：deck.yaml 的 surgicalMap {1:3} 生效并被门禁计入（拦截）', /门禁拦截/.test(patchSm) && /out-of-page/.test(patchSm) && !existsSync(join(surgicalDir, 'p-sm.pptx')), patchSm.split('\n').slice(0, 3).join(' | '))

  // A3 集成：audit 回读失败（非 force）→ 请求的最终路径不生成/不覆盖旧好稿；坏产物进唯一调试路径
  {
    const auditDir = join(work, 'audit-fail')
    await writeDeck(auditDir, cleanPage)
    await writeFile(join(auditDir, 'deck.yaml'), ['version: 1', 'title: audit-fail', 'size: [960, 540]', 'theme:', '  colors: {primary: "#2563EB", ink: "#1F2937"}', '  textStyles:', '    body: {fontSize: 16, color: "$ink"}', '  minFontSize: 30', 'pages:', '  - pages/01.yaml', ''].join('\n'))
    await writeFile(join(auditDir, 'state.json'), JSON.stringify({ quality: 'audit' }))
    await writeFile(join(auditDir, 'out.pptx'), 'OLD_GOOD_SENTINEL')
    const auditOut = await exportTool.execute({ dir: auditDir, out: 'out.pptx' }, {})
    const auditFiles = await readdir(auditDir)
    const dbg = auditFiles.filter((f) => /^out\.UNVERIFIED-.*\.pptx$/.test(f))
    ok('A3 集成：audit 回读失败（非 force）不生成最终 out.pptx、旧好稿保留、调试稿隔离且不提示可交付',
      /^✗ 未生成最终交付文件/m.test(auditOut) && /audit 回读失败/.test(auditOut) && !/交付下一步：最终交付时用/.test(auditOut) &&
      (await readFile(join(auditDir, 'out.pptx'), 'utf8')) === 'OLD_GOOD_SENTINEL' && dbg.length === 1 && existsSync(join(auditDir, dbg[0])),
      auditOut.split('\n')[0] + '｜debug=' + dbg.join(','))
  }

  console.log(`\n==== 门禁回归：${pass} 通过 / ${fail} 失败 ====`)
  process.exitCode = fail ? 1 : 0
} finally { await rm(work, { recursive: true, force: true }) }
