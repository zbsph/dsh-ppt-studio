#!/usr/bin/env node
/**
 * 1.3.0 §7.6 同源（parity）专项回归：预览 HTML / 校验 / 导出 OOXML 逐属性对照。
 * 覆盖：文本默认字体栈/字色、显式 lineHeight→lnSpc、letterSpacing→spc、auto-fit 预览=导出、
 * wrap:false 预览不折行与垂直溢出、表格 fixed/无边框/表头色+bold/padding/等宽列/等高行、
 * notchedRightArrow/roundRect/chevron/parallelogram/flowchartTerminator、shape dash、custGeom gradient+alpha+rotation/dash、
 * 旋转几何（verify 出界 AABB）、measured.json inputsHash/stale/缺测页/缺元素/旧文件、
 * 图表 vector 几何（预览 SVG ↔ chartSp OOXML）与原生图表字体/文字色。
 * 临时目录在 os.tmpdir；不写 examples/preview。
 */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolveDeck } from '../lib/pptd/schema.js'
import { renderDeck } from '../lib/pptd/render-html.js'
import { exportPptx } from '../lib/pptd/export-pptx.js'
import { zipRead } from '../lib/zips.js'
import { verifyDeck, analyzePage, measuredCrossCheck } from '../lib/verify.js'
import { normalizePage } from '../lib/pptd/layout.js'
import { measureLayout, findEdge } from '../lib/measurement.js'

let pass = 0
const fails = []
function ok(label, cond, detail) {
  if (cond) { pass++; console.log('✓ ' + label + (detail ? ' — ' + String(detail).slice(0, 200) : '')) }
  else { fails.push(label + (detail ? ' — ' + String(detail).slice(0, 300) : '')); console.log('✗ ' + label + (detail ? ' — ' + String(detail).slice(0, 300) : '')) }
}
async function section(name, fn) {
  console.log('\n== ' + name + ' ==')
  try { await fn() } catch (e) { fails.push(name + ' 区块异常: ' + (e && e.stack ? e.stack : e)); console.log('✗ 区块异常 ' + name + ' — ' + (e && e.stack ? e.stack : e)) }
}
const work = await mkdtemp(join(tmpdir(), 'dsh-ppt-parity-'))
const num = (s) => Number(s)
const near = (a, b, tol) => Math.abs(a - b) <= (tol === undefined ? 0.06 : tol)
function snippet(html, id) {
  const at = html.indexOf('id="' + id + '"')
  if (at < 0) return ''
  const start = html.lastIndexOf('<', at)
  const tail = html.slice(start)
  if (tail.startsWith('<svg')) return tail.slice(0, tail.indexOf('</svg>') + 6)
  if (tail.startsWith('<table')) return tail.slice(0, tail.indexOf('</table>') + 8)
  // 虚线 shape 的 HTML 是「外层定位 div + 内层填充 div + SVG 描边」；仅当内层紧邻首标签时才按双层 div 截取。
  if (tail.startsWith('<div') && tail.slice(tail.indexOf('>') + 1).startsWith('<div style="position:absolute;left:0;top:0;width:100%;height:100%;')) {
    const end = tail.indexOf('</div></div>')
    return end >= 0 ? tail.slice(0, end + 12) : tail.slice(0, 3000)
  }
  return tail.slice(0, tail.indexOf('</div>') + 6)
}
function segOf(xml, id) {
  const i = xml.indexOf('name="' + id + '"')
  if (i < 0) return ''
  const starts = [xml.lastIndexOf('<p:sp>', i), xml.lastIndexOf('<p:cxnSp>', i), xml.lastIndexOf('<p:graphicFrame>', i)]
  const a = Math.max.apply(null, starts)
  let close = '</p:sp>'
  if (a === starts[1]) close = '</p:cxnSp>'
  else if (a === starts[2]) close = '</p:graphicFrame>'
  const b = xml.indexOf(close, i)
  return b < 0 ? xml.slice(a) : xml.slice(a, b + close.length)
}

try {
  // ── 夹具：文本 / 表格 / 形状 / 图表 ──────────────────────────────────────
  const deckDir = join(work, 'deck')
  await mkdir(join(deckDir, 'pages'), { recursive: true })
  await writeFile(join(deckDir, 'deck.yaml'), [
    'version: 1', 'title: parity-deck', 'size: [960, 540]',
    'theme:',
    '  colors: {ink: "#1F2937", primary: "#2563EB"}',
    '  minFontSize: 10',
    '  textStyles:',
    '    body: {fontSize: 16, color: "$ink"}',
    'pages:',
    '  - pages/01.yaml',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(deckDir, 'pages', '01.yaml'), [
    'pageType: content', 'elements:',
    '  - elementId: t-def', '    elementType: text', '    bounds: [40, 30, 300, 40]', '    content: {text: "默认 Default 字体"}',
    '  - elementId: t-lh', '    elementType: text', '    bounds: [40, 80, 300, 60]', '    content: {text: "line1\\nline2", fontSize: 16, lineHeight: 1.5, letterSpacing: 2, color: "#2563EB", fontFamily: "Arial"}',
    '  - elementId: t-wrap', '    elementType: text', '    bounds: [40, 150, 80, 20]', '    content: {text: "alpha beta gamma delta epsilon zeta eta theta iota kappa\\nsecond line", fontSize: 14, wrap: false}',
    '  - elementId: t-fit', '    elementType: text', '    bounds: [400, 30, 150, 40]', '    content: {text: "这是一段很长很长很长很长很长很长的会自动溢出并被缩字的文本内容用于测试下限", fontSize: 18}',
    '  - elementId: tbl', '    elementType: table', '    bounds: [40, 220, 400, 100]', '    cols: [指标, 值]', '    rows: [["甲", "1"], ["乙", "2"]]',
    '  - elementId: sh-notch', '    elementType: shape', '    kind: notchedRightArrow', '    bounds: [480, 30, 160, 60]', '    fill: "#2563EB"',
    '  - elementId: sh-round', '    elementType: shape', '    kind: roundRect', '    bounds: [480, 110, 200, 100]', '    fill: "#F59E0B"', '    line: {color: "#1F2937", width: 2, dash: "dash"}',
    '  - elementId: sh-chev', '    elementType: shape', '    kind: chevron', '    bounds: [700, 110, 100, 60]', '    fill: "#10B981"',
    '  - elementId: sh-para', '    elementType: shape', '    kind: parallelogram', '    bounds: [700, 190, 120, 60]', '    fill: "#F59E0B"',
    '  - elementId: sh-term', '    elementType: shape', '    kind: flowchartTerminator', '    bounds: [480, 230, 200, 60]', '    fill: "#8B5CF6"',
    '  - elementId: cg-grad', '    elementType: shape', '    kind: custGeom', '    bounds: [700, 260, 180, 100]', '    rotation: 20',
    '    fill:', '      type: gradient', '      angle: 45', '      stops: [{pos: 0, color: "#2563EB"}, {pos: 100, color: "#F59E0B", alpha: 40}]',
    '    line: {color: "#1F2937", width: 2, dash: "dash"}',
    '    path: {w: 100000, h: 100000, commands: [{cmd: moveTo, pts: [[0, 0]]}, {cmd: lnTo, pts: [[100000, 0]]}, {cmd: lnTo, pts: [[100000, 100000]]}, {cmd: close}]}',
    '  - elementId: ch-bar', '    elementType: chart', '    bounds: [20, 380, 220, 140]', '    chart: {type: bar, render: vector, data: {cols: [分类, 值], rows: [[A, 10], [B, 20], [C, 30]]}}',
    '  - elementId: ch-line', '    elementType: chart', '    bounds: [250, 380, 220, 140]', '    chart: {type: line, render: vector, data: {cols: [分类, 值], rows: [[A, 1], [B, 3], [C, 2]]}}',
    '  - elementId: ch-pie', '    elementType: chart', '    bounds: [480, 380, 220, 140]', '    chart: {type: pie, render: vector, data: {cols: [分类, 值], rows: [[A, 2], [B, 3], [C, 5]]}}',
    '  - elementId: ch-nat', '    elementType: chart', '    bounds: [710, 380, 220, 140]', '    chart: {type: bar, data: {cols: [分类, 值], rows: [[A, 10], [B, 20], [C, 30]]}}',
    '',
  ].join('\n'), 'utf8')

  const ctx = await resolveDeck(deckDir)
  const rr = await renderDeck(ctx, {})
  const html = await readFile(join(rr.outDir, rr.htmlFiles[0]), 'utf8')
  const layout = JSON.parse(await readFile(join(rr.outDir, 'layout.json'), 'utf8'))
  const layer = layout.pages[0].elements
  const exp = await exportPptx(ctx, { out: join(work, 'parity.pptx') })
  const files = zipRead(await readFile(exp.file))
  const s1 = files.get('ppt/slides/slide1.xml').toString('utf8')
  const norm = normalizePage(ctx.pages[0], ctx)

  await section('文本：默认字体栈/字色、显式 lineHeight/letterSpacing、auto-fit、wrap:false', async () => {
    const d = snippet(html, 't-def')
    ok('预览默认字体栈 = Calibri/Microsoft YaHei（对齐导出 theme minorFont）', d.includes("font-family:Calibri, 'Microsoft YaHei', sans-serif"), d.slice(0, 220))
    ok('预览默认文字色 = #000000（对齐导出默认 srgbClr 000000，原 #111 已改）', d.includes('color:#000000'), d.slice(0, 200))
    const xd = segOf(s1, 't-def')
    ok('导出默认文本不写 latin/ea typeface、不写 lnSpc、不写 spc（保字节门槛）', xd.length > 0 && !/<a:latin /.test(xd) && !/<a:ea /.test(xd) && !/<a:lnSpc>/.test(xd) && !/ spc=/.test(xd), xd.slice(0, 260))
    ok('导出默认文字色 = 000000（srgbClr val="000000"）', /<a:srgbClr val="000000"\/>/.test(xd), xd.slice(0, 220))
    ok('主题 minorFont 仍是 Calibri / Microsoft YaHei', files.get('ppt/theme/theme1.xml').toString('utf8').includes('<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/>'))

    const lh = snippet(html, 't-lh')
    ok('预览显式 lineHeight=1.5 生效（line-height:1.5）', lh.includes('line-height:1.5'), lh.slice(0, 240))
    ok('预览显式 letterSpacing=2 生效（letter-spacing:2px）', lh.includes('letter-spacing:2px'), lh.slice(0, 240))
    ok('预览显式 fontFamily=Arial 优先于默认字体栈', lh.includes('font-family:Arial'), lh.slice(0, 240))
    const xl = segOf(s1, 't-lh')
    ok('导出显式 lineHeight → a:pPr/a:lnSpc/a:spcPct val="150000"', xl.includes('<a:lnSpc><a:spcPct val="150000"/></a:lnSpc>'), xl.slice(0, 300))
    ok('导出显式 letterSpacing=2 → a:rPr spc="200"', xl.includes('spc="200"'), xl.slice(0, 260))
    const nlh = norm.find((e) => e.id === 't-lh')
    ok('归一层标记 lineHeightExplicit（显式）而默认文本无该标记', nlh.style.lineHeightExplicit === true && norm.find((e) => e.id === 't-def').style.lineHeightExplicit === undefined, JSON.stringify(nlh.style))

    const wl = snippet(html, 't-wrap')
    ok('预览 wrap:false → white-space:pre + word-break:normal（不再 pre-wrap 折行）', wl.includes('white-space:pre;word-break:normal'), wl.slice(0, 260))
    ok('预览 wrap:false 不出现 white-space:pre-wrap', !wl.includes('white-space:pre-wrap'), wl.match(/white-space:[^;]*/g) ? wl.match(/white-space:[^;]*/g).join(',') : wl.slice(0, 200))
    const xw = segOf(s1, 't-wrap')
    ok('导出 wrap:false → bodyPr wrap="none"（与预览 pre 对称）', xw.includes('wrap="none"'), xw.slice(0, 200))
    const lw = layer.find((e) => e.id === 't-wrap')
    ok('layout 估算 wrap:false 多段：lines=2（显式 \\n 计段落）', lw.metrics.lines === 2 && lw.metrics.textH > 0, JSON.stringify(lw.metrics))
    const vw = verifyDeck(rr.layout)
    const ew = vw.errors.find((e) => e.id === 't-wrap' && e.code === 'text-overflow')
    ok('verify wrap:false：水平/垂直溢出都报 text-overflow（原只判水平）', !!ew && /wrap=false/.test(ew.message) && /垂直溢出/.test(ew.message) && /水平溢出/.test(ew.message), ew ? ew.message : JSON.stringify(vw.errors.map((e) => e.code + ':' + e.id)))

    const lf = layer.find((e) => e.id === 't-fit')
    ok('layout auto-fit：fitFontSize/autoFit 落盘（minFontSize=10 触发 floorHit）', lf.fitFontSize === 10 && lf.autoFit && lf.autoFit.from === 18 && lf.autoFit.to === 10 && lf.autoFit.floorHit === true, JSON.stringify({ fitFontSize: lf.fitFontSize, autoFit: lf.autoFit }))
    const wf = snippet(html, 't-fit')
    ok('预览 auto-fit 使用 fitFontSize（font-size:10px，与导出一致）', wf.includes('font-size:10px'), wf.slice(0, 220))
    const xf = segOf(s1, 't-fit')
    ok('导出 auto-fit sz 使用同一结果（sz="1000"）', xf.includes('sz="1000"'), xf.slice(0, 200))
    ok('导出 report.autoFit 保留且与 layout 一致（t-fit 18→10 floorHit）', exp.autoFit.length === 1 && exp.autoFit[0].id === 't-fit' && exp.autoFit[0].from === 18 && exp.autoFit[0].to === 10 && exp.autoFit[0].floorHit === true, JSON.stringify(exp.autoFit))
    const df = snippet(html, 't-def')
    ok('未溢出文本不缩字（默认预览 18px / 导出 sz="1800" / 不在 autoFit）', df.includes('font-size:18px') && segOf(s1, 't-def').includes('sz="1800"') && !exp.autoFit.some((a) => a.id === 't-def'))
    ok('导出 parity.ok=true（表/线/媒体/文本/图表计数与内容自证）', exp.parity && exp.parity.ok === true, exp.parity ? JSON.stringify({ tables: exp.parity.tablesExp + '/' + exp.parity.tablesOut, textMissing: exp.parity.textMissing, charts: exp.parity.chartsExp + '/' + exp.parity.chartsOut }) : 'no parity')
  })

  await section('表格：预览 HTML 与导出 OOXML 同口径', async () => {
    const hb = snippet(html, 'tbl')
    ok('预览表格 table-layout:fixed / border-collapse:collapse', hb.includes('table-layout:fixed') && hb.includes('border-collapse:collapse'), hb.slice(0, 260))
    ok('预览表格默认字体栈 + 文字色 #1F2937 + line-height:1.2', hb.includes("font-family:Calibri, 'Microsoft YaHei', sans-serif") && hb.includes('color:#1F2937') && hb.includes('line-height:1.2'), hb.slice(0, 280))
    ok('预览表格不再有 1px 全边框（无 border:1px solid）', !hb.includes('border:1px solid') && !hb.includes('border:1px'), hb.slice(0, 280))
    ok('预览表头 td = DDEBF7 + bold + padding 1.8px 3.6px', /<td style="padding:1\.8px 3\.6px;font-size:11px;vertical-align:middle;background:#DDEBF7;font-weight:bold;">指标<\/td>/.test(hb), hb.slice(0, 450))
    ok('预览正文 td 无表头底色/加粗', /<td style="padding:1\.8px 3\.6px;font-size:11px;vertical-align:middle;">甲<\/td>/.test(hb), hb.slice(0, 500))
    ok('预览行高固定（3 行 = 表头+2 数据 → height:33.33px）', hb.includes('<tr style="height:33.33px">') && (hb.match(/<tr style="height:33\.33px">/g) || []).length === 3, hb.slice(0, 500))
    const xb = segOf(s1, 'tbl')
    ok('导出表格 graphicFrame 含 tableStyleId 且无嵌套 p:xfrm', xb.includes('<a:tableStyleId>') && !xb.includes('<p:xfrm><a:xfrm>'), xb.slice(0, 240))
    const gridW = [...xb.matchAll(/<a:gridCol w="(\d+)"\/>/g)].map((m) => Number(m[1]))
    const rowH = [...xb.matchAll(/<a:tr h="(\d+)"\/?>/g)].map((m) => Number(m[1]))
    ok('导出等宽列（2 列 gridCol 相等）与等高行（3 行 tr 相等）', gridW.length === 2 && gridW[0] === gridW[1] && rowH.length === 3 && rowH[0] === rowH[1] && rowH[1] === rowH[2], JSON.stringify({ gridW, rowH }))
    ok('导出表格列宽/行高 == 预览 bounds（400x100 / 3 行）', near(gridW[0] * 2 / 12700, 400, 0.05) && near(rowH[0] / 12700, 100 / 3, 0.05), JSON.stringify({ w: gridW[0] * 2 / 12700, h: rowH[0] / 12700 }))
    ok('导出无边框（lnL/R/T/B=noFill）+ 表头 DDEBF7+bold + 1F2937 + mar 45720/22860', (xb.match(/<a:noFill\/>/g) || []).length >= 4 && xb.includes('<a:srgbClr val="DDEBF7"/>') && / b="1"/.test(xb) && xb.includes('<a:srgbClr val="1F2937"/>') && xb.includes('l="45720" r="45720" t="22860" b="22860"'), xb.slice(0, 500))
  })

  await section('形状：notchedRightArrow / roundRect / chevron / parallelogram / flowchartTerminator / shape dash', async () => {
    const hn = snippet(html, 'sh-notch')
    ok('notchedRightArrow 预览有 clip-path polygon（不再退化为矩形）', hn.includes('clip-path:polygon('), hn.slice(0, 240))
    ok('notchedRightArrow 导出 prst 直通', segOf(s1, 'sh-notch').includes('prst="notchedRightArrow"'), segOf(s1, 'sh-notch').slice(0, 200))
    const hr = snippet(html, 'sh-round')
    ok('roundRect 预览半径=短边 8%（min(200,100)*0.08=8.00px）且 SVG rx=8', hr.includes('border-radius:8.00px') && hr.includes('rx="8.00"'), hr.slice(0, 300))
    ok('导出 roundRect adj=8000', segOf(s1, 'sh-round').includes('fmla="val 8000"'), segOf(s1, 'sh-round').slice(0, 240))
    ok('shape line.dash 预览画虚线（stroke-dasharray="8 6"）', hr.includes('stroke-dasharray="8 6"'), hr.slice(0, 400))
    ok('shape line.dash 导出 prstDash val="dash"', segOf(s1, 'sh-round').includes('<a:prstDash val="dash"/>'), segOf(s1, 'sh-round').slice(0, 360))
    ok('归一层透传 shape line.dash（sh-round line.dash=dash）', norm.find((e) => e.id === 'sh-round').line.dash === 'dash', JSON.stringify(norm.find((e) => e.id === 'sh-round').line))
    const hc = snippet(html, 'sh-chev')
    ok('chevron 预览 25%（0 0,75% 0,100% 50%,75% 100%,0 100%,25% 50%）+ 导出 adj=25000', hc.includes('clip-path:polygon(0 0,75% 0,100% 50%,75% 100%,0 100%,25% 50%)') && segOf(s1, 'sh-chev').includes('fmla="val 25000"'), hc.slice(0, 220))
    const hp = snippet(html, 'sh-para')
    ok('parallelogram 预览 25%（25% 0,100% 0,75% 100%,0 100%）+ 导出 adj=25000', hp.includes('clip-path:polygon(25% 0,100% 0,75% 100%,0 100%)') && segOf(s1, 'sh-para').includes('fmla="val 25000"'), hp.slice(0, 220))
    const ht = snippet(html, 'sh-term')
    ok('flowchartTerminator 预览半圆端（min(200,60)/2=30px）+ 导出 prst', ht.includes('border-radius:30.00px') && segOf(s1, 'sh-term').includes('prst="flowchartTerminator"'), ht.slice(0, 240))
  })

  await section('custGeom：SVG gradient(+alpha)/rotation/dash 与导出一致', async () => {
    const hc = snippet(html, 'cg-grad')
    ok('custGeom 渐变用 SVG <linearGradient>（不再单色近似）', hc.includes('<linearGradient') && hc.includes('fill="url(#cg-cg-grad)"'), hc.slice(0, 360))
    ok('custGeom alpha stop → stop-opacity="0.4"', hc.includes('stop-opacity="0.4"'), hc.slice(0, 360))
    ok('custGeom 不把 linear-gradient(...) 塞进 SVG fill', !/fill="linear-gradient/.test(hc) && !hc.includes('fill="linear-gradient'), hc.slice(0, 300))
    ok('custGeom 预览应用 rotation（transform:rotate(20deg)）', hc.includes('transform:rotate(20deg)'), hc.slice(0, 260))
    ok('custGeom shape dash 预览 stroke-dasharray="8 6"', hc.includes('stroke-dasharray="8 6"'), hc.slice(0, 360))
    const xc = segOf(s1, 'cg-grad')
    ok('导出 custGeom = gradFill + rot=1200000 + prstDash', xc.includes('<a:gradFill') && xc.includes('rot="1200000"') && xc.includes('<a:prstDash val="dash"/>'), xc.slice(0, 420))
    ok('导出 custGeom 渐变 alpha（srgbClr F59E0B 内 a:alpha val=40000）', /<a:srgbClr val="F59E0B"><a:alpha val="40000"\/><\/a:srgbClr>/.test(xc), xc.slice(0, 420))
    ok('layout 快照 cg-grad rotation=20（rotation 字段完整）', layer.find((e) => e.id === 'cg-grad').rotation === 20, JSON.stringify(layer.find((e) => e.id === 'cg-grad')))
  })

  await section('校验：旋转出界按旋转后 AABB', async () => {
    const f = analyzePage({ pageNo: 1, elements: [{ id: 'r', kind: 'shape', bounds: { x: 30, y: 20, w: 900, h: 20 }, rotation: 45, metrics: {} }] }, { width: 960, height: 540 })
    ok('900x20 在 y=20 旋转 45°（视觉 AABB 超出页顶）→ out-of-page error', f.some((x) => x.code === 'out-of-page' && x.severity === 'error' && x.id === 'r'), JSON.stringify(f.map((x) => x.code + ':' + x.id)))
    const f0 = analyzePage({ pageNo: 1, elements: [{ id: 'r0', kind: 'shape', bounds: { x: 30, y: 20, w: 900, h: 20 }, rotation: 0, metrics: {} }] }, { width: 960, height: 540 })
    ok('rotation=0 同几何不报 out-of-page（负对照）', !f0.some((x) => x.code === 'out-of-page'), JSON.stringify(f0.map((x) => x.code)))
  })

  await section('图表：vector 预览几何 ↔ chartSp OOXML；原生字体/文字色', async () => {
    const chartRoot = "style=\"display:block;font-family:Calibri, 'Microsoft YaHei', sans-serif\""
    const barHtml = snippet(html, 'ch-bar')
    ok('vector bar 预览 SVG 根带默认字体栈', barHtml.includes(chartRoot), barHtml.slice(0, 200))
    const barRect = /<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/.exec(barHtml)
    const barSeg = segOf(s1, 'ch-bar-b0-0')
    const barXfrm = /<a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(barSeg)
    ok('vector bar 第 1 柱：预览 rect ↔ 导出 xfrm 坐标一致（相对图表元素）', !!barRect && !!barXfrm && near(num(barRect[1]), num(barXfrm[1]) / 12700 - 20) && near(num(barRect[2]), num(barXfrm[2]) / 12700 - 380) && near(num(barRect[3]), num(barXfrm[3]) / 12700) && near(num(barRect[4]), num(barXfrm[4]) / 12700), JSON.stringify({ rect: barRect && barRect.slice(1, 5), xfrmPx: barXfrm ? [num(barXfrm[1]) / 12700 - 20, num(barXfrm[2]) / 12700 - 380, num(barXfrm[3]) / 12700, num(barXfrm[4]) / 12700] : null }))
    const lineHtml = snippet(html, 'ch-line')
    const circle = /<circle cx="([\d.-]+)" cy="([\d.-]+)" r="([\d.-]+)"/.exec(lineHtml)
    const dotSeg = segOf(s1, 'ch-line-d0-0')
    const dotXfrm = /<a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(dotSeg)
    ok('vector line 首点：预览 circle r=2.5 ↔ 导出 5x5 椭圆同圆心/半径', !!circle && !!dotXfrm && num(circle[3]) === 2.5 && near(num(circle[1]), num(dotXfrm[1]) / 12700 - 250 + 2.5) && near(num(circle[2]), num(dotXfrm[2]) / 12700 - 380 + 2.5) && near(num(dotXfrm[3]) / 12700, 5) && near(num(dotXfrm[4]) / 12700, 5), JSON.stringify({ circle: circle && circle.slice(1, 4), dot: dotXfrm && dotXfrm.slice(1, 5) }))
    const pieHtml = snippet(html, 'ch-pie')
    const arc = /<path d="M([\d.-]+),([\d.-]+) L/.exec(pieHtml)
    const pieSeg = segOf(s1, 'ch-pie-p0')
    const pieXfrm = /<a:off x="(-?\d+)" y="(-?\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/.exec(pieSeg)
    const pieR = pieXfrm ? num(pieXfrm[3]) / 12700 / 2 : 0
    ok('vector pie 首扇区：预览圆心 ↔ 导出 oval 同圆心/半径', !!arc && !!pieXfrm && near(num(arc[1]), num(pieXfrm[1]) / 12700 - 480 + pieR) && near(num(arc[2]), num(pieXfrm[2]) / 12700 - 380 + pieR) && near(num(pieXfrm[3]), num(pieXfrm[4])), JSON.stringify({ arcCenter: arc && arc.slice(1, 3), pie: pieXfrm && pieXfrm.slice(1, 5), pieR }))
    const natHtml = snippet(html, 'ch-nat')
    ok('原生图表预览文字色 = #64748B（对齐 native txPr TICK_COLOR）', natHtml.includes('fill="#64748B"'), natHtml.slice(0, 320))
    const chartXml = files.get('ppt/charts/chart1.xml').toString('utf8')
    ok('原生图表 chart XML 字体 Calibri/Microsoft YaHei + COLOR 64748B + sz 900', chartXml.includes('<a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/>') && chartXml.includes('<a:srgbClr val="64748B"/>') && chartXml.includes('sz="900"'), chartXml.slice(0, 300))
  })

  await section('measured：inputsHash/stale/缺测页/缺元素/旧文件/选中页', async () => {
    const lp = function (no, els) { return { pageNo: no, index: no - 1, elements: els } }
    const te = function (id, ov) { return { id: id, kind: 'text', bounds: { x: 0, y: 0, w: 100, h: 20 }, metrics: { overflowY: ov || 0, lines: 1 } } }
    const ml = function (pages, hash) { return { inputsHash: hash, pages: pages } }
    const me = function (id, ov) { return { id: id, kind: 'text', overflowY: ov || 0, x: 0, y: 0 } }
    const baseLayout = ml([lp(1, [te('t')])], 'h1')
    const baseMeasured = { inputsHash: 'h1', pages: [{ pageNo: 1, index: 0, elements: [me('t')] }] }
    ok('hash 一致 + 页/元素齐 → 无 findings', measuredCrossCheck(baseLayout, baseMeasured).length === 0, JSON.stringify(measuredCrossCheck(baseLayout, baseMeasured)))
    const stale = measuredCrossCheck(baseLayout, { inputsHash: 'h2', pages: baseMeasured.pages })
    ok('inputsHash 不一致 → error measured-unpaired（含 inputsHash/stale 提示，请求重跑）', stale.some((f) => f.code === 'measured-unpaired' && f.severity === 'error' && /inputsHash/.test(f.message) && /ppt_measure/.test(f.message)), JSON.stringify(stale.map((f) => f.code + ':' + f.message.slice(0, 40))))
    const old = measuredCrossCheck(baseLayout, { pages: baseMeasured.pages })
    ok('旧 measured.json 无 inputsHash → error measured-unpaired（提示旧版产物重测）', old.some((f) => f.code === 'measured-unpaired' && f.severity === 'error' && /缺少 inputsHash/.test(f.message)), JSON.stringify(old.map((f) => f.code + ':' + f.message.slice(0, 50))))
    const missPage = measuredCrossCheck(ml([lp(1, [te('t')]), lp(2, [te('u')])], 'h1'), baseMeasured)
    ok('layout 有第 2 页而 measured 缺测 → error measured-unpaired page=2（双向页契约）', missPage.some((f) => f.code === 'measured-unpaired' && f.severity === 'error' && f.page === 2 && /缺测/.test(f.message)), JSON.stringify(missPage.map((f) => f.code + ':' + f.page)))
    const extraPage = measuredCrossCheck(baseLayout, { inputsHash: 'h1', pages: [baseMeasured.pages[0], { pageNo: 2, index: 1, elements: [] }] })
    ok('measured 有第 2 页而 layout 无 → error measured-unpaired page=2', extraPage.some((f) => f.code === 'measured-unpaired' && f.page === 2 && /找不到对应页/.test(f.message)), JSON.stringify(extraPage.map((f) => f.code + ':' + f.page)))
    const missEl = measuredCrossCheck(ml([lp(1, [te('t'), te('u')])], 'h1'), baseMeasured)
    ok('layout 元素 u 在 measured 缺测 → error measured-unpaired page=1 id=u（不再静默 continue）', missEl.some((f) => f.code === 'measured-unpaired' && f.page === 1 && f.id === 'u' && /没有实测记录/.test(f.message)), JSON.stringify(missEl.map((f) => f.code + ':' + f.page + ':' + (f.id || ''))))
    const extraEl = measuredCrossCheck(baseLayout, { inputsHash: 'h1', pages: [{ pageNo: 1, index: 0, elements: [me('t'), me('x')] }] })
    ok('measured 元素 x 在 layout 不存在 → error measured-unpaired page=1 id=x', extraEl.some((f) => f.code === 'measured-unpaired' && f.page === 1 && f.id === 'x' && /不存在/.test(f.message)), JSON.stringify(extraEl.map((f) => f.code + ':' + (f.id || ''))))
    const selected = measuredCrossCheck(ml([lp(1, [te('t')]), lp(2, [te('u')])], 'h1'), { inputsHash: 'h1', pages: [baseMeasured.pages[0], { pageNo: 2, index: 1, elements: [me('u')] }] }, { pageNos: [1] })
    ok('pages= 局部校验传 pageNos=[1]（全量 layout+measured）→ 不误报未选中第 2 页', selected.length === 0, JSON.stringify(selected.map((f) => f.code + ':' + f.page)))
    const missingPageNo = measuredCrossCheck(ml([lp(1, [te('t')]), lp(2, [te('u')])], 'h1'), { inputsHash: 'h1', pages: [{ index: 0, elements: [me('t')] }, { index: 1, elements: [me('u')] }] })
    ok('旧 pageNo 契约缺失 → 每条 1 个 measured-unpaired（共 2 条、带 page、不叠加页面缺测刷屏）', missingPageNo.length === 2 && missingPageNo.every((f) => f.code === 'measured-unpaired' && f.severity === 'error' && (f.page === 1 || f.page === 2)), JSON.stringify(missingPageNo.map((f) => f.code + ':' + f.page)))
    const ov = measuredCrossCheck(baseLayout, { inputsHash: 'h1', pages: [{ pageNo: 1, index: 0, elements: [me('t', 8)] }] })
    ok('三态对照保留：估算 0 / 实测 8 → measured-overflow error 且带 page=1', ov.some((f) => f.code === 'measured-overflow' && f.severity === 'error' && f.page === 1 && f.id === 't'), JSON.stringify(ov))
  })

  await section('measurement 写盘：真实浏览器（有 Edge/Chrome 时）', async () => {
    const md = join(work, 'measure-deck')
    await mkdir(join(md, 'pages'), { recursive: true })
    await writeFile(join(md, 'deck.yaml'), ['version: 1', 'title: m', 'size: [960, 540]', 'pages:', '  - pages/01.yaml', ''].join('\n'), 'utf8')
    await writeFile(join(md, 'pages', '01.yaml'), ['pageType: content', 'elements:', '  - elementId: mt', '    elementType: text', '    bounds: [40, 40, 300, 40]', '    content: {text: "实测文本"}', ''].join('\n'), 'utf8')
    if (!findEdge()) {
      console.log('（跳过：未检测到 Edge/Chrome，无法验证 measurement 写盘）')
      return
    }
    const mr = await measureLayout(md)
    const mlay = JSON.parse(await readFile(join(md, 'preview', 'layout.json'), 'utf8'))
    const mj = JSON.parse(await readFile(join(md, 'preview', 'measured.json'), 'utf8'))
    ok('measured.json 写入 inputsHash 且 == preview/layout.json.inputsHash', !!mj.inputsHash && mj.inputsHash === mlay.inputsHash, JSON.stringify({ m: String(mj.inputsHash || '').slice(0, 12), l: String(mlay.inputsHash || '').slice(0, 12) }))
    ok('measured.json 记录 missingPages/failedPages 数组（缺测页/失败页可追溯）', Array.isArray(mj.missingPages) && Array.isArray(mj.failedPages) && mj.missingPages.length === 0 && mr.measured && mr.measured.pages.length === 1, JSON.stringify({ missing: mj.missingPages, pages: mr.pages }))
    const realFindings = measuredCrossCheck(mlay, mj)
    ok('刚测完即交叉：hash 匹配、页面/元素齐 → 无 unpaired（只有可能的三态/几何建议）', !realFindings.some((f) => f.code === 'measured-unpaired'), JSON.stringify(realFindings.map((f) => f.code + ':' + f.message.slice(0, 40))))
  })
} finally {
  await rm(work, { recursive: true, force: true }).catch(() => {})
}

console.log('\n—— parity 汇总：' + pass + ' 通过 / ' + fails.length + ' 失败 ——')
if (fails.length) {
  console.log('失败项：')
  for (const f of fails) console.log('  ✗ ' + f)
  process.exit(1)
}
