#!/usr/bin/env node
/**
 * 1.3.0 静默数据错误 / 校验缺口专项回归（只读源码行为的端到端 fixture，临时目录在 os.tmpdir）。
 * 覆盖：autoDeclare、splice 同名媒体、surgical 表格/匹配/段落、blocks/schema、themeRef、letterSpacing、
 * wrap:false、旋转、text-over-text、relationTolerance、groups 深度、arrow-not-on-edge。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveDeck, validatePage, validateDeck } from '../lib/pptd/schema.js'
import { renderDeck } from '../lib/pptd/render-html.js'
import { verifyDeck } from '../lib/verify.js'
import { applyAutoDeclare } from '../lib/autodeclare.js'
import { exportPptx } from '../lib/pptd/export-pptx.js'
import { spliceIntoSource } from '../lib/splice.js'
import { surgicalPatch, scanSlideXml, patchSlideXml, matchByDistance } from '../lib/surgical.js'
import { decodeXml, zipRead } from '../lib/zips.js'
import { measureText, textMetricsOf, textWidth, obbIntersects, rotatedRectAabb } from '../lib/pptd/layout.js'
import { rectOf } from '../lib/pptd/relations.js'

let pass = 0
const fails = []
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; console.log('✓ ' + label + (detail ? ' — ' + String(detail).slice(0, 240) : '')) }
  else { fails.push(label + (detail ? ' — ' + String(detail).slice(0, 240) : '')); console.log('✗ ' + label + (detail ? ' — ' + String(detail).slice(0, 240) : '')) }
}
const root = await mkdtemp(join(tmpdir(), 'dsh-ppt-silent-'))
const SIMPLE_THEME = [
  'theme:', '  colors:', '    ink: "#222222"', '    accent: "#3366CC"', '    bg: "#FFFFFF"',
  '  textStyles:', '    body: {fontSize: 16, color: "$ink"}',
]
const deckBase = (refs, extra = []) => ['version: 1', 'title: silent-data', 'size: [960, 540]', ...SIMPLE_THEME, ...extra, 'pages:', ...refs.map((p) => '  - ' + p), ''].join('\n')
const lines = (a) => Array.isArray(a) ? a.join('\n') + '\n' : String(a)
async function fixture(name, { deck, pages = {}, media = {} }) {
  const dir = join(root, name)
  await mkdir(join(dir, 'pages'), { recursive: true })
  await writeFile(join(dir, 'deck.yaml'), lines(deck), 'utf8')
  for (const [ref, v] of Object.entries(pages)) {
    const p = join(dir, ref)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, lines(v), 'utf8')
  }
  for (const [ref, buf] of Object.entries(media)) {
    const p = join(dir, ref)
    await mkdir(dirname(p), { recursive: true })
    await writeFile(p, buf)
  }
  return dir
}
const errText = async (fn) => { try { await fn(); return '' } catch (e) { return String(e?.messages?.join('\n') ?? e?.message ?? e) } }
// validatePage/validateDeck 是**返回** PptError（不 throw）；同步校验断言用这个。
const valErr = (fn) => { try { const r = fn(); return r ? String(r.messages?.join('\n') ?? r) : '' } catch (e) { return String(e?.messages?.join('\n') ?? e?.message ?? e) } }
async function section(name, fn) {
  console.log('\n== ' + name + ' ==')
  try { await fn() } catch (e) { fails.push(name + ' 区块异常: ' + (e?.stack ?? e)); console.log('✗ 区块异常 ' + name + ' — ' + (e?.stack ?? e)) }
}

// ---------- 1. autoDeclare ----------
await section('autoDeclare：保留 reason/注释/额外字段 + 新 reason + pairs 明细 + 缺 reason warning', async () => {
  const deck = deckBase(['pages/01.yaml'])
  const page = [
    'pageType: content', 'background: "$bg"', 'elements:',
    '  - elementId: panel', '    elementType: shape', '    kind: rect', '    bounds: [100, 100, 300, 100]', '    fill: "$accent"',
    '  - elementId: label', '    elementType: text', '    bounds: [120, 120, 200, 40]', '    content: {text: "已声明", style: "$body"}',
    '  - elementId: band', '    elementType: shape', '    kind: rect', '    bounds: [500, 300, 300, 80]', '    fill: "$accent"',
    '  - elementId: caption', '    elementType: text', '    bounds: [520, 320, 200, 40]', '    content: {text: "未声明", style: "$body"}',
    'expectedOverlaps:',
    '  # 旧声明保留注释',
    '  - pair: [panel, label]',
    '    reason: "既有设计意图"',
    '    note: "keep-extra"',
  ]
  const dir = await fixture('auto1', { deck, pages: { 'pages/01.yaml': page } })
  const ctx = await resolveDeck(dir)
  const r = await renderDeck(ctx, { out: 'preview' })
  const added = await applyAutoDeclare(ctx, r.layout)
  const text = await readFile(join(dir, 'pages/01.yaml'), 'utf8')
  ok('autoDeclare 只新增 1 对', added.length === 1 && added[0].added === 1 && added[0].page === 1, JSON.stringify(added.map((a) => ({ p: a.page, n: a.added }))))
  ok('旧声明 reason/额外字段保留', text.includes('reason: "既有设计意图"') && text.includes('note: "keep-extra"'), text.slice(text.indexOf('expectedOverlaps')))
  ok('旧声明注释保留', text.includes('# 旧声明保留注释'))
  const reasonLine = text.split('\n').find((l) => /reason:/.test(l) && !l.includes('既有设计意图'))
  ok('新声明写入非空 reason（按元素类型生成）', !!reasonLine && /色块|承载|autoDeclare/.test(reasonLine), reasonLine ?? '(缺 reason)')
  ok('pairs 明细含 isNew=false（旧）与 true（新）', Array.isArray(added[0].pairs) && added[0].pairs.length === 2 && added[0].pairs.some((p) => p.isNew === false && p.reason === '既有设计意图') && added[0].pairs.some((p) => p.isNew === true && p.reason), JSON.stringify(added[0].pairs))
  const added2 = await applyAutoDeclare(ctx, r.layout)
  ok('autoDeclare 幂等（二次零新增）', added2.length === 0, JSON.stringify(added2))

  // opts.reason 覆盖
  const dir2 = await fixture('auto2', {
    deck, pages: {
      'pages/01.yaml': [
        'pageType: content', 'background: "$bg"', 'elements:',
        '  - elementId: panel', '    elementType: shape', '    kind: rect', '    bounds: [100, 100, 300, 100]', '    fill: "$accent"',
        '  - elementId: label', '    elementType: text', '    bounds: [120, 120, 200, 40]', '    content: {text: "未声明", style: "$body"}',
      ],
    },
  })
  const ctx2 = await resolveDeck(dir2)
  const r2 = await renderDeck(ctx2, { out: 'preview' })
  await applyAutoDeclare(ctx2, r2.layout, { reason: '指定理由（测试）' })
  const t2 = await readFile(join(dir2, 'pages/01.yaml'), 'utf8')
  ok('opts.reason 覆盖生效', t2.includes('reason: 指定理由（测试）') || t2.includes('reason: "指定理由（测试）"'), t2.slice(t2.indexOf('expectedOverlaps')))

  // 缺 reason warning（直接构造布局，避免新声明自动补 reason）
  const layoutMissing = {
    size: { width: 960, height: 540 }, theme: null,
    pages: [{
      index: 0, name: 'p', safeArea: null, overlapMode: 'declared',
      expectedOverlaps: [{ pair: ['panel', 'label'] }], expectedOutOfSafeArea: [], contrastExempt: [], groups: [],
      elements: [
        { id: 'panel', kind: 'shape', bounds: { x: 100, y: 100, w: 300, h: 100 }, role: 'background', fill: '#3366CC' },
        { id: 'label', kind: 'text', bounds: { x: 120, y: 120, w: 200, h: 40 }, content: { text: 'x' }, style: { fontSize: 16, lineHeight: 1.2, color: '#222', wrap: true }, metrics: { overflowY: 0, overflowX: 0 } },
      ],
    }],
  }
  const vm = verifyDeck(layoutMissing)
  ok('缺 reason 已声明对发 declared-missing-reason warning（不产生 error）', vm.warns.some((w) => w.code === 'declared-missing-reason') && vm.errors.length === 0, JSON.stringify(vm.warns.map((w) => w.code)) + ' / errors=' + vm.errors.length)
  ok('设计声明复核逐条列出缺 reason 对', vm.text.includes('设计声明复核（缺 reason 明细）') && vm.text.includes('panel × label'), vm.text)
})

// ---------- 2. splice 同名媒体 ----------
const PNG_A = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PNG_B = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
await section('splice：同名同字节复用 / 同名不同字节改名 + rels + 闭包', async () => {
  const srcPage = [
    'pageType: content', 'background: "#FFFFFF"', 'elements:',
    '  - elementId: img', '    elementType: image', '    bounds: [80, 80, 160, 160]', '    src: media/image1.png', '    fit: contain',
  ]
  const textPage = ['pageType: content', 'background: "#FFFFFF"', 'elements:', '  - elementId: t', '    elementType: text', '    bounds: [80, 80, 600, 60]', '    content: {text: "源第二页", style: "$body"}']
  const srcDir = await fixture('splice-src', {
    deck: deckBase(['pages/01.yaml', 'pages/02.yaml']),
    pages: { 'pages/01.yaml': srcPage, 'pages/02.yaml': textPage },
    media: { 'media/image1.png': PNG_A },
  })
  const newDir = await fixture('splice-new', {
    deck: deckBase(['pages/01.yaml']),
    pages: { 'pages/01.yaml': srcPage },
    media: { 'media/image1.png': PNG_B },
  })
  const srcOut = join(root, 'splice-src.pptx')
  await exportPptx(await resolveDeck(srcDir), { out: srcOut, engine: 'pptd' })
  const changed = await spliceIntoSource({ deckDir: newDir, source: srcOut, page: 1, sourcePage: 2, out: join(root, 'splice-changed.pptx') })
  const zOut = zipRead(await readFile(changed.out))
  const renamed = changed.mediaRenamed?.[0]
  const outSlideRels = decodeXml(zOut.get(changed.replaced.slide.replace('slides/', 'slides/_rels/') + '.rels') ?? '')
  ok('同名不同字节：mediaReused=0 且出现 mediaRenamed', changed.mediaReused === 0 && changed.mediaRenamed?.length === 1, JSON.stringify({ reused: changed.mediaReused, renamed: changed.mediaRenamed }))
  ok('新部件字节 = deck 新图片字节（不再复用旧图）', !!renamed && !!zOut.get(renamed.to) && Buffer.compare(zOut.get(renamed.to), PNG_B) === 0, renamed?.to)
  ok('slide rels 指向新部件名', !!renamed && outSlideRels.includes('../media/' + renamed.to.split('/').pop()), outSlideRels)
  ok('OPC 闭包自证保持 true', changed.relsClosed === true)
  ok('changed 含新部件', changed.changed.some((x) => renamed && String(x).startsWith(renamed.to)))

  const same = await spliceIntoSource({ deckDir: srcDir, source: srcOut, page: 1, sourcePage: 2, out: join(root, 'splice-same.pptx') })
  const zSame = zipRead(await readFile(same.out))
  const sameRels = decodeXml(zSame.get(same.replaced.slide.replace('slides/', 'slides/_rels/') + '.rels') ?? '')
  ok('同名同字节：仍复用源条目（mediaReused=1、无改名）', same.mediaReused === 1 && same.mediaRenamed.length === 0 && sameRels.includes('../media/image1.png'), JSON.stringify({ reused: same.mediaReused, renamed: same.mediaRenamed }))
  ok('同名同字节：闭包仍 true', same.relsClosed === true)
})

// ---------- 3. surgical ----------
const SURG_THEME = ['theme:', '  colors:', '    primary: "#1E4E8C"', '    accent: "#EAF1F8"', '  textStyles:', '    body: {fontSize: 16, color: "#222222"}']
const surgDeck = (refs) => ['version: 1', 'title: surg', 'size: [960, 540]', ...SURG_THEME, 'pages:', ...refs.map((p) => '  - ' + p), ''].join('\n')
const surgTplPage = [
  'pageType: content', 'elements:',
  '  - elementId: title', '    elementType: text', '    bounds: [60, 60, 500, 60]', '    content: {text: "模板标题", fontSize: 28, color: "#1E4E8C", bold: true}',
  '  - elementId: tbl', '    elementType: table', '    bounds: [60, 200, 600, 150]',
  '    cols: ["模板列A", "模板列B"]', '    rows: [["旧行1", "旧值1"], ["旧行2", "旧值2"]]',
]
const surgWorkPage = (cols, rows) => [
  'pageType: content', 'elements:',
  '  - elementId: title', '    elementType: text', '    bounds: [60, 60, 500, 60]', '    content: {text: "用户标题", fontSize: 28, color: "#1E4E8C", bold: true}',
  '  - elementId: tbl', '    elementType: table', '    bounds: [60, 200, 600, 150]',
  '    cols: ' + JSON.stringify(cols), '    rows: ' + JSON.stringify(rows),
]
await section('surgical：表头/数据逐行、少行清空、多行告警、匹配阈值、多 run/换行', async () => {
  const tplDir = await fixture('surg-tpl', { deck: surgDeck(['pages/01.yaml']), pages: { 'pages/01.yaml': surgTplPage } })
  const tplOut = join(root, 'surg-tpl.pptx')
  await exportPptx(await resolveDeck(tplDir), { out: tplOut, engine: 'pptd' })
  const workDir = await fixture('surg-work', {
    deck: surgDeck(['pages/01.yaml']), pages: { 'pages/01.yaml': surgWorkPage(['新表头A', '新表头B'], [['新行1', '新值1'], ['新行2', '新值2']]) },
  })
  const out = join(root, 'surg-out.pptx')
  const r = await surgicalPatch({ template: tplOut, deckDir: workDir, out })
  const z = zipRead(await readFile(out))
  const sc = scanSlideXml(decodeXml(z.get('ppt/slides/slide1.xml')))
  const cells = sc.tables[0].rows.map((row) => row.cells.map((c) => c.text))
  ok('surgical 表头写表头（cols 进入模板第 1 行）', JSON.stringify(cells[0]) === JSON.stringify(['新表头A', '新表头B']), JSON.stringify(cells))
  ok('surgical 数据行逐行写入且旧数据不残留', JSON.stringify(cells.slice(1)) === JSON.stringify([['新行1', '新值1'], ['新行2', '新值2']]), JSON.stringify(cells))
  ok('surgical fields/tableCells 计数', r.fields === 1 && r.tableCells === 6, JSON.stringify({ fields: r.fields, tableCells: r.tableCells }))
  ok('surgical 标题同时替换', sc.slots.some((s) => s.text === '用户标题') && !sc.slots.some((s) => s.text === '模板标题'), sc.slots.map((s) => s.text).join('|'))

  const workFew = await fixture('surg-few', {
    deck: surgDeck(['pages/01.yaml']), pages: { 'pages/01.yaml': surgWorkPage(['新表头A', '新表头B'], [['仅一行', '仅值']]) },
  })
  const outFew = join(root, 'surg-few.pptx')
  const rFew = await surgicalPatch({ template: tplOut, deckDir: workFew, out: outFew })
  const scFew = scanSlideXml(decodeXml(zipRead(await readFile(outFew)).get('ppt/slides/slide1.xml')))
  const cellsFew = scFew.tables[0].rows.map((row) => row.cells.map((c) => c.text))
  ok('少行：模板多余行被清空（不残留旧行）', JSON.stringify(cellsFew) === JSON.stringify([['新表头A', '新表头B'], ['仅一行', '仅值'], ['', '']]), JSON.stringify(cellsFew))
  ok('少行：有可见告警', rFew.warnings.some((w) => /多余行已清空/.test(w)), JSON.stringify(rFew.warnings))

  const workMore = await fixture('surg-more', {
    deck: surgDeck(['pages/01.yaml']), pages: { 'pages/01.yaml': surgWorkPage(['新表头A', '新表头B'], [['行1', '1'], ['行2', '2'], ['行3', '3']]) },
  })
  const rMore = await surgicalPatch({ template: tplOut, deckDir: workMore, out: join(root, 'surg-more.pptx') })
  ok('多行：告警“多余行未注入”', rMore.warnings.some((w) => /多余行未注入/.test(w)), JSON.stringify(rMore.warnings))

  // 匹配阈值：远距离不配对并返回 unmatched
  const slots = [
    { name: 's1', x: 0, y: 0, w: 100, h: 40 },
    { name: 's2', x: 500, y: 100, w: 100, h: 40 },
  ]
  const items = [
    { id: 'a', bounds: { x: 0, y: 0, w: 100, h: 40 }, content: { text: '近' } },
    { id: 'far', bounds: { x: 900, y: 400, w: 100, h: 40 }, content: { text: '远' } },
  ]
  const pairs = matchByDistance(slots, items)
  ok('匹配阈值：近配对、远不配对、unmatched 返回', pairs.length === 1 && pairs[0].item.id === 'a' && pairs.unmatchedSlots.length === 1 && pairs.unmatchedItems.length === 1 && pairs.unmatchedItems[0].id === 'far', JSON.stringify({ n: pairs.length, us: pairs.unmatchedSlots.map((s) => s.name), ui: pairs.unmatchedItems.map((i) => i.id) }))

  // surgicalPatch 远端元素 → 模板槽未匹配 + item 未注入 + warnings
  const workFar = await fixture('surg-far', {
    deck: surgDeck(['pages/01.yaml']), pages: {
      'pages/01.yaml': [
        'pageType: content', 'elements:',
        '  - elementId: farText', '    elementType: text', '    bounds: [900, 400, 100, 40]', '    content: {text: "远处元素", fontSize: 16, color: "#222222"}',
      ],
    },
  })
  const outFar = join(root, 'surg-far.pptx')
  const rFar = await surgicalPatch({ template: tplOut, deckDir: workFar, out: outFar })
  const scFar = scanSlideXml(decodeXml(zipRead(await readFile(outFar)).get('ppt/slides/slide1.xml')))
  ok('未匹配：模板标题保留、远端文本不注入', scFar.slots.some((s) => s.text === '模板标题') && !scFar.slots.some((s) => s.text === '远处元素'), scFar.slots.map((s) => s.text).join('|'))
  ok('未匹配：warnings 含“未匹配”，unmatchedSlots/Items 非空', rFar.warnings.some((w) => /未匹配/.test(w)) && rFar.unmatchedSlots.length >= 1 && rFar.unmatchedItems.some((x) => x.id === 'farText'), JSON.stringify({ w: rFar.warnings, slots: rFar.unmatchedSlots.map((x) => x.name), items: rFar.unmatchedItems.map((x) => x.id) }))

  // 多 run + 换行直接 XML probe
  const xml = '<p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="multi"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="508000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1600"/><a:t>旧标题</a:t></a:r><a:r><a:rPr lang="zh-CN" sz="1600" b="1"/><a:t>旧强调</a:t></a:r></a:p></p:txBody></p:sp></p:spTree>'
  const scanM = scanSlideXml(xml)
  const patched = patchSlideXml(xml, [{ slot: scanM.slots[0], item: { content: { text: '第一行\n第二行' } } }], [])
  const scanAfter = scanSlideXml(patched.xml)
  ok('surgical 多 run：显式 warning（仅保留首 run 样式）', patched.warnings.some((w) => /多 run/.test(w)), JSON.stringify(patched.warnings))
  ok('surgical 换行拆成两个 a:p 段落、无换行留在 a:t', scanAfter.slots[0]?.paragraphs?.length === 2 && !/<a:t[^>]*>[^<]*\n[^<]*<\/a:t>/.test(patched.xml), JSON.stringify({ paras: scanAfter.slots[0]?.paragraphs?.length, texts: scanAfter.slots[0]?.paragraphs?.map((p) => p.text), xml: patched.xml.slice(0, 400) }))
  ok('surgical 克隆段落保留样式（b="1" 仍在）且第一段变化', patched.xml.includes('b="1"') && scanAfter.slots[0]?.paragraphs?.[0]?.text === '第一行' && scanAfter.slots[0]?.paragraphs?.[1]?.text === '第二行', JSON.stringify(scanAfter.slots[0]?.paragraphs?.map((p) => p.text)))
})

// ---------- 4. blocks / schema ----------
const blocksDeck = (blocksYaml, pageYaml, useBlock = true) => [
  'version: 1', 'title: blocks', 'size: [960, 540]',
  'theme:', '  colors: {ink: "#222222", accent: "#3366CC", bg: "#FFFFFF"}', '  textStyles: {body: {fontSize: 16, color: "$ink"}}',
  'blocks:', ...blocksYaml, 'pages:', '  - pages/01.yaml', '',
].join('\n')
await section('blocks：嵌套组、预声明 bk1_*、重复 id、未引用坏块、themeRef、blocksExpanded', async () => {
  const goodBlocks = [
    '  card:', '    elements:',
    '      - elementId: t1', '        elementType: text', '        bounds: [10, 10, 100, 40]', '        content: {text: "块文本", style: "$body"}',
    '    groups:', '      - id: g1', '        members: [g2]', '      - id: g2', '        members: [t1]',
  ]
  const goodPage = [
    'pageType: content', 'background: "$bg"',
    'expectedOverlaps:', '  - pair: [panel, bk1_t1]', '    reason: "块内文字叠在面板上（测试）"',
    'expectedOutOfSafeArea: [bk1_t1]',
    'contrastExempt: [bk1_t1]',
    'elements:',
    '  - elementId: panel', '    elementType: shape', '    kind: rect', '    role: background', '    bounds: [50, 50, 400, 300]', '    fill: "$accent"', '    contains: [bk1_t1]',
    '  - elementId: badge', '    elementType: shape', '    kind: ellipse', '    role: background', '    bounds: [60, 60, 20, 20]', '    fill: "$ink"', '    badgeOf: bk1_t1',
    '  - elementId: line1', '    elementType: line', '    bounds: [50, 100, 200, 20]', '    points: [[110, 130], [50, 150]]',
    '    attach:', '      from: {ref: bk1_t1, side: right}', '      to: {ref: panel, side: left}',
    'blocks:', '  - name: card', '    at: [100, 100]',
  ]
  const goodDir = await fixture('blocks-good', { deck: blocksDeck(goodBlocks, goodPage), pages: { 'pages/01.yaml': goodPage } })
  let ctx = null
  const goodErr = await errText(async () => { ctx = await resolveDeck(goodDir) })
  ok('blocks 合法嵌套组 + 预声明 bk1_* 全链路 resolve 通过', !goodErr && !!ctx, goodErr)
  if (ctx) {
    ok('blocksExpanded resolveDeck 返回并按页记录', ctx.blocksExpanded?.get('pages/01.yaml')?.[0]?.name === 'card' && ctx.pages[0].blocks?.[0]?.name === 'card', JSON.stringify(ctx.pages[0].blocks))
    const r = await renderDeck(ctx, { out: 'preview' })
    const layout = r.layout
    ok('layout 快照输出 blocksExpanded', layout.pages[0].blocksExpanded?.[0]?.name === 'card', JSON.stringify(layout.pages[0].blocksExpanded))
    const v = verifyDeck(layout)
    ok('报告包含“块展开”行', v.text.includes('块展开') && v.text.includes('card'), v.text.slice(0, 300))
  }

  // 块内 $missing（themeRefCheck 对块展开结果重跑，并带 #blocks 诊断路径）
  const badBlocks = [
    '  badref:', '    elements:',
    '      - elementId: s', '        elementType: shape', '        kind: rect', '        bounds: [0, 0, 10, 10]', '        fill: "$nope"',
  ]
  const badPage = ['pageType: content', 'elements: []', 'blocks:', '  - name: badref', '    at: [10, 10]']
  const badDir = await fixture('blocks-badref', { deck: blocksDeck(badBlocks, badPage), pages: { 'pages/01.yaml': badPage } })
  const badErr = await errText(() => resolveDeck(badDir))
  ok('块内 $missing 颜色被 themeRefCheck 拒绝（保留 #blocks 诊断）', /\$nope/.test(badErr) && /#blocks\[0\]\.badref/.test(badErr), badErr)

  // 重复 id（页面已有 bk1_t1 + 块生成 bk1_t1）
  const dupPage = ['pageType: content', 'elements:', '  - elementId: bk1_t1', '    elementType: text', '    bounds: [10, 10, 50, 20]', '    content: {text: "已有", style: "$body"}', 'blocks:', '  - name: card', '    at: [100, 100]']
  const dupDir = await fixture('blocks-dup', { deck: blocksDeck(goodBlocks, dupPage), pages: { 'pages/01.yaml': dupPage } })
  const dupErr = await errText(() => resolveDeck(dupDir))
  ok('合并后重复 id（bk1_t1）被抓', /duplicate "bk1_t1"/.test(dupErr), dupErr)

  // 未引用坏块
  const unusedBlocks = ['  unusedBad:', '    elements:', '      - elementId: s', '        elementType: shape', '        kind: notAKind', '        bounds: [0, 0, 10, 10]']
  const plainPage = ['pageType: content', 'elements:', '  - elementId: t', '    elementType: text', '    bounds: [10, 10, 100, 40]', '    content: {text: "x", style: "$body"}']
  const unusedDir = await fixture('blocks-unused', { deck: blocksDeck(unusedBlocks, plainPage), pages: { 'pages/01.yaml': plainPage } })
  const unusedErr = await errText(() => resolveDeck(unusedDir))
  ok('未引用坏块被 validateDeck 校验（deck.blocks.unusedBad）且兼容 #blocks 诊断别名', /deck\.blocks\.unusedBad/.test(unusedErr) && /kind/.test(unusedErr) && /#blocks/.test(unusedErr), unusedErr)
})

// ---------- 5. schema / themeRef / letterSpacing ----------
await section('schema：notes/title/pageType/theme.grid/relationTolerance/background·chart.colors/letterSpacing', async () => {
  const base = { elements: [] }
  ok('notes 非字符串报错', valErr(() => validatePage({ ...base, notes: ['x'] }, 'p.yaml')).includes('notes'))
  ok('pageType 非字符串报错', valErr(() => validatePage({ ...base, pageType: 123 }, 'p.yaml')).includes('pageType'))
  ok('page.title 非字符串报错', valErr(() => validatePage({ ...base, title: { a: 1 } }, 'p.yaml')).includes('title'))
  ok('relationTolerance 非法数值报错', valErr(() => validatePage({ ...base, relationTolerance: { pad: -1, tol: 'x' } }, 'p.yaml')).includes('relationTolerance'))
  ok('relationTolerance 合法对象通过', valErr(() => validatePage({ ...base, relationTolerance: { pad: 2, tol: 1.5 } }, 'p.yaml')) === '')
  ok('theme.grid 非对象/坏 base 报错', valErr(() => validateDeck({ version: 1, size: [960, 540], theme: { grid: 'x' }, pages: ['p.yaml'] })).includes('theme.grid') && valErr(() => validateDeck({ version: 1, size: [960, 540], theme: { grid: { base: 'x' } }, pages: ['p.yaml'] })).includes('theme.grid.base'))
  ok('theme.grid 合法通过', valErr(() => validateDeck({ version: 1, size: [960, 540], theme: { grid: { base: 8 } }, pages: ['p.yaml'] })) === '')
  ok('letterSpacing 非数值报错', valErr(() => validatePage({ elements: [{ elementId: 't', elementType: 'text', bounds: [0, 0, 60, 20], content: { text: 'x', letterSpacing: '2px' } }] }, 'p.yaml')).includes('letterSpacing'))

  const bgDir = await fixture('schema-bg', {
    deck: deckBase(['pages/01.yaml']),
    pages: { 'pages/01.yaml': ['pageType: content', 'background: "$missing"', 'elements:', '  - elementId: t', '    elementType: text', '    bounds: [10, 10, 100, 40]', '    content: {text: "x", style: "$body"}'] },
  })
  const bgErr = await errText(() => resolveDeck(bgDir))
  ok('background $ref 缺失被 themeRefCheck 拒绝', /background/.test(bgErr) && /\$missing/.test(bgErr), bgErr)

  const chartDir = await fixture('schema-chart', {
    deck: deckBase(['pages/01.yaml']),
    pages: {
      'pages/01.yaml': [
        'pageType: content', 'elements:',
        '  - elementId: c', '    elementType: chart', '    bounds: [100, 100, 300, 200]', '    chart:',
        '      type: bar', '      colors: ["$missingColor"]', '      data: {cols: ["A", "B"], rows: [["x", 1]]}',
      ],
    },
  })
  const chartErr = await errText(() => resolveDeck(chartDir))
  ok('chart.colors $ref 缺失被 themeRefCheck 拒绝', /chart\.colors/.test(chartErr) && /\$missingColor/.test(chartErr), chartErr)

  // letterSpacing 全链路：度量 / CSS / OOXML
  ok('letterSpacing 计入 textWidth', textWidth('ab', { fontSize: 10, letterSpacing: 2 }) === 16 && textWidth('ab', { fontSize: 10 }) === 12, String(textWidth('ab', { fontSize: 10, letterSpacing: 2 })))
  const lsDir = await fixture('schema-ls', {
    deck: deckBase(['pages/01.yaml']),
    pages: { 'pages/01.yaml': ['pageType: content', 'elements:', '  - elementId: t', '    elementType: text', '    bounds: [60, 60, 600, 80]', '    content: {text: "AB", style: "$body", fontSize: 20, letterSpacing: 2}'] },
  })
  const lsCtx = await resolveDeck(lsDir)
  const lsR = await renderDeck(lsCtx, { out: 'preview' })
  const html = await readFile(join(lsDir, 'preview', lsR.htmlFiles?.[0] ?? ''), 'utf8').catch(() => '')
  const lsSlide = (() => { const l = lsR.layout.pages[0].elements.find((e) => e.id === 't'); return l })()
  ok('letterSpacing 进入 normalize 样式并输出 CSS', lsSlide?.style?.letterSpacing === 2 && html.includes('letter-spacing:2px'), 'style=' + lsSlide?.style?.letterSpacing + ' htmlHas=' + html.includes('letter-spacing:2px'))
  const lsOut = join(root, 'schema-ls.pptx')
  await exportPptx(lsCtx, { out: lsOut, engine: 'pptd' })
  const lsXml = decodeXml(zipRead(await readFile(lsOut)).get('ppt/slides/slide1.xml'))
  ok('letterSpacing 导出为 a:rPr@spc=200', /spc="200"/.test(lsXml), lsXml.slice(lsXml.indexOf('<a:rPr'), lsXml.indexOf('<a:rPr') + 160))
})

// ---------- 6. wrap:false / rotation / text-over-text / relationTolerance / groups depth / arrow ----------
await section('verify：wrap:false 垂直、旋转、text-over-text、relationTolerance、group-depth、arrow 豁免', async () => {
  const mt = measureText('a\nb\nc', { fontSize: 20, lineHeight: 1.2, wrap: false }, 100)
  const tm = textMetricsOf({ text: 'a\nb\nc' }, { fontSize: 20, lineHeight: 1.2, wrap: false }, 100, 30)
  ok('wrap:false 度量按段落计算高度/行宽', mt.lines === 3 && mt.heightPx === 72 && tm.overflowY === 42, JSON.stringify({ lines: mt.lines, h: mt.heightPx, oy: tm.overflowY }))

  const wrapPage = [
    'pageType: content', 'elements:', '  - elementId: tw', '    elementType: text', '    bounds: [10, 20, 100, 30]',
    '    content:', '      text: |-', '        第一行', '        第二行', '        第三行', '      fontSize: 16', '      wrap: false',
  ]
  const wrapDir = await fixture('wrap-vert', { deck: deckBase(['pages/01.yaml']), pages: { 'pages/01.yaml': wrapPage } })
  const wrapCtx = await resolveDeck(wrapDir)
  const wrapR = await renderDeck(wrapCtx, { out: 'preview' })
  const wrapV = verifyDeck(wrapR.layout)
  ok('wrap:false 多行垂直溢出 → text-overflow error', wrapV.errors.some((e) => e.code === 'text-overflow' && /垂直溢出/.test(e.message)), JSON.stringify(wrapV.errors.map((e) => e.message)))

  // 旋转 helper / rectOf / verify 出界与重叠
  const ro = rotatedRectAabb([0, 0, 100, 20], 90)
  ok('rotatedRectAabb 90° 旋转正确', Math.abs(ro.w - 20) < 1e-6 && Math.abs(ro.h - 100) < 1e-6 && Math.abs(ro.x - 40) < 1e-6 && Math.abs(ro.y + 40) < 1e-6, JSON.stringify(ro))
  const rr = rectOf({ elementType: 'shape', bounds: [0, 0, 100, 20], rotation: 90 })
  ok('relations.rectOf 使用旋转 AABB', Math.abs(rr.w - 20) < 1e-6 && Math.abs(rr.h - 100) < 1e-6, JSON.stringify(rr))

  const rotPage = {
    index: 0, name: 'rot', safeArea: null, overlapMode: 'declared', expectedOverlaps: [], expectedOutOfSafeArea: [], contrastExempt: [], groups: [],
    elements: [
      { id: 'rot', kind: 'shape', bounds: { x: 860, y: 200, w: 100, h: 100 }, rotation: 30, role: 'background', fill: '#3366CC' },
      { id: 'a', kind: 'shape', bounds: { x: 200, y: 200, w: 200, h: 20 }, rotation: 45, role: 'background', fill: '#3366CC' },
      { id: 'b', kind: 'shape', bounds: { x: 227, y: 173, w: 200, h: 20 }, rotation: 45, role: 'background', fill: '#3366CC' },
    ],
  }
  const vRot = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [rotPage] })
  ok('旋转后外接框越页 → out-of-page', vRot.errors.some((e) => e.code === 'out-of-page' && e.id === 'rot'), JSON.stringify(vRot.errors.map((e) => e.code + ':' + e.id)))
  ok('倒角薄条 AABB 重叠但 OBB 不重叠 → 不报重叠', obbIntersects({ x: 100, y: 200, w: 200, h: 20, rotation: 45 }, { x: 127, y: 173, w: 200, h: 20, rotation: 45 }, 1) === false && !vRot.errors.some((e) => (e.id && String(e.id).includes(' × ')) || ['unexpected-overlap', 'content-collision', 'overlap'].includes(e.code)), JSON.stringify(vRot.errors.map((e) => e.code + ':' + e.id)))

  // text-over-text role 覆盖
  const mkText = (id, role) => ({ id, kind: 'text', bounds: { x: 100, y: 100, w: 300, h: 60 }, ...(role ? { role } : {}), style: { fontSize: 18, lineHeight: 1.2, color: '#222', wrap: true }, content: { text: 'x' }, metrics: { overflowY: 0, overflowX: 0 } })
  const totPage = (roles, extra = {}) => ({ index: 0, name: 'tot', safeArea: null, overlapMode: 'declared', expectedOverlaps: [], expectedOutOfSafeArea: [], contrastExempt: [], groups: roles.length > 2 ? [{ id: 'g', members: ['a', 'b'] }] : [], elements: [mkText('a', roles[0]), mkText('b', roles[1])], ...extra })
  const vTot = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [totPage(['decoration', 'content'])] })
  const vPlainTot = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [totPage([undefined, undefined])] })
  ok('text×text 普通内容保持旧错误码 content-collision（兼容现有 smoke/下游）', vPlainTot.errors.some((e) => e.code === 'content-collision') && !vPlainTot.errors.some((e) => e.code === 'text-over-text'), JSON.stringify(vPlainTot.errors.map((e) => e.code)))
  ok('text-over-text：role=decoration 也不能吞掉文本互压', vTot.errors.some((e) => e.code === 'text-over-text') && vTot.errors.filter((e) => e.code === 'text-over-text').length === 1 && vTot.warns.every((w) => w.code !== 'text-over-text'), JSON.stringify(vTot.errors.map((e) => e.code)))
  const vTotDecl = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [totPage(['background', 'content'], { expectedOverlaps: [{ pair: ['a', 'b'], reason: '测试' }] })] })
  ok('text-over-text：声明 expectedOverlaps 也不能把它变 confirmed', vTotDecl.errors.some((e) => e.code === 'text-over-text') && vTotDecl.errors.filter((e) => e.code === 'text-over-text').length === 1, JSON.stringify(vTotDecl.errors.map((e) => e.code)))
  const vTotStruct = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [totPage(['decoration', 'content'], { groups: [{ id: 'g', members: ['a', 'b'] }] })] })
  ok('text-over-text：结构页也不重复计数（主循环 error，checkDiagram 跳过）', vTotStruct.errors.filter((e) => e.code === 'text-over-text').length === 1, JSON.stringify(vTotStruct.errors.map((e) => e.code)))

  // relationTolerance 经 layout 快照生效
  const rtPage = (withTol) => [
    'pageType: content',
    ...(withTol ? ['relationTolerance: {pad: 20}'] : []),
    'expectedOverlaps:', '  - pair: [panel, child]', '    reason: "包含关系测试"',
    'elements:',
    '  - elementId: panel', '    elementType: shape', '    kind: rect', '    role: background', '    bounds: [100, 100, 400, 300]', '    fill: "$accent"', '    contains: [child]',
    '  - elementId: child', '    elementType: shape', '    kind: rect', '    role: background', '    bounds: [110, 110, 50, 50]', '    fill: "$accent"',
  ]
  const rtDirOk = await fixture('rt-ok', { deck: deckBase(['pages/01.yaml']), pages: { 'pages/01.yaml': rtPage(false) } })
  const rtDirPad = await fixture('rt-pad', { deck: deckBase(['pages/01.yaml']), pages: { 'pages/01.yaml': rtPage(true) } })
  const rtCtxOk = await resolveDeck(rtDirOk)
  const rtCtxPad = await resolveDeck(rtDirPad)
  const rtROk = await renderDeck(rtCtxOk, { out: 'preview' })
  const rtRPad = await renderDeck(rtCtxPad, { out: 'preview' })
  ok('relationTolerance 写入 layout 快照', rtRPad.layout.pages[0].relationTolerance?.pad === 20 && rtROk.layout.pages[0].relationTolerance === undefined, JSON.stringify(rtRPad.layout.pages[0].relationTolerance))
  const vRtOk = verifyDeck(rtROk.layout)
  const vRtPad = verifyDeck(rtRPad.layout)
  ok('relationTolerance 经快照生效：默认 pad 通过、pad=20 报 relation-invalid', !vRtOk.errors.some((e) => e.code === 'relation-invalid') && vRtPad.errors.some((e) => e.code === 'relation-invalid' && /pad|内缩|包含|contains/i.test(e.message)), JSON.stringify({ ok: vRtOk.errors.map((e) => e.code), pad: vRtPad.errors.map((e) => e.code + ':' + e.message.slice(0, 60)) }))

  // groups 深度 >3 warning
  const shape = { id: 'e', kind: 'shape', bounds: { x: 100, y: 100, w: 30, h: 30 }, role: 'background', fill: '#3366CC' }
  const depthPage = (n) => {
    const groups = []
    for (let i = 1; i <= n; i++) groups.push({ id: 'g' + i, members: [i < n ? 'g' + (i + 1) : 'e'] })
    return { index: 0, name: 'depth', safeArea: null, overlapMode: 'declared', expectedOverlaps: [], expectedOutOfSafeArea: [], contrastExempt: [], groups, elements: [shape] }
  }
  const vDepth4 = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [depthPage(4)] })
  const vDepth3 = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [depthPage(3)] })
  ok('groups 嵌套 4 层 → warning group-depth（非 error）', vDepth4.warns.some((w) => w.code === 'group-depth' && /4/.test(w.message)) && !vDepth4.errors.some((e) => e.code === 'group-depth'), JSON.stringify(vDepth4.warns.map((w) => w.code + ':' + w.message)))
  ok('groups 嵌套 3 层 → 不触发 group-depth', !vDepth3.warns.some((w) => w.code === 'group-depth'), JSON.stringify(vDepth3.warns.map((w) => w.code)))

  // arrow-not-on-edge 豁免
  const lineEl = (extra = {}) => ({ id: 'l1', kind: 'line', bounds: { x: 100, y: 100, w: 100, h: 50 }, points: [[100, 100], [200, 100], [200, 150]], arrow: true, line: { color: '#000000', width: 1 }, ...extra })
  const arrowPage = (extra) => ({ index: 0, name: 'arrow', safeArea: null, overlapMode: 'declared', expectedOverlaps: [], expectedOutOfSafeArea: [], contrastExempt: [], groups: [], elements: [lineEl(extra)] })
  const vArrow = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [arrowPage({ roleReason: '刻意留空' })] })
  const vArrowDec = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [arrowPage({ role: 'decoration' })] })
  const vArrowCtl = verifyDeck({ size: { width: 960, height: 540 }, theme: null, pages: [arrowPage({})] })
  ok('arrow-not-on-edge：roleReason 豁免', !vArrow.warns.some((w) => w.code === 'arrow-not-on-edge'), JSON.stringify(vArrow.warns.map((w) => w.code)))
  ok('arrow-not-on-edge：role=decoration 豁免', !vArrowDec.warns.some((w) => w.code === 'arrow-not-on-edge'), JSON.stringify(vArrowDec.warns.map((w) => w.code)))
  ok('arrow-not-on-edge：未声明的脱靶线仍告警（对照）', vArrowCtl.warns.some((w) => w.code === 'arrow-not-on-edge'), JSON.stringify(vArrowCtl.warns.map((w) => w.code)))
})

await rm(root, { recursive: true, force: true }).catch(() => {})
console.log('\n==== verify-silent-data 结果：' + pass + ' 通过 / ' + fails.length + ' 失败 ====')
if (fails.length) { console.log('失败项：'); fails.forEach((f) => console.log(' - ' + f)); process.exit(1) }
