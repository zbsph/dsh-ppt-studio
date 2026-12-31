/**
 * PPTD → PPTX 导出器（主引擎）：生成最小可打开的 OOXML。
 * - 元素：text / shape(rect,ellipse,triangle) / line(箭头) / image / table
 *   / chart（第三轮起**默认原生可编辑图表**：ppt/charts/chartN.xml + 内嵌数据工作簿，
 *     PowerPoint 里可"编辑数据"/换类型；`chart.render: 'vector'` 保留矢量拼绘降级：bar=矩形、line=连线+圆点、pie=饼形）
 * - 文本自动 fit：与 verify 同一度量与阈值（overflow > 1px 才缩），按比例缩字号；
 *   下限语义（2026-09-06 用户拍板）：theme.minFontSize 显式 = 用户给出的字号下限（严格遵守，且不超过原字号）；
 *   未设置 = 无强制下限（仅 60% 原字号防荒谬保底），绝不升字；到下限仍溢出记 floorHit。
 *   验证通过 ⇒ 导出不缩字（反馈 E2：双度量差已对齐）。
 * - 1px = 1pt；EMU = pt × 12700。
 * - 讲稿（2026-09-14 新增）：页面 `notes:` 文本 → 标准 pptx 备注页（notesSlide + notesMaster）。
 *   无 `notes:` 的工程**不产出任何备注部件**（产物与旧实现一致 ⇒ 老工程零变化）；parity 里 notesExp/notesOut 自证。
 * - 折线/箭头两端/虚线（2026-09-27 阶段 A）：`line.points` 支持 N 点（>2 点走 `a:custGeom` **开放路径**）；
 *   `arrow: true | 'end' | 'both'`；`line.dash: solid | dash | dot | dashDot`。
 *   **只用 2 点 + `arrow: true` + 无 dash 的工程产物逐字节不变**（仍旧走 straightConnector1 那条码路）。
 */
import { writeFile, readFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { zipWrite } from '../zips.js'
import { normalizePage } from './layout.js'
import { onSide, rectOf, onAttachSide } from './relations.js'
import { chartData, chartIssue, resolveChart, vectorChartGeometry } from './svgCharts.js'
import { auditNativeCharts, chartFrameXml, chartPartNames, embeddedWorkbook, nativeChartRels, nativeChartXml } from './nativeChart.js'
// P0-2 修复：图片 fit（cover/contain/fill）必须落进导出的 OOXML，而不是一律 <a:stretch>。
// 预览层用 CSS object-fit 表达 fit，导出层此前不读 el.fit —— 于是"预览对、成品拉伸"。
// 这里用图片头里的真实像素尺寸换算：cover ⇒ 按比例裁 <a:srcRect>；contain ⇒ 等比缩小并居中。
import { imageInfo } from '../imgmeta.js'

const EMU = 12700
const xm = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const emu = (v) => Math.round(v * EMU)
const hex = (c) => (c ?? '#000000').replace('#', '').toUpperCase().slice(0, 6).padEnd(6, '0')

let UID = 1
const nid = () => UID++

// A2 修复（反馈二）：缺失媒体兜底——1×1 白色 PNG（页面引用但 media/ 无文件时不再 ENOENT 硬失败）
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

export async function exportPptx(ctx, { out = 'out.pptx', engine = 'pptd' } = {}) {
  const report = { autoFit: [], warnings: [], chartInfos: [] }
  const slides = []
  // 连线自证（2026-09-14 真实反馈：预览对、PowerPoint 里线条镜像/×掉一条）：
  // straightConnector1 在 OOXML 里**只按包围盒的左上→右下**绘制，方向必须靠 flipH/flipV 表达；
  // 漏写 → 反向斜率/镜像（cross1×cross2 会重合成一条线）。这里逐条从写出的 XML 反推端点自证。
  const lineProof = { exp: 0, out: 0, wrong: [] }
  // 附着线自证（阶段 A-④/⑤）：声明 `attach` 的线，**导出侧从实际 points 独立复核**端点落在被引用元素的对应边上。
  // 不信归一化层——那正是"解析了 attach 但 side/ref 用错"会漏掉的地方。
  const attachProof = { exp: 0, out: 0, wrong: [] }
  // 折线（>2 点）自证（2026-09-27 阶段 A）：custGeom 开放路径的每条边都要从**写出的 XML**反推回页面坐标
  // 与源 points 一致（否则"预览对、成品折错/镜像"这类事故会静默通过——与 lineProof 同一条纪律）。
  // 另：arrowHeadExp/arrowHeadsOut = 声明 `both` 的**头端**数 vs 产物 XML 里的 `<a:headEnd` 计数。
  const polyProof = { exp: 0, out: 0, wrong: [] }
  const arrowProof = { headExp: 0, headOut: 0 }
  const fieldWarnings = new Set()
  const warnField = (id, msg) => {
    const line = `元素 "${id}": ${msg}`
    if (!fieldWarnings.has(line)) {
      fieldWarnings.add(line)
      report.warnings.push(line)
    }
  }
  UID = 1000

  // 媒体部件命名（2026-09-26 修复"同名静默错图"）——**整册共享**（不能按页各算一套，否则同一 srcPath
  // 在不同页会拿到不同部件名，parity 会假红）。要防的事故：旧实现 addMedia 按**完整路径**去重（rId 不同），
  // 但包内部件名与 rels Target 都取 `basename` ⇒ `media/a/logo.png` 与 `media/b/logo.png` 共用一个
  // `ppt/media/logo.png`，后写覆盖先写 —— **成品里一张图被静默换成另一张**，而 parity（只数 `<p:pic>`）与
  // warnings 全绿（2026-09-26 实测复现）。
  // 规则：ASCII 安全且未被占用 ⇒ **原名不动**（既有产物零变化）；非 ASCII/空格或重名 ⇒ `stem-<hash8>.<ext>`
  // （hash 取相对路径，跨机器/跨运行确定；`ppt/media/` 是包内部件名，用户看不到）。
  const usedParts = new Map() // srcPath → 部件名
  const takenParts = new Set()
  const renamedMedia = new Map() // srcPath → 改名后的部件名（供报告"不静默"）
  const mediaPartName = (srcPath) => {
    if (usedParts.has(srcPath)) return usedParts.get(srcPath)
    const key = String(srcPath)
    const base = key.split(/[\\/]/).pop() || 'image'
    const dot = base.lastIndexOf('.')
    const ext = dot > 0 ? base.slice(dot) : ''
    const stem = dot > 0 ? base.slice(0, dot) : base
    let part = base
    if (!/^[A-Za-z0-9._-]+$/.test(base) || takenParts.has(base)) {
      const slug = stem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'image'
      const h = createHash('sha1').update(key).digest('hex').slice(0, 8)
      part = `${slug}-${h}${ext}`
      let n = 1
      while (takenParts.has(part)) part = `${slug}-${h}-${n++}${ext}`
      renamedMedia.set(key, part)
    }
    takenParts.add(part)
    usedParts.set(srcPath, part)
    return part
  }

  for (const page of ctx.pages) {
    const els = normalizePage(page, ctx)
    const shapes = []
    const pics = [] // P0-2：{ uid, el, rId }，媒体字节读完后补 fit 几何
    const media = []
    const mediaSeen = new Map()
    const counts = { table: 0, image: 0, chart: 0, chartNative: 0, chartVector: 0 }
    // 原生图表：收集本页要产出的图表部件（rId / 部件名在"媒体发现完之后"才分配，见下方 relBase）
    const chartRefs = []
    const addMedia = (srcPath) => {
      if (mediaSeen.has(srcPath)) return mediaSeen.get(srcPath)
      const rId = `rId${media.length + 2}`
      mediaSeen.set(srcPath, rId)
      media.push({ srcPath, rId, part: mediaPartName(srcPath) })
      return rId
    }

    for (const el of els) {
      switch (el.type) {
        case 'text': shapes.push(textSp(el, report, ctx.minFontSize)); break
        case 'shape': shapes.push(shapeSp(el)); break
        case 'line': {
          // attach 解析接入点（relations.resolveAttach）：声明了 `attach` 但还没算出 `points` 的线，
          // 在归一化阶段由 relations.js 解析成 `points`（`attach` 优先于手写 points，并另行提示）。
          // 导出侧**只认 points**——这里不做任何 attach 几何推导（保持导出器是纯写盘层）。
          if (!el.points && el.attach) report.warnings.push(`元素 "${el.id}": 声明了 attach 但归一化层未解析出 points（请检查 relations.resolveAttach 是否已接入 normalizePage）`)
          const isPoly = Array.isArray(el.points) && el.points.length > 2
          // 退化点（points 不足 2 点）：schema 是第一道闸；漏到导出层 ⇒ **明确拒绝**（警告 + 不产坏 XML），
          // 绝不静默写出一条 undefined 坐标的线（NaN/undefined 进 OOXML = PowerPoint 报修复）。
          if (!isPoly && (!Array.isArray(el.points) || el.points.length < 2)) {
            report.warnings.push(`元素 "${el.id}": points 不足 2 点（${JSON.stringify(el.points)}）⇒ 跳过导出该项（schema 应已拒收；请检查校验是否被绕过）`)
            break
          }
          if (isPoly) {
            polyProof.exp++
            shapes.push(polylineSp(el, polyProof, arrowProof, warnField))
          } else {
            lineProof.exp++
            shapes.push(connectorSp(el, lineProof, arrowProof, warnField))
          }
          // 阶段 A-⑤：附着线单独计数并**在导出侧独立复核**（不信归一化层的结果）
          // 判据：声明了 attach 的每个端点，其**实际 points 端点**必须落在被引用元素的对应边上。
          // 这能抓到"归一化解析了 attach 但 side/ref 用错"这类只有几何能证伪的错误。
          if (el.attach) {
            attachProof.exp++
            const ends = [[el.points?.[0], el.attach.from], [el.points?.[el.points.length - 1], el.attach.to]]
            let ok = true
            for (const [pt, spec] of ends) {
              if (!spec) continue
              const ref = els.find((e) => e.id === String(spec.ref))
              if (!ref || !Array.isArray(pt)) { ok = false; attachProof.wrong.push(`${el.id}: attach.${String(spec.side)} 引用 "${spec.ref}" 找不到或端点缺失`); break }
              if (!onAttachSide(ref, String(spec.side), pt, 1.5)) {
                ok = false
                attachProof.wrong.push(`${el.id}: 端点 [${Math.round(pt[0])}, ${Math.round(pt[1])}] 不在 "${spec.ref}" 的 ${spec.side} 边（tol=1.5）`)
                break
              }
            }
            if (ok) attachProof.out++
          }
          break
        }        case 'image': {
          counts.image++
          const rId = addMedia(el.src)
          shapes.push(picSp(el, rId, pics))
          break
        }
        case 'table': counts.table++; shapes.push(tableFrame(el)); break
        case 'chart': {
          counts.chart++
          const issue = chartIssue(el.chart)
          if (issue) report.chartInfos.push(`第 ${page.index + 1} 页（${page.name}）${el.id}: ${issue}`)
          // 第三轮：默认原生可编辑图表；`render: 'vector'` 才走旧的矢量拼绘（形状计数自证照旧）
          if (resolveChart(el.chart).opts.render === 'vector') {
            counts.chartVector++
            shapes.push(...chartSp(el))
          } else {
            counts.chartNative++
            const k = chartRefs.length
            chartRefs.push({ el, pageNo: page.index + 1, pageName: page.name })
            // rId 先占位：媒体是在本循环里陆续发现的，图表关系必须排在媒体（与讲稿）之后
            shapes.push(chartFrameXml(el, nid(), `__CHART_RID_${k}__`))
          }
          break
        }
      }
    }

    // 页面背景（1.2.6：image 背景的 fit 真正落地 —— cover 用 p:bg + srcRect 裁切；
    // contain 用"纯色底 p:bg + 锁定整页图片形状"（p:bg 单一填充无法表达留白）；fill 保持旧行为）
    const bg = resolveBg(page.page.background, ctx)
    if (bg?.kind === 'image-fill' || bg?.kind === 'image-cover' || bg?.kind === 'image-contain') {
      bg.rId = addMedia(bg.src)
      if (bg.kind === 'image-contain') {
        bg.uid = 'bgpic' + nid()
        shapes.unshift(bgPicSp(bg.uid)) // 第一层 = 最底（内容都画在它上面）
      } else {
        bg.xml = bg.xml.replace('BGPLACEHOLDER', bg.rId)
      }
    }

    // ── 关系编号（媒体之后）：讲稿 → 图表 ──────────────────────────────────
    // 不产图表的工程：编号与旧实现**逐字节一致**（rId1=slideLayout，rId2..=media，notesRel=media+2）。
    const notes = typeof page.page.notes === 'string' && page.page.notes.trim() ? page.page.notes.trim() : null
    const relBase = media.length + 2
    const notesRId = notes ? `rId${relBase}` : null
    chartRefs.forEach((c, k) => {
      c.rId = `rId${relBase + (notes ? 1 : 0) + k}`
    })
    for (let k = 0; k < chartRefs.length; k++) {
      const idx = shapes.findIndex((s) => typeof s === 'string' && s.includes(`__CHART_RID_${k}__`))
      if (idx >= 0) shapes[idx] = shapes[idx].replace(`__CHART_RID_${k}__`, chartRefs[k].rId)
    }

    slides.push({
      page,
      shapes,
      media,
      pics,
      counts,
      chartRefs,
      // 讲稿：只有非空字符串才产备注页（空/未写 = 与旧行为完全一致，不生成部件）
      notes,
      notesRId,
      notesNo: 0,
      spTree: `<p:spTree>${spTreeHeader()}${shapes.join('')}</p:spTree>`,
      bg,
    })
  }
  // 备注页编号：只为有讲稿的页分配（notesSlide1..N；无讲稿的页没有关系，也没有部件）
  let notesCount = 0
  for (const s of slides) if (s.notes) s.notesNo = ++notesCount

  // ── 原生图表编号（跨页递增，chart1..chartN）与部件生成 ──────────────────────
  // 每张原生图表 = 一个 chartN.xml + 一个内嵌工作簿（Microsoft_Excel_SheetN.xlsx），与 python-pptx 产物同构。
  const nativeCharts = []
  for (const s of slides) {
    for (const c of s.chartRefs ?? []) {
      const chartNo = nativeCharts.length + 1
      const names = chartPartNames(chartNo)
      c.chartNo = chartNo
      c.names = names
      nativeCharts.push({ id: c.el.id, chart: c.el.chart, pageNo: c.pageNo, pageName: c.pageName, chartNo, names })
    }
  }

  const files = {}
  files['[Content_Types].xml'] = contentTypes(slides, nativeCharts)
  files['_rels/.rels'] = rootRels()
  files['docProps/core.xml'] = coreProps(ctx)
  files['docProps/app.xml'] = appProps(ctx)
  files['ppt/presentation.xml'] = presentationXml(ctx, slides)
  files['ppt/_rels/presentation.xml.rels'] = presentationRels(slides)
  files['ppt/slideMasters/slideMaster1.xml'] = slideMasterXml()
  files['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = slideMasterRels()
  files['ppt/slideLayouts/slideLayout1.xml'] = slideLayoutXml()
  files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = slideLayoutRels()
  files['ppt/theme/theme1.xml'] = themeXml()
  if (notesCount > 0) {
    files['ppt/notesMasters/notesMaster1.xml'] = notesMasterXml()
    files['ppt/notesMasters/_rels/notesMaster1.xml.rels'] = notesMasterRels()
  }
  // 图表部件三件套（chartN.xml / chartN.xml.rels / 内嵌 xlsx）
  for (const ch of nativeCharts) {
    files[ch.names.chart] = nativeChartXml({ chart: ch.chart, chartNo: ch.chartNo })
    files[ch.names.rels] = nativeChartRels(ch.chartNo)
    files[ch.names.embed] = embeddedWorkbook(ch.chart)
  }

  for (let i = 0; i < slides.length; i++) {
    const s = slides[i]
    const n = i + 1
    files[`ppt/slides/slide${n}.xml`] = slideXml(s)
    // 备注页关系：rId 取媒体之后的下一个空闲号（媒体用 rId2..rId(1+media)）——见页面循环里的统一分配
    const notesRel = s.notesRId ? `<Relationship Id="${s.notesRId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${s.notesNo}.xml"/>` : ''
    if (s.notes) {
      files[`ppt/notesSlides/notesSlide${s.notesNo}.xml`] = notesSlideXml(s.notes)
      // 关键：notesSlide **必须自带 rels**（→ notesMaster + 回指本页幻灯）。
      // 2026-09-14 实测：缺这个 rels 时 python-pptx 能读，**PowerPoint 直接报"文件或目录损坏"**——
      // 参照 python-pptx 默认模板（PowerPoint 原生产物）的结构：rId1=notesMaster、rId2=slide。
      files[`ppt/notesSlides/_rels/notesSlide${s.notesNo}.xml.rels`] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="../notesMasters/notesMaster1.xml"/>'
        + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${n}.xml"/>`
        + '</Relationships>'
    }
    const srels = [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
      ...s.media.map((m) => `<Relationship Id="${m.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${m.part}"/>`),
      notesRel,
      ...(s.chartRefs ?? []).map((c) => `<Relationship Id="${c.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${c.chartNo}.xml"/>`),
      '</Relationships>',
    ].join('')
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = srels
    for (const m of s.media) {
      const bn = m.part
      try {
        files[`ppt/media/${bn}`] = await readFile(join(ctx.dir, m.srcPath))
      } catch {
        report.mediaPlaceholders = report.mediaPlaceholders ?? []
        report.mediaPlaceholders.push(bn)
        files[`ppt/media/${bn}`] = TINY_PNG
      }
    }
    // P0-2：媒体字节已就位 ⇒ 用真实像素尺寸把每张图按 fit 落到 OOXML（避免一律拉伸）
    if (s.pics.length) {
      let xml = files[`ppt/slides/slide${n}.xml`]
      for (const p of s.pics) {
        const m = s.media.find((x) => x.rId === p.rId)
        const buf = m ? files[`ppt/media/${m.part}`] : null
        const nat = Buffer.isBuffer(buf) ? imageInfo(buf) : null
        const built = picFitXml(p.el, p.rId, nat)
        xml = xml.replace(`__PICFILL_${p.uid}__`, built.fill).replace(`__PICXFRM_${p.uid}__`, built.xfrm)
      }
      files[`ppt/slides/slide${n}.xml`] = xml
    }
    // 1.2.6：背景图 fit 落地（与图片元素同一套算法/口径）
    //  cover   ⇒ 在 p:bg 的 blipFill 内补 <a:srcRect>（媒体像素读出后才能算）
    //  contain ⇒ 给 spTree 第一层的锁定图片形状写 blipFill + xfrm（等比居中；底色由 p:bg solidFill 提供）
    if (s.bg?.rId && (s.bg.kind === 'image-cover' || s.bg.kind === 'image-contain')) {
      let xml = files[`ppt/slides/slide${n}.xml`]
      const m = s.media.find((x) => x.rId === s.bg.rId)
      const buf = m ? files[`ppt/media/${m.part}`] : null
      const nat = Buffer.isBuffer(buf) ? imageInfo(buf) : null
      const known = nat && nat.width > 0 && nat.height > 0
      if (s.bg.kind === 'image-cover') {
        // 尺寸未知 ⇒ 不写 srcRect（回退到旧的"拉伸"，与图片元素 fallback 同口径）
        xml = xml.replace('__BG_SRC_RECT__', known ? coverSrcRect(nat.width / nat.height, ctx.size.width / ctx.size.height) : '')
      } else {
        const built = picFitXml({ bounds: { x: 0, y: 0, w: ctx.size.width, h: ctx.size.height }, fit: 'contain' }, s.bg.rId, nat)
        if (!known) report.warnings.push(`第 ${n} 页背景图 fit=contain 但读不到图片像素尺寸 ⇒ 已按 fill 降级`)
        xml = xml.replace(`__BGPICFILL_${s.bg.uid}__`, built.fill).replace(`__BGPICXFRM_${s.bg.uid}__`, built.xfrm)
      }
      files[`ppt/slides/slide${n}.xml`] = xml
    }
  }

  // P1 防线（测试反馈 ★）：导出产物 parity 回读——
  // layout 元素计数 == OOXML 计数 + 结构不变量（graphicFrame 无嵌套 a:xfrm = PowerPoint 弃帧根源）
  let tablesExp = 0, tablesOut = 0, imagesExp = 0, imagesOut = 0, illegal = 0
  for (let i = 0; i < slides.length; i++) {
    const s = slides[i]
    tablesExp += s.counts.table
    // 1.2.6：contain 背景是"真实图片形状"（见 resolveBg），产物里会多一个 <p:pic> ⇒ parity 期望值同步
    imagesExp += s.counts.image + (s.bg?.kind === 'image-contain' ? 1 : 0)
    const xml = files[`ppt/slides/slide${i + 1}.xml`]
    const txt = typeof xml === 'string' ? xml : String(xml)
    tablesOut += (txt.match(/graphicData uri="http:\/\/schemas\.openxmlformats\.org\/drawingml\/2006\/table"/g) ?? []).length
    imagesOut += (txt.match(/<p:pic>/g) ?? []).length
    if (txt.includes('<p:xfrm><a:xfrm>')) illegal++
  }
  // 备注 parity：页里有 notes 的页数 == 包里的 notesSlide 部件数；且每张 notesSlide 都被对应幻灯 rels 引用
  const notesExp = slides.filter((s) => s.notes).length
  const notesParts = Object.keys(files).filter((k) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(k))
  const notesOut = notesParts.length
  const notesRelOk = slides.filter((s) => s.notes).every((s) => String(files[`ppt/slides/_rels/slide${slides.indexOf(s) + 1}.xml.rels`]).includes(`notesSlide${s.notesNo}.xml`))
  // 多端箭头（阶段 A §7）：声明 `arrow: both` 的**头端**数（每条 both 线应写 1 个 headEnd）== 产物里的 `<a:headEnd` 计数。
  // 从产物反推（不是数中间变量）——"生成器以为写了、写盘路径把它丢了"这一类只有回读才抓得到。
  let arrowHeadsOut = 0
  for (let i = 0; i < slides.length; i++) {
    const raw = files[`ppt/slides/slide${i + 1}.xml`]
    const txt = typeof raw === 'string' ? raw : String(raw ?? '')
    arrowHeadsOut += (txt.match(/<a:headEnd\b/g) ?? []).length
  }
  const linesWrongAll = [...lineProof.wrong, ...polyProof.wrong]
  // 媒体 parity（2026-09-26 新增）：**不同 srcPath 数 == 包内媒体部件数**。
  // 为什么必须单独加一条：图数量 parity（imagesExp/imagesOut）只数 `<p:pic>`，两张不同的图塌成同一个部件时
  // 它依然是 2/2、ok=true（实测）。而"两张不同的图被写成同一个部件"= 成品里静默用错图，正是本插件最不能出的错。
  const mediaExpSet = new Set()
  for (const s of slides) for (const m of s.media) mediaExpSet.add(m.srcPath)
  const mediaOut = Object.keys(files).filter((k) => /^ppt\/media\//.test(k)).length
  // 内容级回读（2026-09-26 第二轮 启发 A）：**产物里到底有没有我们打算写的那句话、那格数据**。
  // 为什么必须补：此前 parity 只有**计数**（表/图/线/媒体）+ audit 的页数/尺寸/字号 ⇒
  // "预览层对、成品层丢字/串行/表格漏格"这一类抓不到。官方 office 技能同款纪律：
  // "Reopen the file to check the requested edits." 本检查**从产物反推内容**，不是读中间层。
  const textMissing = []
  const chartFramesMissing = []
  let textExp = 0
  let chartShapesExp = 0
  let chartShapesOut = 0
  for (let i = 0; i < slides.length; i++) {
    const slot = (ctx.pages ?? [])[i]
    if (slot === undefined) continue
    // `ctx.pages[i]` = `{ file, ref, page, name, index }`，元素在 `slot.page.elements`（DSL 原文：`elementId`）
    const elements = slot.page?.elements ?? []
    const pageNo = (slot.index ?? i) + 1
    const raw = files[`ppt/slides/slide${i + 1}.xml`]
    const txt = typeof raw === 'string' ? raw : String(raw ?? '')
    for (const el of elements) {
      const id = String(el.elementId ?? el.id ?? '?')
      const want = []
      if (el.elementType === 'text') {
        for (const line of String(el.content?.text ?? '').split('\n')) if (line.trim() !== '') want.push(line)
      } else if (el.elementType === 'table') {
        for (const v of [...(el.cols ?? []), ...((el.rows ?? []).flat())]) {
          if (v !== null && v !== undefined && String(v) !== '') want.push(String(v))
        }
      }
      for (const w of want) {
        textExp++
        if (!txt.includes(xm(w))) textMissing.push(`第 ${pageNo} 页/${id}: ${w.slice(0, 24)}`)
      }
      if (el.elementType === 'chart') {
        if (resolveChart(el.chart).opts.render === 'vector') {
          // 矢量拼绘（形状不是图表对象）⇒ 内容级判据只能是"该画的图形个数对不对"。
          chartShapesExp += chartShapeCountOf(el)
          const re = new RegExp(`name="${escapeRe(xm(id))}-`, 'g')
          chartShapesOut += (txt.match(re) ?? []).length
        } else {
          // 原生图表：判据在包级（部件数 + externalData 关系 + 内嵌工作簿数据 == deck 数据），见下面的 auditNativeCharts。
          // 幻灯片级还要自证"这个图表帧真的在产物里"（防止 graphicFrame 被静默丢弃/参数写错）。
          const frameOk = txt.includes(`name="${xm(id)}"`) && txt.includes('drawingml/2006/chart')
          if (!frameOk) chartFramesMissing.push(`第 ${pageNo} 页/${id}: slide XML 里没有图表帧（graphicFrame + graphicData uri=.../chart）`)
        }
      }
    }
  }
  // 原生图表部件自证（第三轮）：声明的 chart 元素数 == ppt/charts/*.xml 数；
  // 每个图表帧的 rId 真的指向 chartN.xml；chartN 的 externalData 关系真的指向存在的内嵌工作簿；
  // 内嵌工作簿 `xl/worksheets/sheet1.xml` 取值 == deck 数据（逐格比对）。
  const chartAudit = auditNativeCharts(files, nativeCharts.map((c) => ({ id: `${c.id}（第 ${c.pageNo} 页）`, chart: c.chart, chartPart: c.names.chart })))
  const chartRelMissing = []
  // 图表帧 → slide rels → chartN.xml 的链路自证（逐条从产物反查）
  for (let i = 0; i < slides.length; i++) {
    for (const c of slides[i].chartRefs ?? []) {
      const srels = String(files[`ppt/slides/_rels/slide${i + 1}.xml.rels`] ?? '')
      if (!srels.includes(`Id="${c.rId}"`) || !srels.includes(`../charts/chart${c.chartNo}.xml`)) {
        chartRelMissing.push(`第 ${i + 1} 页/${c.el.id}: slide rels 缺 ${c.rId} → chart${c.chartNo}.xml`)
      }
      if (!String(files[`ppt/slides/slide${i + 1}.xml`]).includes(`r:id="${c.rId}"`)) {
        chartRelMissing.push(`第 ${i + 1} 页/${c.el.id}: 图表帧没有引用 ${c.rId}`)
      }
    }
  }
  report.parity = {
    tablesExp, tablesOut, imagesExp, imagesOut, illegalFrames: illegal,
    linesExp: lineProof.exp, linesOut: lineProof.out, linesWrong: lineProof.wrong.length,
    // 折线（>2 点）与多端箭头（阶段 A 新增；无此类元素的工程全部为 0，既有断言不受影响）
    polyLinesExp: polyProof.exp, polyLinesOut: polyProof.out, polyLinesWrong: polyProof.wrong.length,
    // 附着线（阶段 A-④/⑤：attach 驱动坐标，导出侧独立复核端点落在被引用元素的对应边上）
    attachedLinesExp: attachProof.exp, attachedLinesOut: attachProof.out, attachedLinesWrong: [...attachProof.wrong],
    arrowEndsExp: arrowProof.headExp, arrowEndsOut: arrowHeadsOut,
    notesExp, notesOut,
    mediaExp: mediaExpSet.size, mediaOut,
    textExp, textMissing, chartShapesExp, chartShapesOut,
    chartFramesMissing,
    chartsExp: chartAudit.chartsExp, chartsOut: chartAudit.chartsOut,
    chartEmbedsOut: chartAudit.embedsOut, chartSheetsChecked: chartAudit.sheetsChecked,
    chartDataMismatch: chartAudit.dataMismatch, chartRelsMissing: [...chartAudit.relsMissing, ...chartRelMissing],
    ok: tablesExp === tablesOut && imagesExp === imagesOut && illegal === 0 &&
      lineProof.exp === lineProof.out && lineProof.wrong.length === 0 &&
      polyProof.exp === polyProof.out && polyProof.wrong.length === 0 &&
      attachProof.exp === attachProof.out && attachProof.wrong.length === 0 &&
      arrowProof.headExp === arrowHeadsOut && linesWrongAll.length === 0 &&
      notesExp === notesOut && notesRelOk && mediaExpSet.size === mediaOut &&
      textMissing.length === 0 && chartShapesExp === chartShapesOut &&
      chartFramesMissing.length === 0 && chartAudit.ok && chartRelMissing.length === 0,
  }

  // out：绝对路径原样使用；相对路径相对 deck 目录（反馈 E1 ★）
  const outPath = isAbsolute(out) ? out : join(ctx.dir, out)
  await writeFile(outPath, zipWrite(files))
  report.file = outPath
  report.slides = slides.length
  report.engine = engine
  // 原生图表清单（可观测，便于 smoke/验证脚本核对"第几个 chartN 是哪一页的哪个元素"）
  if (nativeCharts.length) {
    report.nativeCharts = nativeCharts.map((c) => ({ id: c.id, page: c.pageNo, chartNo: c.chartNo, part: c.names.chart, embed: c.names.embed }))
  }
  // 改名必须**可见**（不静默）：非 ASCII/空格或重名时部件名变了，报告里说明改成了什么。
  if (renamedMedia.size) report.mediaRenamed = [...renamedMedia].map(([src, part]) => `${src} → ppt/media/${part}`)
  return report
}

function spTreeHeader() {
  return '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
}

function xfrm(x, y, w, h, rot = 0, flips = '') {
  const r = rot ? ` rot="${Math.round(rot * 60000)}"` : ''
  return '<a:xfrm' + flips + r + '><a:off x="' + emu(x) + '" y="' + emu(y) + '"/><a:ext cx="' + emu(w) + '" cy="' + emu(h) + '"/></a:xfrm>'
}

/**
 * 描边属性。`arrow` 的 `<a:tailEnd>` **必须写在 `<a:ln>` 内部**（2026-09-14 修复）——
 * 旧实现把它拼在 `</a:ln>` 之后，PowerPoint 直接忽略 ⇒ 箭头全部消失（预览有、成品没有）。
 * OOXML 子元素顺序：fill → prstDash → join → headEnd → tailEnd。
 * `arrow` 取值（阶段 A）：`true|'end'` ⇒ 只写 tailEnd（既有语义，产物不变）；`'both'` ⇒ headEnd + tailEnd；
 * `line.dash`（阶段 A）：solid（缺省，**不写元素**）| dash | dot | dashDot ⇒ `<a:prstDash val="…">`。
 */
function lineSpPr(line, arrow = false) {
  const w = Math.round((line?.width ?? 1) * EMU)
  const a = arrowState(arrow)
  const dash = dashVal(line)
  const dashXml = dash ? '<a:prstDash val="' + dash + '"/>' : ''
  const head = a === 'both' ? '<a:headEnd type="triangle" w="med" len="med"/>' : ''
  const tail = a !== 'none' ? '<a:tailEnd type="triangle" w="med" len="med"/>' : ''
  return '<a:ln w="' + w + '"><a:solidFill><a:srgbClr val="' + hex(line?.color ?? '#000000') + '"/></a:solidFill>' + dashXml + head + tail + '</a:ln>'
}

// ── 阶段 A：折线 / 箭头两端 / 虚线（2026-09-27）─────────────────────────────
/** 箭头端语义白名单：true ≡ 'end'（向后兼容，产物不变）｜'both' 两端｜false/undefined 无箭头。 */
const ARROW_STATES = ['none', 'end', 'both']

/**
 * `arrow` 归一化：`true` 与 `'end'` 同义（既有产物不变）；`'both'` = 两端。
 * 非法值（如 `arrow: 'bogus'`）：schema 层负责拒收；万一漏到导出层 ⇒ 明确返回 'none'（**绝不静默产出坏 XML**），
 * 且由调用方 warnField 把这次降级写进 report.warnings（不静默）。
 */
function arrowState(arrow) {
  if (arrow === true || arrow === 'end') return 'end'
  if (arrow === 'both') return 'both'
  return 'none'
}

/** 虚线映射。OOXML ST_PresetLineDashVal 合法值：solid/dot/dash/dashDot/...（我们只放行白名单四种）。 */
const DASH_VALUES = { solid: 'solid', dash: 'dash', dot: 'dot', dashDot: 'dashDot' }

/**
 * `line.dash` → prstDash 值。
 * 缺省/`solid` ⇒ 返回 null ⇒ **完全不写 `<a:prstDash>`**（既有产物逐字节不变的关键）。
 * `dashDot` 拼写严格（OOXML 是 dashDot 不是 dashdot）；非法值 ⇒ null + 由调用方 warnField 报出降级。
 */
function dashVal(line) {
  const d = line?.dash
  if (d === undefined || d === null || d === 'solid') return null
  return DASH_VALUES[d] ?? null
}

/** 非法字段值告警（schema 是第一道闸；导出层是第二道 —— 两道都不许静默）。 */
function validateLineFields(el, warn) {
  const raw = el?.arrow
  const okArrow = raw === undefined || raw === null || typeof raw === 'boolean' || ARROW_STATES.includes(raw)
  if (!okArrow && warn) warn(el.id, `arrow 取值非法（${JSON.stringify(raw)}）⇒ 按"无箭头"导出；合法值：true | 'end' | 'both'`)
  const d = el?.line?.dash
  const okDash = d === undefined || d === null || Object.prototype.hasOwnProperty.call(DASH_VALUES, d)
  if (!okDash && warn) warn(el.id, `line.dash 取值非法（${JSON.stringify(d)}）⇒ 按 solid 导出；合法值：solid | dash | dot | dashDot`)
}

/**
 * N 点折线（>2 点）→ `a:custGeom` **开放路径**（moveTo + 若干 lnTo，**不 close**），描边、无填充，
 * 箭头挂在这条路径自己的 `a:ln` 上（headEnd/tailEnd）。设计依据：docs/08 §6 —— 折线必须是**一条**可描边的
 * 开放路径，否则两端箭头无从挂载（N 条独立直线只有首尾两条能挂，中间接缝还会露白）。
 *
 * 坐标：路径用抽象单位 0..100000，`a:path w/h` 与 `a:ext` 同比例 ⇒ DrawingML 线性映射回包围盒；
 * 映射方向与 `a:ext` 空间一致（y 向下），不做翻转。导出后由 polylineEndsFromXml() 从写出的 XML **反推**验证。
 *
 * 为什么**不复用** custGeomXml()：那条码路是 `shape.kind === 'custGeom'` 的产物（`fill` + `ln` 跟在几何之后），
 * 形状语义允许填色；折线必须"无填充 + 描边"，且改动既有 custGeom 写盘器会破坏"老工程产物逐字节不变"。
 *
 * 降级：若实测 PowerPoint 打开/渲染有问题，把 POLYLINE_MODE 改为 'segments' ⇒ N 条相邻重叠 1px 的直线
 * （箭头只挂首尾两条；中段接缝靠 1px 重叠遮住）。降级必须记录理由并进 parity（polyLinesExp/Out 照数）。
 */
const POLYLINE_MODE = 'openPath' // 'openPath' | 'segments'
const POLY_OVERLAP = 1 // 降级模式：相邻段端点**重叠** 1px（消接缝）

function openPathXml(points) {
  const xs = points.map((p) => Number(p[0]))
  const ys = points.map((p) => Number(p[1]))
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  // 退化（全同点/纯水平/纯垂直）：至少 1px 包围盒，避免 w/h=0 的路径 Space 除零
  const w = Math.max(1, Math.max(...xs) - x)
  const h = Math.max(1, Math.max(...ys) - y)
  const px = (v) => Math.round(((v - x) / w) * 100000)
  const py = (v) => Math.round(((v - y) / h) * 100000)
  const cmds = points.map((p, i) => `<a:${i === 0 ? 'moveTo' : 'lnTo'}><a:pt x="${px(p[0])}" y="${py(p[1])}"/></a:${i === 0 ? 'moveTo' : 'lnTo'}>`).join('')
  return '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/>'
    + `<a:pathLst><a:path w="100000" h="100000" fill="none">${cmds}</a:path></a:pathLst></a:custGeom>`
}

function polylineSp(el, proof, arrowProof, warnField) {
  const id = nid()
  const pts = el.points.map((p) => [Number(p[0]), Number(p[1])])
  if (pts.length < 2 || pts.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) {
    if (warnField) warnField(el.id, `points 不足 2 点或含非有限数值（${JSON.stringify(el.points)}）⇒ 按 1×1 退化点导出，不产坏 XML`)
    pts.length = 0
    pts.push([0, 0], [0, 0])
  }
  const arrow = arrowState(el.arrow)
  validateLineFields(el, warnField)
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  const w = Math.max(...xs) - x
  const h = Math.max(...ys) - y
  // 箭头端计数（parity 用）：每条 'both' 线声明 1 个头端；'end'/true 只声明尾端。
  if (arrow === 'both') arrowProof.headExp++

  if (POLYLINE_MODE === 'segments') {
    // 降级形态：N 条直线（straightConnector1），相邻端点重叠 POLY_OVERLAP px 去缝。
    // 箭头挂首段的 headEnd / 末段的 tailEnd ⇒ 仍满足"两端箭头"。
    const segs = []
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i]
      let b = pts[i + 1]
      if (i + 1 < pts.length - 1) {
        const dx = b[0] - a[0]
        const dy = b[1] - a[1]
        const len = Math.hypot(dx, dy) || 1
        b = [b[0] + (dx / len) * POLY_OVERLAP, b[1] + (dy / len) * POLY_OVERLAP]
      }
      const first = i === 0
      const last = i === pts.length - 2
      const segArrow = first && last ? arrow : first && arrow === 'both' ? 'end' : last ? arrow : 'none'
      segs.push(connectorSp({
        id: first ? el.id : `${el.id}~s${i}`,
        points: [a, b],
        line: el.line,
        arrow: segArrow === 'both' ? false : segArrow,
      }))
    }
    if (proof) {
      proof.out++
      // 降级形态的几何自证：段链首尾必须仍落在源 points 的首尾上（用直连两端核对）
      const back = connectorEndsFromXml(segs[0])
      const back2 = connectorEndsFromXml(segs[segs.length - 1])
      const same = back !== null && back2 !== null &&
        Math.abs(back[0][0] - pts[0][0]) < 0.01 && Math.abs(back[0][1] - pts[0][1]) < 0.01 &&
        Math.abs(back2[1][0] - pts[pts.length - 1][0]) < 0.01 && Math.abs(back2[1][1] - pts[pts.length - 1][1]) < 0.01
      if (!same) proof.wrong.push(`${el.id}: 降级 N 段直线的首段起点/末段终点与源 points 不一致（${JSON.stringify(pts)}）`)
    }
    return segs.join('')
  }

  // 首选形态：单条开放路径（a:custGeom）
  const xml = '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
    + '<p:spPr>' + xfrm(x, y, w, h) + openPathXml(pts) + '<a:noFill/>' + lineSpPr(el.line, el.arrow) + '</p:spPr>'
    + '<p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>'
  if (proof) {
    proof.out++
    const back = polylineEndsFromXml(xml, w, h)
    const same = back !== null && back.length === pts.length && back.every((p, i) =>
      Math.abs(p[0] - pts[i][0]) < 0.01 && Math.abs(p[1] - pts[i][1]) < 0.01)
    if (!same) {
      proof.wrong.push(`${el.id}: 源 points ${JSON.stringify(pts.map((p) => p.map((v) => Math.round(v * 100) / 100)))} → OOXML 开放路径反推 ${back === null ? '解析失败' : JSON.stringify(back.map((p) => p.map((v) => Math.round(v * 100) / 100)))}`)
    }
  }
  return xml
}

/**
 * 从折线 XML 反推页面坐标顶点（导出自证；也供测试复用）。
 * 语义：路径单位 0..pathW/pathH 经 `a:path w/h` → `a:ext cx/cy` 线性映射回包围盒，与 `a:ext` 同向（不做翻转）。
 */
export function polylineEndsFromXml(xml, w, h) {
  const off = xml.match(/<a:off x="(-?\d+)" y="(-?\d+)"\/>/)
  const ext = xml.match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/)
  const path = xml.match(/<a:path w="(\d+)" h="(\d+)"[^>]*>([\s\S]*?)<\/a:path>/)
  if (!off || !ext || !path) return null
  const x = Number(off[1]) / EMU
  const y = Number(off[2]) / EMU
  const cx = Number(ext[1]) / EMU
  const cy = Number(ext[2]) / EMU
  const pw = Number(path[1])
  const ph = Number(path[2])
  if (!(pw > 0) || !(ph > 0)) return null
  // w/h 由调用方给出时用于把 pt 归一映射；缺省则用 a:ext（两者一致）
  const outW = typeof w === 'number' ? w : cx
  const outH = typeof h === 'number' ? h : cy
  const pts = []
  for (const m of path[3].matchAll(/<a:(moveTo|lnTo)><a:pt x="(-?\d+)" y="(-?\d+)"\/><\/a:(?:moveTo|lnTo)>/g)) {
    if (m[1] === 'moveTo' && pts.length > 0) break
    pts.push([x + (Number(m[2]) / pw) * outW, y + (Number(m[3]) / ph) * outH])
  }
  return pts.length ? pts : null
}


// ── text ─────────────────────────────────────────────────────────────────
const FIT_TOL = 1 // 与 verify 的 TOL 一致：verify 通过 ⇒ 导出不缩字（反馈 E2 ★★）

function textSp(el, report, minFontSize) {
  const s = el.style
  const id = nid()
  // 1.3.0：缩字决策与下限已集中到 layout.autoFitOf（normalizePage 统一计算）——
  // 预览用同一个 fitFontSize，导出只消费结果并保留 report.autoFit/floorHit。
  // 未溢出/未缩字的工程：fontSize === s.fontSize，以下 XML 与旧实现逐字节一致。
  const fontSize = el.fitFontSize ?? s.fontSize
  if (el.autoFit) {
    report.autoFit.push({ id: el.id, from: el.autoFit.from, to: el.autoFit.to, floorHit: el.autoFit.floorHit })
  }
  // 1.3.0：letterSpacing → DrawingML a:rPr@spc（1/100 pt；与 CSS letter-spacing 同单位关系 1px=1pt=100）。
  const spc = Number.isFinite(Number(s.letterSpacing)) ? ` spc="${Math.round(Number(s.letterSpacing) * 100)}"` : ''
  const rPr =
    '<a:rPr lang="zh-CN" sz="' + Math.round(fontSize * 100) + '"' + (s.bold ? ' b="1"' : '') + (s.italic ? ' i="1"' : '') +
    spc +
    '><a:solidFill><a:srgbClr val="' + hex(s.color ?? '#000000') + '"/></a:solidFill>' +
    (s.fontFamily ? '<a:latin typeface="' + xm(s.fontFamily) + '"/><a:ea typeface="' + xm(s.fontFamily) + '"/>' : '') +
    '</a:rPr>'
  // 1.3.0：显式 lineHeight → a:pPr/a:lnSpc/a:spcPct（与 import-pptx.js 的 spcPct→lineHeight 解析对称）。
  // 缺省 lineHeight（未写）不输出任何 lnSpc，老工程导出字节不变。
  const pPr = s.lineHeightExplicit === true && Number.isFinite(Number(s.lineHeight))
    ? '<a:pPr algn="' + alignOf(s.align) + '" lvl="0"><a:lnSpc><a:spcPct val="' + Math.round(Number(s.lineHeight) * 100000) + '"/></a:lnSpc></a:pPr>'
    : '<a:pPr algn="' + alignOf(s.align) + '" lvl="0"/>'
  const body = String(el.content?.text ?? '').split(/\n/).map((line) => {
    return '<a:p>' + pPr + '<a:r>' + rPr + '<a:t>' + xm(line) + '</a:t></a:r></a:p>'
  }).join('')
  const bodyPr = s.wrap === false
    ? '<a:bodyPr wrap="none" lIns="0" rIns="0" tIns="0" bIns="0"/>'
    : '<a:bodyPr wrap="square" lIns="0" rIns="0" tIns="0" bIns="0"/>'
  const sp = '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>'
  return sp + '<p:spPr>' + xfrm(el.bounds.x, el.bounds.y, el.bounds.w, el.bounds.h) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
    + '<p:txBody>' + bodyPr + '<a:lstStyle/>' + body + '</p:txBody></p:sp>'
}

function alignOf(a) { return a === 'right' ? 'r' : a === 'center' ? 'ctr' : 'l' }

// ── shapes ────────────────────────────────────────────────────────────────
function shapeSp(el) {
  const id = nid()
  // v0.9.1：kind 直通 OOXML prst（白名单 = schema SHAPE_KINDS）；v0.11 候选 C：custGeom → custGeom 元素（几何零损失）
  if (el.kind === 'custGeom') {
    const fill = fillSpPr(el.fill)
    const ln = el.line ? lineSpPr(el.line) : '<a:ln><a:noFill/></a:ln>'
    return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
      + '<p:spPr>' + xfrm(el.bounds.x, el.bounds.y, el.bounds.w, el.bounds.h, el.rotation ?? 0)
      + custGeomXml(el.path) + fill + ln + '</p:spPr>'
      + '<p:txBody><a:bodyPr rtlCol="0" anchor="ctr"/><a:lstStyle/><a:p/></p:txBody></p:sp>'
  }
  const prst = el.kind && /^[A-Za-z]+$/.test(el.kind) ? el.kind : 'rect'
  const avLst = el.kind === 'roundRect' ? '<a:avLst><a:gd name="adj" fmla="val 8000"/></a:avLst>'
    : el.kind === 'chevron' ? '<a:avLst><a:gd name="adj" fmla="val 25000"/></a:avLst>'
      : el.kind === 'parallelogram' ? '<a:avLst><a:gd name="adj" fmla="val 25000"/></a:avLst>'
        : '<a:avLst/>'
  const fill = fillSpPr(el.fill)
  const ln = el.line ? lineSpPr(el.line) : '<a:ln><a:noFill/></a:ln>'
  return '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
    + '<p:spPr>' + xfrm(el.bounds.x, el.bounds.y, el.bounds.w, el.bounds.h, el.rotation ?? 0)
    + '<a:prstGeom prst="' + prst + '">' + avLst + '</a:prstGeom>' + fill + ln + '</p:spPr>'
    + '<p:txBody><a:bodyPr rtlCol="0" anchor="ctr"/><a:lstStyle/><a:p/></p:txBody></p:sp>'
}

/** v0.11 候选 C：PPTD path → custGeom XML（命令直通，几何零损失）。 */
function custGeomXml(path) {
  const p = path ?? {}
  const w = p.w ?? 100000
  const h = p.h ?? 100000
  const cmds = (p.commands ?? []).map((c) => {
    if (c.cmd === 'close') return '<a:close/>'
    if (c.cmd === 'arcTo') return '<a:arcTo wR="' + c.wR + '" hR="' + c.hR + '" stAng="' + c.stAng + '" swAng="' + c.swAng + '"/>'
    const pts = (c.pts ?? []).map((pt) => '<a:pt x="' + pt[0] + '" y="' + pt[1] + '"/>').join('')
    return '<a:' + c.cmd + '>' + pts + '</a:' + c.cmd + '>'
  }).join('')
  return '<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/>'
    + '<a:pathLst><a:path w="' + w + '" h="' + h + '">' + cmds + '</a:path></a:pathLst></a:custGeom>'
}

/** fill：'#hex' | {color, alpha?} | {type: gradient, stops: [{pos, color, alpha?}], angle} → OOXML fill。 */
function fillSpPr(fill) {
  if (!fill) return '<a:noFill/>'
  if (typeof fill === 'string') return '<a:solidFill>' + srgbClrXml(fill) + '</a:solidFill>'
  if (fill.color) return '<a:solidFill>' + srgbClrXml(fill.color, fill.alpha) + '</a:solidFill>'
  if (fill.type === 'gradient') {
    const gs = (fill.stops ?? []).map((s) => {
      const pos = Math.max(0, Math.min(100, Number(s.pos) || 0))
      return '<a:gs pos="' + Math.round(pos * 1000) + '">' + srgbClrXml(s.color, s.alpha) + '</a:gs>'
    }).join('')
    if (!gs) return '<a:noFill/>'
    const ang = fill.angle !== undefined ? Math.round(Math.max(0, ((Number(fill.angle) % 360) + 360) % 360) * 60000) : 5400000
    return '<a:gradFill rotWithShape="1"><a:gsLst>' + gs + '</a:gsLst><a:lin ang="' + ang + '" scaled="1"/></a:gradFill>'
  }
  return '<a:noFill/>'
}

/** srgbClr（可选 alpha 0-100）→ OOXML（v0.11 透明度闭环）。 */
function srgbClrXml(color, alpha) {
  return '<a:srgbClr val="' + hex(color) + '">' + (alpha !== undefined ? '<a:alpha val="' + Math.round(Number(alpha) * 1000) + '"/>' : '') + '</a:srgbClr>'
}

// ── line / connector ──────────────────────────────────────────────────────
/**
 * 连线导出（2026-09-14 修复方向丢失）：
 * `straightConnector1` 只画包围盒的**左上→右下**，线的真实走向必须由 `flipH`/`flipV` 表达：
 *   p2 在 p1 左侧 → flipH；p2 在 p1 上方 → flipV。
 * 漏写会镜像斜率；两条交叉线（如 × 的两笔）还会重叠成一条 —— 预览对、PowerPoint 里不对的根源。
 * `tailEnd`（箭头）始终落在画出的"终点"＝ p2，所以定点翻转后箭头方向自动正确。
 * 阶段 A：`arrow: 'both'` 时额外写 headEnd（落在**起点** p1 侧）；字段值经 validateLineFields 复核（非法值降级 + 告警）。
 * **2 点 + arrow: true + 无 dash 的产物与改动前逐字节一致**（dash 缺省不写元素、true ≡ 'end'）——回归硬门槛。
 */
function connectorSp(el, proof, arrowProof, warnField) {
  const id = nid()
  validateLineFields(el, warnField)
  if (arrowProof && arrowState(el.arrow) === 'both') arrowProof.headExp++
  const p1 = el.points[0]
  const p2 = el.points[1]
  const x1 = p1[0]
  const y1 = p1[1]
  const x2 = p2[0]
  const y2 = p2[1]
  const minX = Math.min(x1, x2)
  const minY = Math.min(y1, y2)
  // 包围盒必须**精确**等于线段跨度（2026-09-14 第二修：不再 max(1,…) 兜底）——
  // straightConnector1 是"包围盒对角"，水平线给 cy=1 会被画成 1pt/12pt 的**假斜线**
  // （预览平、PowerPoint 斜的根源）。cy=0 / cx=0 是合法表达（Office 自己也这么写）。
  let wdt = Math.abs(x2 - x1)
  let hgt = Math.abs(y2 - y1)
  if (wdt === 0 && hgt === 0) { wdt = 1; hgt = 1 } // 零长线（退化点）：给 1×1 以免被消费端丢弃
  const flips = (x2 < x1 ? ' flipH="1"' : '') + (y2 < y1 ? ' flipV="1"' : '')
  const xml = '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>'
    + '<p:spPr>' + xfrm(minX, minY, wdt, hgt, 0, flips) + '<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom>'
    + lineSpPr(el.line, el.arrow === true || el.arrow === 'end' ? true : el.arrow === 'both' ? 'both' : false) + '</p:spPr></p:cxnSp>'
  if (proof !== undefined && proof !== null) {
    proof.out++
    // 从写出的 XML 反推线段两端（OOXML 语义：本地 (0,0)→(w,h) 经 flip 映射回页面），必须与源 points 一致。
    const back = connectorEndsFromXml(xml)
    const same = back !== null &&
      Math.abs(back[0][0] - x1) < 0.01 && Math.abs(back[1][0] - x2) < 0.01 &&
      Math.abs(back[0][1] - y1) < 0.01 && Math.abs(back[1][1] - y2) < 0.01
    if (!same) proof.wrong.push(`${el.id}: 源 [[${x1},${y1}],[${x2},${y2}]] → OOXML 还原 ${back === null ? '解析失败' : JSON.stringify(back.map((p) => p.map((v) => Math.round(v * 100) / 100)))}`)
    // 箭头必须在 <a:ln> 内部（写在外面 PowerPoint 直接忽略）；两端箭头必须两端都在。
    const a = arrowState(el.arrow)
    if (a !== 'none' && !/<a:ln\b[^>]*>(?:(?!<\/a:ln>)[\s\S])*<a:tailEnd/.test(xml)) {
      proof.wrong.push(`${el.id}: arrow=${JSON.stringify(el.arrow)} 但 <a:tailEnd> 不在 <a:ln> 内（PowerPoint 会忽略箭头）`)
    }
    if (a === 'both' && !/<a:ln\b[^>]*>(?:(?!<\/a:ln>)[\s\S])*<a:headEnd/.test(xml)) {
      proof.wrong.push(`${el.id}: arrow='both' 但 <a:headEnd> 不在 <a:ln> 内`)
    }
  }
  return xml
}

/** 从 connector XML 反推页面坐标端点（导出自证用；也供测试复用）。 */
export function connectorEndsFromXml(xml) {
  const off = xml.match(/<a:off x="(-?\d+)" y="(-?\d+)"\/>/)
  const ext = xml.match(/<a:ext cx="(\d+)" cy="(\d+)"\/>/)
  if (!off || !ext) return null
  const x = Number(off[1]) / EMU
  const y = Number(off[2]) / EMU
  const w = Number(ext[1]) / EMU
  const h = Number(ext[2]) / EMU
  const flipH = /flipH="1"/.test(xml)
  const flipV = /flipV="1"/.test(xml)
  const start = [x + (flipH ? w : 0), y + (flipV ? h : 0)]
  const end = [x + (flipH ? 0 : w), y + (flipV ? 0 : h)]
  return [start, end]
}

// ── image ─────────────────────────────────────────────────────────────────
/** 图片节点：几何先留占位符，媒体字节读完之后由 `picFitXml` 按 fit 回填（见页面循环尾部）。 */
function picSp(el, rId, pics) {
  const id = nid()
  const uid = `p${id}`
  if (Array.isArray(pics)) pics.push({ uid, el, rId })
  return '<p:pic><p:nvPicPr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>'
    + '<p:blipFill>__PICFILL_' + uid + '__</p:blipFill>'
    + '<p:spPr>__PICXFRM_' + uid + '__<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
}

/**
 * 按 `fit` 计算 blipFill 与 xfrm（P0-2 修复）：
 * - `fill`（或缺省尺寸未知）⇒ 旧行为：`<a:stretch><a:fillRect/></a:stretch>`，整图拉伸填满；
 * - `cover` ⇒ 保持框不变，按纵横比差裁切 `<a:srcRect>`（ST_Percentage：100% = 100000）；
 * - `contain` ⇒ 等比缩到框内并居中（写更小的 ext + 偏移），不裁剪。
 * 缺省 fit 与预览层一致取 `cover`（render-html.js 的 `?? 'cover'`）。
 */
/**
 * cover 裁切：源图纵横比 imgA、目标框纵横比 boxA ⇒ `a:srcRect`（无需裁切返回空串）。
 * 图片元素与**页面背景图**共用同一份算法（2026-10-23 1.2.6：背景 fit 落地，避免两处各算一遍漂移）。
 */
function coverSrcRect(imgA, boxA) {
  if (Math.abs(imgA - boxA) <= 1e-6) return ''
  if (imgA > boxA) {
    const c = Math.round(((1 - boxA / imgA) / 2) * 100000)
    return '<a:srcRect l="' + c + '" r="' + c + '"/>'
  }
  const c = Math.round(((1 - imgA / boxA) / 2) * 100000)
  return '<a:srcRect t="' + c + '" b="' + c + '"/>'
}

function picFitXml(el, rId, nat) {
  const b = el.bounds ?? { x: 0, y: 0, w: 0, h: 0 }
  const fit = el.fit ?? 'cover'
  const known = nat && nat.width > 0 && nat.height > 0
  const plainFill = '<a:blip r:embed="' + rId + '"/><a:stretch><a:fillRect/></a:stretch>'
  const plainXfrm = xfrm(b.x, b.y, b.w, b.h)
  // 尺寸未知（未知格式/占位图解析失败）或几何非法 ⇒ 回退旧行为（拉伸），绝不制造 NaN 坐标
  if (fit === 'fill' || !known || !(b.w > 0 && b.h > 0)) return { fill: plainFill, xfrm: plainXfrm }
  const imgA = nat.width / nat.height
  const boxA = b.w / b.h
  if (fit === 'cover') {
    return {
      // 注意：`a:srcRect` 必须是 `a:blipFill` 的子元素、`a:blip` 的**兄弟**。
      // 写进 `<a:blip>` 里会被 PowerPoint 静默忽略（表现为"没裁切、照旧拉伸"，2026-10-22 实测踩过）。
      fill: '<a:blip r:embed="' + rId + '"/>' + coverSrcRect(imgA, boxA) + '<a:stretch><a:fillRect/></a:stretch>',
      xfrm: plainXfrm,
    }
  }
  // contain：等比缩放 + 居中
  const w = imgA > boxA ? b.w : b.h * imgA
  const h = imgA > boxA ? b.w / imgA : b.h
  const x = b.x + (b.w - w) / 2
  const y = b.y + (b.h - h) / 2
  return { fill: plainFill, xfrm: xfrm(x, y, w, h) }
}

// ── table ─────────────────────────────────────────────────────────────────
/** PowerPoint 默认表格样式（python-pptx/PowerPoint 落盘同一 GUID）；无样式时部分版本丢弃表格（P1 事故）。 */
const TABLE_STYLE_ID = '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}'

function tableFrame(el) {
  const id = nid()
  const rows = [el.header ? [...el.cols] : null, ...el.rows.map((r) => [...r])].filter(Boolean)
  const ncols = Math.max(1, ...rows.map((r) => r.length))
  const colW = Math.floor(emu(el.bounds.w) / ncols)
  const header = el.header
  const grid = '<a:tblGrid>' + Array.from({ length: ncols }, () => '<a:gridCol w="' + colW + '"/>').join('') + '</a:tblGrid>'
  const trs = rows.map((r, ri) => {
    const tds = Array.from({ length: ncols }, (_, ci) => {
      const cell = r[ci]
      const isH = header && ri === 0
      const fill = isH ? '<a:solidFill><a:srgbClr val="DDEBF7"/></a:solidFill>' : '<a:noFill/>'
      // 字号来自 normalizePage 的 fontPt（= max(11, theme.minFontSize)），不再硬编码 1100：
      // 硬编码会让 audit 档"最小字号 ≥ minFontSize"的断言对含表工程恒假，且用户在 DSL 里无法修正。
      const cellSz = Math.round((Number(el.fontPt) || 11) * 100)
      const rPr = '<a:rPr lang="zh-CN" sz="' + cellSz + '"' + (isH ? ' b="1"' : '') + '><a:solidFill><a:srgbClr val="1F2937"/></a:solidFill></a:rPr>'
      const tb = '<a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r>' + rPr + '<a:t>' + xm(cell ?? '') + '</a:t></a:r></a:p></a:txBody>'
      // P1 修复（测试反馈 ★）：tcPr 子元素顺序须为 lnL..lnB → fill → marL（ECMA-376 CT_TableCellProperties）；
      // anchor 是 tcPr 的属性而非 marL 的属性。
      return '<a:tc>' + tb + '<a:tcPr anchor="ctr">'
        + '<a:lnL><a:noFill/></a:lnL><a:lnR><a:noFill/></a:lnR><a:lnT><a:noFill/></a:lnT><a:lnB><a:noFill/></a:lnB>'
        + fill + '<a:marL l="45720" r="45720" t="22860" b="22860"/></a:tcPr></a:tc>'
    }).join('')
    return '<a:tr h="' + Math.floor(emu(el.bounds.h) / rows.length) + '">' + tds + '</a:tr>'
  }).join('')
  // P1 修复：graphicFrame 的 <p:xfrm> 直接含 <a:off>/<a:ext>（不能复用 spPr 的 xfrm()，
  // 其嵌套 <a:xfrm> 属非法结构——PowerPoint 打开时静默丢弃整帧，HTML 预览不受影响，极具迷惑性）。
  return '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="' + id + '" name="' + xm(el.id) + '"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
    + '<p:xfrm><a:off x="' + emu(el.bounds.x) + '" y="' + emu(el.bounds.y) + '"/><a:ext cx="' + emu(el.bounds.w) + '" cy="' + emu(el.bounds.h) + '"/></p:xfrm>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">'
    + '<a:tbl><a:tblPr firstRow="' + (header ? 1 : 0) + '" bandRow="0"><a:tableStyleId>' + TABLE_STYLE_ID + '</a:tableStyleId></a:tblPr>'
    + grid + trs + '</a:tbl>'
    + '</a:graphicData></a:graphic></p:graphicFrame>'
}

// ── chart（矢量拼绘）───────────────────────────────────────────────────────
/** 正则元字符转义（元素 id 可能含 `(`、`.` 等；用于"这个图表的形状有没有真的写进产物"）。 */
function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 一个 chart 元素**应当**在产物里画出多少个形状（与下面的 `chartSp` 一一对应；改 chartSp 必须同步改这里）。
 * bar：每个数值一根矩形；line：每系列 (点数−1) 条连接线 + 每个点一个圆点；pie：每个正数一个扇区。
 */
function chartShapeCountOf(el) {
  const data = chartData(el.chart)
  const kind = el.chart?.type
  if (kind === 'bar') return data.series.reduce((n, s) => n + s.values.length, 0)
  if (kind === 'line') return data.series.reduce((n, s) => n + Math.max(0, s.values.length - 1) + s.values.length, 0)
  if (kind === 'pie') return (data.series[0]?.values ?? []).filter((v) => v > 0).length
  return 0
}

function chartSp(el) {
  // 1.3.0：vector 图表与预览 chartSvg 共用 vectorChartGeometry（同一 pad/柱宽/点半径/饼图半径与圆心），
  // 修复旧 chartSp 自带 0.06h/0.24h/0.12w 等另一套几何 ⇒ `render: vector` 预览≠成品。
  const bx0 = el.bounds.x
  const by0 = el.bounds.y
  const w = el.bounds.w
  const h = el.bounds.h
  const geo = vectorChartGeometry(el.chart, w, h)
  const { m, pad, iw, ih, slot, y0, y } = geo
  const colors = m.colors
  const out = []

  if (m.type === 'bar') {
    const grouped = m.series.length > 1
    m.series.forEach((s, si) => {
      s.values.forEach((v, i) => {
        const cx = pad.l + slot * i + slot / 2
        const bw = Math.max(2, grouped ? (slot * 0.7) / m.series.length : slot * 0.5)
        const off = grouped ? (si - (m.series.length - 1) / 2) * (bw + 1.5) : 0
        const bh = Math.max(1, Math.abs(y(v) - y0))
        const by = v >= 0 ? y(v) : y0
        out.push(shapeSp({ id: el.id + '-b' + i + '-' + si, kind: 'rect', bounds: { x: bx0 + cx + off - bw / 2, y: by0 + by, w: bw, h: bh }, fill: colors[si % colors.length] }))
      })
    })
  } else if (m.type === 'line') {
    m.series.forEach((s, si) => {
      for (let i = 1; i < s.values.length; i++) {
        const x1 = bx0 + pad.l + slot * (i - 1) + slot / 2
        const y1 = by0 + y(s.values[i - 1])
        const x2 = bx0 + pad.l + slot * i + slot / 2
        const y2 = by0 + y(s.values[i])
        out.push(connectorSp({ id: el.id + '-L' + i, points: [[x1, y1], [x2, y2]], line: { color: colors[si % colors.length], width: 2 } }))
      }
      s.values.forEach((v, i) => {
        const cx = bx0 + pad.l + slot * i + slot / 2
        const cy = by0 + y(v)
        out.push(shapeSp({ id: el.id + '-d' + i + '-' + si, kind: 'ellipse', bounds: { x: cx - 2.5, y: cy - 2.5, w: 5, h: 5 }, fill: colors[si % colors.length] }))
      })
    })
  } else if (m.type === 'pie') {
    const v = m.series[0]?.values ?? []
    const total = v.reduce((a, b) => a + Math.max(0, b), 0) || 1
    const r = Math.min(iw, ih) / 2 - 2
    const cx = bx0 + pad.l + iw / 2
    const cy = by0 + pad.t + ih / 2
    let ang = -90 * 60000
    v.forEach((val, i) => {
      if (val <= 0) return
      const frac = Math.max(0, val) / total
      const span = Math.round(frac * 360 * 60000)
      const gd1 = Math.abs(ang % (360 * 60000))
      const gd2 = Math.abs((ang + span) % (360 * 60000))
      const gid = nid()
      const oval = '<a:off x="' + Math.round((cx - r) * EMU) + '" y="' + Math.round((cy - r) * EMU) + '"/><a:ext cx="' + Math.round(r * 2 * EMU) + '" cy="' + Math.round(r * 2 * EMU) + '"/>'
      out.push('<p:sp><p:nvSpPr><p:cNvPr id="' + gid + '" name="' + xm(el.id) + '-p' + i + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>'
        + '<p:spPr><a:xfrm>' + oval + '</a:xfrm>'
        + '<a:prstGeom prst="pie"><a:avLst><a:gd name="adj1" fmla="val ' + gd1 + '"/><a:gd name="adj2" fmla="val ' + gd2 + '"/></a:avLst></a:prstGeom>'
        + '<a:solidFill><a:srgbClr val="' + hex(colors[i % colors.length]) + '"/></a:solidFill><a:ln><a:noFill/></a:ln>'
        + '</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>')
      ang += span
    })
  }
  return out
}

// ── package parts ─────────────────────────────────────────────────────────
/**
 * `[Content_Types].xml`。
 * `nativeCharts`（第三轮）：每个 `ppt/charts/chartN.xml` 一条 Override（`drawingml.chart+xml`），
 * 并补 `<Default Extension="xlsx">`（内嵌数据工作簿是 `ppt/embeddings/*.xlsx`）。
 * 无原生图表的工程**逐字节不变**（老工程/回归样例零变化）。
 */
function contentTypes(slides, nativeCharts = []) {
  const notes = slides.filter((s) => s.notes)
  const overrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
    ...(notes.length ? ['<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>'] : []),
    ...slides.map((_, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'),
    ...notes.map((s) => '<Override PartName="/ppt/notesSlides/notesSlide' + s.notesNo + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>'),
    ...nativeCharts.map((c) => '<Override PartName="/' + c.names.chart + '" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>'),
  ]
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/>'
    + '<Default Extension="jpg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/>'
    + '<Default Extension="webp" ContentType="image/webp"/>'
    + (nativeCharts.length ? '<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>' : '')
    + overrides.join('') + '</Types>'
}

function rootRels() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    + '</Relationships>'
}

function coreProps(ctx) {
  const d = new Date().toISOString()
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:title>' + xm(ctx.deck.title ?? 'deck') + '</dc:title><dc:creator>dsh-ppt-studio</dc:creator><cp:lastModifiedBy>dsh-ppt-studio</cp:lastModifiedBy>'
    + '<dcterms:created xmlns:dcterms="http://purl.org/dc/terms/" xsi:type="dcterms:W3CDTF" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' + d + '</dcterms:created>'
    + '<dcterms:modified xmlns:dcterms="http://purl.org/dc/terms/" xsi:type="dcterms:W3CDTF" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' + d + '</dcterms:modified>'
    + '</cp:coreProperties>'
}

function appProps(ctx) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
    + '<Application>dsh-ppt-studio</Application><Slides>' + ctx.pages.length + '</Slides></Properties>'
}

function presentationXml(ctx, slides) {
  const sldIdLst = slides.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>').join('')
  // 注意：**不写 <p:notesMasterIdLst>**。备注母版只通过 presentation.xml.rels 里的 notesMaster 关系挂载
  //（与 PowerPoint 原生模板 / python-pptx 产物同构）。2026-09-14 实测：多写这个元素，PowerPoint 直接报
  // "文件或目录损坏"（0x80070570）——python-pptx 却照读不误。减量二分定位：撤掉它即恢复正常。
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
    + '<p:sldIdLst>' + sldIdLst + '</p:sldIdLst>'
    + '<p:sldSz cx="' + emu(ctx.size.width) + '" cy="' + emu(ctx.size.height) + '"/><p:notesSz cx="6858000" cy="9144000"/>'
    + '<p:defaultTextStyle><a:lvl1pPr algn="l"><a:defRPr sz="1800"/></a:lvl1pPr><a:lvl2pPr><a:defRPr sz="1400"/></a:lvl2pPr><a:lvl3pPr><a:defRPr sz="1200"/></a:lvl3pPr><a:lvl4pPr><a:defRPr sz="1200"/></a:lvl4pPr><a:lvl5pPr><a:defRPr sz="1200"/></a:lvl5pPr></p:defaultTextStyle>'
    + '</p:presentation>'
}

function presentationRels(slides) {
  const r = slides.map((_, i) => '<Relationship Id="rId' + (i + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>').join('')
  const notesMaster = slides.some((s) => s.notes) ? `<Relationship Id="rId${slides.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster" Target="notesMasters/notesMaster1.xml"/>` : ''
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>'
    + r + notesMaster + '</Relationships>'
}

function slideMasterXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + '<p:cSld><p:spTree>' + spTreeHeader() + '</p:spTree></p:cSld>'
    + '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
    + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
    + '<p:txStyles><p:titleStyle><a:lvl1pPr algn="l"/></p:titleStyle><p:bodyStyle><a:lvl1pPr algn="l"/></p:bodyStyle><p:otherStyle><a:lvl1pPr algn="l"/></p:otherStyle></p:txStyles>'
    + '</p:sldMaster>'
}

function slideMasterRels() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>'
    + '</Relationships>'
}

function slideLayoutXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">'
    + '<p:cSld name="blank"><p:spTree>' + spTreeHeader() + '</p:spTree></p:cSld>'
    + '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>'
}

function slideLayoutRels() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>'
    + '</Relationships>'
}

function slideXml(s) {
  const bg = s.bg ? ['<p:bg>', s.bg.xml, '</p:bg>'].join('') : ''
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + '<p:cSld>' + bg + s.spTree + '</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
}

// ── 备注页（讲稿）：2026-09-14 新增 ────────────────────────────────────────────
// 结构对齐 PowerPoint/python-pptx 的实际产物：presentation → notesMasterIdLst + rels → notesMaster（含 theme rel），
// slide → rels（notesSlide）→ notesSlide（body 占位符 + 段落文本）。缺 notesMaster 时 PowerPoint 会在打开时自行补，
// 但产物就不是"标准包"了——所以宁可多两个小部件，保持与真实 pptx 同构。
const P_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'

/** 讲稿文本 → notesSlide。
 *  结构照 python-pptx 默认模板（PowerPoint 原生产物）复核过：
 *  ① notesSlide 的占位符 **必须能在 notesMaster 里找到对应项**（body 用 idx="3"、幻灯图 sldImg idx="2"）；
 *  ② notesSlide 必须自带 rels（→ notesMaster + 回指本页幻灯），见调用处。
 *  2026-09-14 实测教训：占位符 idx 对不上 / 缺 rels 时 python-pptx 能读，**PowerPoint 报"文件或目录损坏"**。 */
function notesSlideXml(notes) {
  const paras = String(notes).split(/\r?\n/)
    .map((line) => '<a:p><a:r><a:rPr lang="zh-CN" dirty="0"/><a:t>' + xm(line) + '</a:t></a:r></a:p>')
    .join('')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notes ' + P_NS + '>'
    + '<p:cSld><p:spTree>' + spTreeHeader()
    + '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
    + '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" sz="quarter" idx="3"/></p:nvPr></p:nvSpPr>'
    + '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>' + paras + '</p:txBody></p:sp>'
    + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>'
}

/** 备注母版的占位符表（几何取自 PowerPoint 原生 notesMaster：notesSz = 6858000×9144000 EMU）。 */
const NOTES_PH = [
  { id: 2, name: 'Header Placeholder 1', ph: '<p:ph type="hdr" sz="quarter"/>', off: [0, 0], ext: [2971800, 457200], algn: 'l' },
  { id: 3, name: 'Date Placeholder 2', ph: '<p:ph type="dt" idx="1"/>', off: [3884613, 0], ext: [2971800, 457200], algn: 'r' },
  { id: 4, name: 'Slide Image Placeholder 3', ph: '<p:ph type="sldImg" idx="2"/>', off: [1143000, 685800], ext: [4572000, 3429000] },
  { id: 5, name: 'Notes Placeholder 4', ph: '<p:ph type="body" sz="quarter" idx="3"/>', off: [685800, 4343400], ext: [5486400, 4114800] },
  { id: 6, name: 'Footer Placeholder 5', ph: '<p:ph type="ftr" sz="quarter" idx="4"/>', off: [0, 8685213], ext: [2971800, 457200], algn: 'l' },
  { id: 7, name: 'Slide Number Placeholder 6', ph: '<p:ph type="sldNum" sz="quarter" idx="5"/>', off: [3884613, 8685213], ext: [2971800, 457200], algn: 'r' },
]

/** 最小但**完整**的 notesMaster（CT_NotesMaster 顺序：cSld → clrMap → notesStyle）。
 *  占位符不能省：notesSlide 里的 ph 必须在此有对应项，否则 PowerPoint 判包损坏。 */
function notesMasterXml() {
  const sp = (p) => '<p:sp><p:nvSpPr><p:cNvPr id="' + p.id + '" name="' + p.name + '"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>' + p.ph + '</p:nvPr></p:nvSpPr>'
    + '<p:spPr><a:xfrm><a:off x="' + p.off[0] + '" y="' + p.off[1] + '"/><a:ext cx="' + p.ext[0] + '" cy="' + p.ext[1] + '"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
    + '<p:txBody><a:bodyPr vert="horz" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0"/><a:lstStyle>'
    + (p.algn ? '<a:lvl1pPr algn="' + p.algn + '"><a:defRPr sz="1200"/></a:lvl1pPr>' : '')
    + '</a:lstStyle><a:p><a:endParaRPr lang="zh-CN"/></a:p></p:txBody></p:sp>'
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:notesMaster ' + P_NS + '>'
    + '<p:cSld><p:spTree>' + spTreeHeader() + NOTES_PH.map(sp).join('') + '</p:spTree></p:cSld>'
    + '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
    + '<p:notesStyle><a:lvl1pPr algn="l"><a:defRPr sz="1200"/></a:lvl1pPr></p:notesStyle>'
    + '</p:notesMaster>'
}

function notesMasterRels() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>'
    + '</Relationships>'
}

/** 页面背景 → 导出结构。
 *  - `{ kind:'solid', xml }`
 *  - `{ kind:'image-fill'|'image-cover', src, rId, xml }`：`p:bg` 的 blipFill；cover 预留
 *    `__BG_SRC_RECT__`（媒体字节读出后用真实像素补 `<a:srcRect>`，与图片元素同一算法）
 *  - `{ kind:'image-contain', src, rId, uid, xml }`：`p:bg` 只放**纯色底**，图片另以
 *    "整页锁定图片形状"挂在 spTree 第一层（`p:bg` 单一填充无法表达 contain 留白）。
 *  缺省 fit 与预览层一致取 `cover`（render-html 的 `bg.fit ?? 'cover'`）。
 */
function resolveBg(bg, ctx) {
  if (!bg) return null
  if (typeof bg === 'string') {
    return { kind: 'solid', xml: '<p:bgPr><a:solidFill><a:srgbClr val="' + hex(ctx.resolveColor(bg)) + '"/></a:solidFill><a:effectLst/></p:bgPr>' }
  }
  if (bg.type === 'solid') {
    return { kind: 'solid', xml: '<p:bgPr><a:solidFill><a:srgbClr val="' + hex(ctx.resolveColor(bg.color ?? '#FFFFFF')) + '"/></a:solidFill><a:effectLst/></p:bgPr>' }
  }
  if (bg.type === 'image') {
    const fit = ['cover', 'contain', 'fill'].includes(bg.fit) ? bg.fit : 'cover'
    if (fit === 'contain') {
      // contain 的留白需要底色：允许 background.color 指定；缺省白（与"无背景"页一致）。
      const base = bg.color ? ctx.resolveColor(bg.color) : '#FFFFFF'
      return {
        kind: 'image-contain',
        src: bg.src,
        rId: null,
        uid: null, // 由调用方分配占位 uid
        xml: '<p:bgPr><a:solidFill><a:srgbClr val="' + hex(base) + '"/></a:solidFill><a:effectLst/></p:bgPr>',
      }
    }
    return {
      kind: fit === 'fill' ? 'image-fill' : 'image-cover',
      src: bg.src,
      rId: null, // 由调用方 addMedia 后回填
      xml: fit === 'fill'
        ? '<p:bgPr><a:blipFill><a:blip r:embed="BGPLACEHOLDER"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr>'
        : '<p:bgPr><a:blipFill><a:blip r:embed="BGPLACEHOLDER"/>__BG_SRC_RECT__<a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr>',
    }
  }
  return null
}

/** contain 背景的"整页锁定图片形状"：放在 spTree 第一层（内容之下），锁住移动/缩放/选中，避免被当成普通素材拖动。 */
function bgPicSp(uid) {
  const id = nid()
  return '<p:pic><p:nvPicPr><p:cNvPr id="' + id + '" name="背景图（contain，自动）"/><p:cNvPicPr><a:picLocks noChangeAspect="1" noMove="1" noResize="1" noSelect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>'
    + '<p:blipFill>__BGPICFILL_' + uid + '__</p:blipFill>'
    + '<p:spPr>__BGPICXFRM_' + uid + '__<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>'
}

function themeXml() {
  const clr = [
    ['dk1', '000000'], ['lt1', 'FFFFFF'], ['dk2', '1F2937'], ['lt2', 'F3F4F6'],
    ['accent1', '2563EB'], ['accent2', 'F59E0B'], ['accent3', '10B981'], ['accent4', 'EF4444'],
    ['accent5', '8B5CF6'], ['accent6', '06B6D4'], ['hlink', '2563EB'], ['folHlink', '7C3AED'],
  ].map(([n, v]) => '<a:' + n + '><a:srgbClr val="' + v + '"/></a:' + n + '>').join('')
  const fill = '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
  const ln = '<a:lnStyleLst>'
    + '<a:ln w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
    + '<a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
    + '<a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'
    + '</a:lnStyleLst>'
  const eff = '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
  const bg = '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>'
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Studio">'
    + '<a:themeElements><a:clrScheme name="Studio">' + clr + '</a:clrScheme>'
    + '<a:fontScheme name="Studio"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont>'
    + '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
    + '<a:fmtScheme name="Studio">' + fill + ln + eff + bg + '</a:fmtScheme>'
    + '</a:themeElements></a:theme>'
}
