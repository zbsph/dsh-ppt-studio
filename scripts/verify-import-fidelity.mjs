/**
 * 导入保真回归（2026-12-31，issue #2 修复）：用合成 OOXML 覆盖：
 *  嵌套组合 grpSpPr 变换 + 线 points、渐变逐档 alpha、p:sp 图片填充、带样式 rect+文字、
 *  表格 firstRow/无表头语义、继承字色/字号/占位符 bounds、无边框 noFill、表头 expectedOverlaps；
 *  以及扩展 loss-audit（chart / picture-fill / table / image-crop / transform / layout）。
 * 不依赖 Office 真渲染（importPptx 内部参考层真渲染失败/成功都不影响断言）。
 */
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import YAML from 'yaml'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const libFile = (...p) => pathToFileURL(join(root, 'lib', ...p)).href
if (!existsSync(join(root, 'lib', 'pptd', 'import-pptx.js'))) { console.error('先运行 node scripts/build.mjs'); process.exit(1) }
process.env.PPT_STUDIO_SKIP_IMPORT_RENDER = '1' // 合成夹具不做 Office COM 真渲染
const { importPptx } = await import(libFile('pptd', 'import-pptx.js'))
const { resolveDeck } = await import(libFile('pptd', 'schema.js'))
const { renderDeck } = await import(libFile('pptd', 'render-html.js'))
const { exportPptx } = await import(libFile('pptd', 'export-pptx.js'))
const { verifyDeck } = await import(libFile('verify.js'))
const { zipWrite } = await import(libFile('zips.js'))
const { auditLossFromBuffer, lossAuditLine, LOSS_AUDIT_FILE } = await import(libFile('pptd', 'loss-audit.js'))

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + String(extra).slice(0, 260) : ''}`); cond ? pass++ : fail++ }

const XD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"'
const emu = (px) => Math.round(px * 12700)
const xfrm = (x, y, w, h, attrs = '') => `<a:xfrm${attrs}><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></a:xfrm>`
const prst = (name = 'rect') => `<a:prstGeom prst="${name}"><a:avLst/></a:prstGeom>`
const solid = (hex) => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const sp = (id, { x, y, w, h, name = id, geom = prst(), fill = '', inner = '', text = '', ph = '', style = '', txBodyExtra = '' }) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
  `<p:spPr>${x !== undefined ? xfrm(x, y, w, h) : ''}${geom}${fill}${inner}</p:spPr>` +
  `${style}${text || ph || txBodyExtra ? `<p:txBody><a:bodyPr/><a:lstStyle/>${text ? `<a:p><a:r><a:t>${esc(text)}</a:t></a:r></a:p>` : '<a:p/>'}</p:txBody>` : ''}</p:sp>`
const cxn = (id, x, y, w, h) => `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="GroupLine"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(x, y, w, h)}${prst('line')}<a:ln w="12700">${solid('000000')}</a:ln></p:spPr></p:cxnSp>`

// 嵌套组合：外组 off(100,120) ext(400,280) chExt(200,140)（2x）；内组 off(10,20) ext(100,70) chExt(100,70)
const outerGroup = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="OuterGroup"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${emu(100)}" y="${emu(120)}"/><a:ext cx="${emu(400)}" cy="${emu(280)}"/><a:chOff x="0" y="0"/><a:chExt cx="${emu(200)}" cy="${emu(140)}"/></a:xfrm></p:grpSpPr>` +
  `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="11" name="InnerGroup"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="${emu(10)}" y="${emu(20)}"/><a:ext cx="${emu(100)}" cy="${emu(70)}"/><a:chOff x="0" y="0"/><a:chExt cx="${emu(100)}" cy="${emu(70)}"/></a:xfrm></p:grpSpPr>` +
  sp(12, { x: 0, y: 0, w: 50, h: 40, name: 'GroupShape', fill: solid('112233') }) + cxn(13, 10, 60, 40, 10) +
  `</p:grpSp></p:grpSp>`

const rectText = `<p:sp><p:nvSpPr><p:cNvPr id="20" name="RectText"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(540, 40, 180, 70)}${prst()}<a:solidFill><a:srgbClr val="112233"/></a:solidFill><a:ln w="12700">${solid('445566')}</a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:t>框内文字</a:t></a:r></a:p></p:txBody></p:sp>`
const gradShape = `<p:sp><p:nvSpPr><p:cNvPr id="21" name="GradShape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(740, 40, 180, 70)}${prst()}<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr></a:gs><a:gs pos="100000"><a:schemeClr val="accent1"><a:alpha val="25000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill></p:spPr></p:sp>`
const picFill = `<p:sp><p:nvSpPr><p:cNvPr id="22" name="PicFill"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(540, 130, 180, 80)}${prst()}<a:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:spPr></p:sp>`
const noFillShape = `<p:sp><p:nvSpPr><p:cNvPr id="23" name="NoFillShape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(740, 130, 180, 80)}${prst()}<a:solidFill><a:srgbClr val="EEEEEE"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
const titlePh = `<p:sp><p:nvSpPr><p:cNvPr id="24" name="TitlePh"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>继承标题</a:t></a:r></a:p></p:txBody></p:sp>`
const fontRefText = `<p:sp><p:nvSpPr><p:cNvPr id="25" name="FontRefText"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(40, 440, 200, 50)}${prst()}</p:spPr><p:style><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>白字</a:t></a:r></a:p></p:txBody></p:sp>`
const tableFrame = (id, x, y, w, h, tblInner, name = id) => `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="${name}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(w)}" cy="${emu(h)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>${tblInner}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
const tc = (t) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${esc(t)}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
const tr = (cells) => `<a:tr h="${emu(24)}">${cells.map(tc).join('')}</a:tr>`
const table1 = tableFrame(30, 540, 250, 360, 70, `<a:tblPr bandRow="0"/><a:tblGrid><a:gridCol w="2286000"/><a:gridCol w="2286000"/></a:tblGrid>${tr(['A1', 'B1'])}${tr(['A2', 'B2'])}`, 'Table1')
const table2 = tableFrame(31, 540, 350, 360, 80, `<a:tblPr firstRow="1"><a:tableStyleId>{11111111-2222-3333-4444-555555555555}</a:tableStyleId></a:tblPr><a:tblGrid><a:gridCol w="2286000"/><a:gridCol w="2286000"/></a:tblGrid>${tr(['Header1', 'Header2'])}${tr(['Row1A', 'Row1B'])}${tr(['Row2A', 'Row2B'])}`, 'StyledTable')
const chartFrame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="32" name="Chart1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${emu(250)}" y="${emu(440)}"/><a:ext cx="${emu(250)}" cy="${emu(70)}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></p:graphicFrame>`
const pic = (id, name, x, y, w, h, extraXfrm = '', srcRect = '') => `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${name}"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/>${srcRect}<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${xfrm(x, y, w, h, extraXfrm)}${prst()}</p:spPr></p:pic>`
const cropPic = pic(33, 'CropPic', 540, 440, 140, 60, '', '<a:srcRect l="5000" t="0" r="10000" b="0"/>')
const rotPic = pic(34, 'RotPic', 740, 440, 100, 60, ' rot="5400000"')
const lineHeightText = `<p:sp><p:nvSpPr><p:cNvPr id="35" name="LineHeightText"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(300, 405, 200, 30)}${prst()}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:lnSpc><a:spcPct val="150000"/></a:lnSpc></a:pPr><a:r><a:rPr spc="200"/><a:t>行高字距</a:t></a:r></a:p></p:txBody></p:sp>`
const rotText = `<p:sp><p:nvSpPr><p:cNvPr id="36" name="RotText"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(40, 405, 40, 30, ' rot="5400000"')}${prst()}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>旋</a:t></a:r></a:p></p:txBody></p:sp>`
const bodyPh = `<p:sp><p:nvSpPr><p:cNvPr id="37" name="BodyPh"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>正文占位</a:t></a:r></a:p></p:txBody></p:sp>`

const slide1 = `${XD}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${outerGroup}${rectText}${gradShape}${picFill}${noFillShape}${titlePh}${table1}${table2}${fontRefText}${chartFrame}${cropPic}${rotPic}${lineHeightText}${rotText}${bodyPh}</p:spTree></p:cSld></p:sld>`
const layout1 = `${XD}<p:sldLayout ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(2, { x: 40, y: 20, w: 420, h: 80, name: 'Title Placeholder', ph: '<p:ph type="title"/>' })}${sp(3, { x: 40, y: 520, w: 300, h: 10, name: 'LayoutDecoration', fill: solid('CCCCCC') })}${sp(4, { x: 40, y: 500, w: 180, h: 30, name: 'Body Placeholder', ph: '<p:ph type="body" idx="1"/>' })}</p:spTree></p:cSld></p:sldLayout>`
const master1 = `${XD}<p:sldMaster ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="MasterTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="4400" b="1"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:latin typeface="TitleFont"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="1600"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:defRPr></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`
const theme1 = `${XD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="fixture"><a:themeElements><a:clrScheme name="c"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="f"><a:majorFont><a:latin typeface="MajorFont"/></a:majorFont><a:minorFont><a:latin typeface="MinorFont"/></a:minorFont></a:fontScheme><a:fmtScheme name="s"/></a:themeElements></a:theme>`
const PRES = `${XD}<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="${emu(960)}" cy="${emu(540)}"/><p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:defaultTextStyle></p:presentation>`
const REL = (items) => `${XD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join('')}</Relationships>`
const CT = `${XD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`

const parts = {
  '[Content_Types].xml': CT,
  '_rels/.rels': REL([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
  'ppt/presentation.xml': PRES,
  'ppt/_rels/presentation.xml.rels': REL([['rId2', 'slide', 'slides/slide1.xml'], ['rId3', 'slideMaster', 'slideMasters/slideMaster1.xml'], ['rId4', 'theme', 'theme/theme1.xml']]),
  'ppt/slides/slide1.xml': slide1,
  'ppt/slides/_rels/slide1.xml.rels': REL([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rIdImg', 'image', '../media/pic.png'], ['rIdChart', 'chart', '../charts/chart1.xml']]),
  'ppt/slideLayouts/slideLayout1.xml': layout1,
  'ppt/slideLayouts/_rels/slideLayout1.xml.rels': REL([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
  'ppt/slideMasters/slideMaster1.xml': master1,
  'ppt/slideMasters/_rels/slideMaster1.xml.rels': REL([['rId1', 'theme', '../theme/theme1.xml']]),
  'ppt/theme/theme1.xml': theme1,
  'ppt/media/pic.png': png1x1,
}

const work = await mkdtemp(join(tmpdir(), 'verify-import-fidelity-'))
try {
  const pptx = join(work, 'fixture.pptx')
  const buf = zipWrite(parts)
  await writeFile(pptx, buf)
  const out = join(work, 'out')
  const r = await importPptx(pptx, out)
  const pageRaw = await readFile(join(out, 'pages', 'slide_01.yaml'), 'utf8')
  const page = YAML.parse(pageRaw)
  const els = page.elements
  const byId = (id) => els.find((e) => e.elementId === id)
  const styles = JSON.parse(await readFile(join(out, 'import-styles.json'), 'utf8'))
  const lossJson = JSON.parse(await readFile(join(out, LOSS_AUDIT_FILE), 'utf8'))
  const catCount = (id) => lossJson.categories.find((c) => c.id === id)?.count ?? 0

  ok('导入成功：页数/媒体/返回结构', r.pages === 1 && r.media.includes('pic.png') && Array.isArray(r.warnings), `pages=${r.pages} media=${r.media.join(',')}`)
  const gs = byId('GroupShape')
  ok('嵌套组合：grpSpPr 变换正确应用到子形状 bounds（2x 缩放 + 外/内组平移）',
    gs && Math.abs(gs.bounds[0] - 120) < 0.6 && Math.abs(gs.bounds[1] - 160) < 0.6 && Math.abs(gs.bounds[2] - 100) < 0.6 && Math.abs(gs.bounds[3] - 80) < 0.6,
    JSON.stringify(gs?.bounds))
  const gl = byId('GroupLine')
  const ptOk = gl && Math.abs(gl.points[0][0] - 140) < 0.6 && Math.abs(gl.points[0][1] - 280) < 0.6 && Math.abs(gl.points[1][0] - 220) < 0.6 && Math.abs(gl.points[1][1] - 300) < 0.6
  ok('嵌套组合：line.points 逐点应用同一仿射矩阵', ptOk, JSON.stringify(gl?.points))
  const grad = byId('GradShape')
  const stops = grad?.fill?.stops ?? []
  ok('渐变逐档 alpha：gs>srgbClr/schemeClr>alpha 解析为 50/25，颜色走主题/hex',
    stops.length === 2 && stops[0].alpha === 50 && stops[1].alpha === 25 && stops[0].color === '#FF0000' && stops[1].color === '#4472C4',
    JSON.stringify(grad?.fill))
  const rt = byId('RectText')
  const rtText = byId('RectText_txt')
  ok('带样式 rect+文字：保留 shape 的填充/边框，并生成独立文本元素（文字在形状之后）',
    rt?.elementType === 'shape' && rt.fill === '#112233' && rt.line?.color === '#445566' && rt.line?.width === 1 && rtText?.elementType === 'text' && els.indexOf(rt) < els.indexOf(rtText),
    `shape=${JSON.stringify(rt?.fill)} text=${rtText?.content?.text}`)
  ok('形状内文本：页面自动写入 expectedOverlaps 声明（形状内文本）',
    Array.isArray(page.expectedOverlaps) && page.expectedOverlaps.some((o) => Array.isArray(o.pair) && o.pair[0] === 'RectText' && o.pair[1] === 'RectText_txt' && /形状内文本/.test(o.reason ?? '')),
    JSON.stringify(page.expectedOverlaps))
  const pf = byId('PicFill')
  ok('p:sp 图片填充：导入为 image 元素并提取媒体（旧实现整项丢弃）',
    pf?.elementType === 'image' && pf.src === 'media/pic.png' && pf.fit === 'fill' && existsSync(join(out, 'media', 'pic.png')),
    JSON.stringify(pf))
  const nf = byId('NoFillShape')
  ok('无边框形状：a:ln/a:noFill 不再伪造黑色描边', nf && nf.line === undefined, JSON.stringify(nf?.line))
  const t1 = byId('Table1'), t2 = byId('StyledTable')
  ok('无 firstRow 表格：header:false、全部行保留在 rows、不生成合成表头',
    t1?.header === false && t1.rows.length === 2 && t1.cols.length === 2 && t1.rows[0].join('|') === 'A1|B1' && !JSON.stringify(t1.rows).includes('Col1'),
    JSON.stringify({ header: t1?.header, rows: t1?.rows }))
  ok('firstRow=1 表格：header:true、首行进 cols、其余行保留',
    t2?.header === true && t2.cols.join('|') === 'Header1|Header2' && t2.rows.length === 2 && t2.rows[0].join('|') === 'Row1A|Row1B',
    JSON.stringify({ header: t2?.header, cols: t2?.cols, rows: t2?.rows }))
  const tp = byId('TitlePh')
  ok('继承字色/字号/占位符 bounds：master titleStyle(accent1/44pt/bold/TitleFont) 与 layout ph bounds',
    tp?.bounds?.[0] === 40 && tp?.bounds?.[1] === 20 && tp?.bounds?.[2] === 420 && tp?.bounds?.[3] === 80 && tp.content?.color === '#4472C4' && tp.content?.fontSize === 44 && tp.content?.bold === true && tp.content?.fontFamily === 'TitleFont',
    JSON.stringify({ b: tp?.bounds, c: tp?.content }))
  const fr = byId('FontRefText')
  ok('继承字色/字体：p:style/fontRef minor + schemeClr lt1 → #FFFFFF / MinorFont',
    fr?.content?.color === '#FFFFFF' && fr?.content?.fontFamily === 'MinorFont', JSON.stringify(fr?.content))
  ok('import-styles.json 保留解析后的颜色/alpha（供改版复用）',
    styles.elements.some((e) => e.id === 'TitlePh' && e.color === '#4472C4') && styles.elements.some((e) => e.id === 'GradShape' && Array.isArray(e.gradient?.stops) && e.gradient.stops[0].alpha === 50),
    JSON.stringify(styles.elements.find((e) => e.id === 'TitlePh')))
  ok('loss-audit 扩展：原生图表/图片填充/表格样式/裁剪/变换/版式装饰均被计入且 clean=false',
    lossJson.clean === false && catCount('chart') >= 1 && catCount('picture-fill') >= 1 && catCount('table') >= 1 && catCount('image-crop') >= 1 && catCount('transform') >= 1 && catCount('layout') >= 1,
    JSON.stringify(lossJson.counts))
  ok('loss-audit 输出诚实：不再声称“整册重渲不额外丢东西”，含新类别名',
    !lossAuditLine(lossJson).includes('整册重渲不额外丢东西') && /原生图表降级/.test(lossAuditLine(lossJson)) && /ppt_splice/.test(lossAuditLine(lossJson)), lossAuditLine(lossJson))
  const lhl = byId('LineHeightText')
  ok('行高/字距回导：lnSpc spcPct=150000 → lineHeight 1.5；rPr@spc=200 → letterSpacing 2',
    lhl?.content?.lineHeight === 1.5 && lhl?.content?.letterSpacing === 2, JSON.stringify(lhl?.content))
  const bph = byId('BodyPh')
  ok('idx-only 占位符：layout 按 idx 推断 body + master bodyStyle 字号/颜色 + 占位符 bounds',
    bph && bph.bounds?.[0] === 40 && bph.bounds?.[1] === 500 && bph.bounds?.[2] === 180 && bph.bounds?.[3] === 30
      && bph.content?.fontSize === 16 && bph.content?.color === '#ED7D31', JSON.stringify({ b: bph?.bounds, c: bph?.content }))
  const rtEl = byId('RotText')
  ok('旋转文本框：文本元素不写 rotation（保持合法 schema；损失由 loss-audit transform 记录）',
    rtEl?.elementType === 'text' && rtEl.rotation === undefined, JSON.stringify(rtEl?.rotation))
  const ctx = await resolveDeck(out)
  const ren = await renderDeck(ctx, {})
  const ver = verifyDeck(ren.layout)
  ok('导入产物可 resolveDeck 且门禁不含 unexpected-overlap / content-collision 错误',
    ctx.pages.length === 1 && !ver.errors.some((e) => ['unexpected-overlap', 'content-collision', 'out-of-page', 'out-of-safe-area'].includes(e.code)),
    ver.errors.map((e) => `${e.code}:${e.id ?? ''}`).slice(0, 8).join(' | '))

  // 自产风格干净夹具（普通文本 + 无表头两行表 + 显式 lineHeight/letterSpacing + 无装饰 layout）：
  // import → export → import 行数不增、样式保留、loss-audit 不误报 table/crop/layout/transform
  const cleanParts = { ...parts }
  cleanParts['ppt/slides/slide1.xml'] = `${XD}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${sp(50, { x: 40, y: 40, w: 400, h: 60, name: 'Plain', text: '纯文本' })}${lineHeightText}${tableFrame(30, 40, 140, 360, 70, '<a:tblPr bandRow="0"/><a:tblGrid><a:gridCol w="2286000"/><a:gridCol w="2286000"/></a:tblGrid>' + tr(['A1', 'B1']) + tr(['A2', 'B2']), 'TableClean')}</p:spTree></p:cSld></p:sld>`
  cleanParts['ppt/slideLayouts/slideLayout1.xml'] = `${XD}<p:sldLayout ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`
  const cleanPptx = join(work, 'clean.pptx')
  await writeFile(cleanPptx, zipWrite(cleanParts))
  const cleanOut = join(work, 'clean-out')
  await importPptx(cleanPptx, cleanOut)
  const cpage1 = YAML.parse(await readFile(join(cleanOut, 'pages', 'slide_01.yaml'), 'utf8'))
  const ct1 = cpage1.elements.find((e) => e.elementId === 'TableClean')
  const closs1 = JSON.parse(await readFile(join(cleanOut, LOSS_AUDIT_FILE), 'utf8'))
  ok('干净夹具：无表头表格导入 header:false + rows 2、无合成表头；loss-audit clean=true（不误报 table/layout）',
    ct1?.header === false && ct1.rows.length === 2 && ct1.rows[0].join('|') === 'A1|B1' && closs1.clean === true,
    JSON.stringify({ header: ct1?.header, rows: ct1?.rows, counts: closs1.counts }))
  const cctx = await resolveDeck(cleanOut)
  const cexp = await exportPptx(cctx, { out: 'clean-export.pptx', engine: 'pptd' })
  const cleanOut2 = join(work, 'clean-out2')
  await importPptx(cexp.file, cleanOut2)
  const cpage2 = YAML.parse(await readFile(join(cleanOut2, 'pages', 'slide_01.yaml'), 'utf8'))
  const ct2 = cpage2.elements.find((e) => e.elementId === 'TableClean')
  const lh2 = cpage2.elements.find((e) => e.elementId === 'LineHeightText')
  const closs2 = JSON.parse(await readFile(join(cleanOut2, LOSS_AUDIT_FILE), 'utf8'))
  ok('干净夹具 roundtrip：export→import 表格 header/行数不增、lineHeight 1.5/letterSpacing 2 保留、loss-audit 仍 clean',
    ct2?.header === false && ct2.rows.length === 2 && lh2?.content?.lineHeight === 1.5 && lh2?.content?.letterSpacing === 2 && closs2.clean === true,
    JSON.stringify({ header: ct2?.header, rows: ct2?.rows, lh: lh2?.content?.lineHeight, ls: lh2?.content?.letterSpacing, counts: closs2.counts }))

  // 组合/文本/连接线旋转：loss-audit 必须计入 transform（不能 clean:true 掩盖）
  const rotXml = `${XD}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`
    + `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="RotGroup"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm rot="1800000" flipV="1"><a:off x="${emu(10)}" y="${emu(10)}"/><a:ext cx="${emu(100)}" cy="${emu(80)}"/><a:chOff x="0" y="0"/><a:chExt cx="${emu(100)}" cy="${emu(80)}"/></a:xfrm></p:grpSpPr></p:grpSp>`
    + `<p:sp><p:nvSpPr><p:cNvPr id="3" name="RotTxt"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(20, 20, 100, 30, ' rot="5400000"')}${prst()}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>旋转文字</a:t></a:r></a:p></p:txBody></p:sp>`
    + `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4" name="RotLine"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(20, 80, 60, 10, ' rot="1800000"')}${prst('line')}</p:spPr></p:cxnSp>`
    + `</p:spTree></p:cSld></p:sld>`
  const rotLoss = auditLossFromBuffer(zipWrite({ 'ppt/slides/slide1.xml': rotXml }))
  const rotReasons = (rotLoss.categories.find((c) => c.id === 'transform')?.evidence ?? []).flatMap((e) => e.reasons ?? [])
  ok('loss-audit transform：组合旋转/flip、旋转文本框、旋转连接线均被记录（不再 clean:true）',
    rotLoss.clean === false && rotReasons.includes('group-rotation') && rotReasons.includes('group-flip') && rotReasons.includes('text-in-rotated-shape') && rotReasons.includes('rotation'),
    JSON.stringify({ counts: rotLoss.counts, reasons: [...new Set(rotReasons)] }))

  console.log(`\n==== 导入保真回归：${pass} 通过 / ${fail} 失败 ====`)
  process.exitCode = fail ? 1 : 0
} finally {
  await rm(work, { recursive: true, force: true })
}