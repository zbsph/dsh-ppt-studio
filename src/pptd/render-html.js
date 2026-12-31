/**
 * PPTD → HTML 预览渲染器 + layout.json（渲染器同源快照）。
 * 产出 preview/<n>_<name>.html（单页）、preview/deck.html（整览）、preview/layout.json。
 */
import { writeFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { normalizePage } from './layout.js'
import { chartSvg, chartIssue } from './svgCharts.js'

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * deck 输入指纹（deck.yaml + pages/** 的**内容**；顺序稳定）——写入 layout.json，供 `ppt_verify`
 * 判断快照是否过期（2026-10-23 1.2.6：旧实现存在 layout.json 就直接用，手改 YAML 后会基于旧快照报"✓ 通过"）。
 * 读盘而不是复用内存 ctx：renderDeck 与 verify 两条路径必须得到**同一份**指纹。
 */
export async function deckInputsHash(dir) {
  const h = createHash('sha256')
  let deckTxt = ''
  try { deckTxt = await readFile(join(dir, 'deck.yaml'), 'utf8') } catch { /* 无 deck.yaml 时按空 */ }
  h.update('deck.yaml\0' + deckTxt + '\0')
  const walk = async (d, prefix = '') => {
    let ents = []
    try { ents = await readdir(d, { withFileTypes: true }) } catch { return [] }
    const files = []
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) files.push(...await walk(join(d, e.name), prefix + e.name + '/'))
      else files.push(prefix + e.name)
    }
    return files
  }
  for (const rel of await walk(join(dir, 'pages'))) {
    const buf = await readFile(join(dir, 'pages', rel))
    h.update('page\0' + rel + '\0' + buf.toString('utf8') + '\0')
  }
  return h.digest('hex')
}

/** 快照新鲜度：返回 null = 新鲜；否则返回"为什么过期"（供 ppt_verify 自动重渲并打印原因）。 */
export function layoutStale(layout, currentHash) {
  if (!layout || typeof layout.inputsHash !== 'string' || !layout.inputsHash) {
    return '旧版 layout.json 没有输入指纹（无法判断是否过期）'
  }
  if (layout.inputsHash !== currentHash) return 'deck/pages 在上次渲染后已被修改'
  return null
}

/**
 * v0.9.1 常见 prst → clip-path polygon（百分比点，近似 OOXML prst 几何）。
 */
// 1.3.0：预览默认字体栈与导出一致（导出未写 typeface 时继承 theme minorFont = Calibri / Microsoft YaHei）。
const DEFAULT_FONT_CSS = "Calibri, 'Microsoft YaHei', sans-serif"
const SHAPE_POLY = {
  triangle: '50% 0,0 100%,100% 100%',
  rightArrow: '0 30%,55% 30%,55% 0,100% 50%,55% 100%,55% 70%,0 70%',
  leftArrow: '100% 30%,45% 30%,45% 0,0 50%,45% 100%,45% 70%,100% 70%',
  upArrow: '30% 100%,30% 45%,0 45%,50% 0,100% 45%,70% 45%,70% 100%',
  downArrow: '30% 0,30% 55%,0 55%,50% 100%,100% 55%,70% 55%,70% 0',
  leftRightArrow: '0 50%,25% 25%,25% 40%,75% 40%,75% 25%,100% 50%,75% 75%,75% 60%,25% 60%,25% 75%',
  pentagon: '50% 0,100% 38%,82% 100%,18% 100%,0 38%',
  hexagon: '25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%',
  // 1.3.0：与 export-pptx shapeSp 的 avLst adj 对齐：chevron/parallelogram adj=25000 ⇒ 25%。
  chevron: '0 0,75% 0,100% 50%,75% 100%,0 100%,25% 50%',
  parallelogram: '25% 0,100% 0,75% 100%,0 100%',
  diamond: '50% 0,100% 50%,50% 100%,0 50%',
  octagon: '30% 0,70% 0,100% 30%,100% 70%,70% 100%,30% 100%,0 70%,0 30%',
  star5: '50% 0,61% 36%,98% 35%,68% 57%,79% 92%,50% 70%,21% 92%,32% 57%,2% 35%,39% 36%',
  flowchartDecision: '50% 0,100% 50%,50% 100%,0 50%',
  flowchartData: '20% 0,100% 0,80% 100%,0 100%',
  // 1.3.0：此前缺该键 ⇒ 预览退化成普通矩形（导出写 prst=notchedRightArrow）。近似 OOXML preset。
  notchedRightArrow: '0 30%,55% 30%,55% 0,100% 50%,55% 100%,55% 70%,0 70%,15% 50%',
}

/** OOXML prstDash 预设比例（线宽 d）：dash=4d/3d｜dot=d/3d｜dashDot=4d/3d/d/3d → SVG stroke-dasharray。 */
function dashArrayOf(dash, width) {
  const d = Number(width) || 1
  if (dash === 'dash') return `${d * 4} ${d * 3}`
  if (dash === 'dot') return `${d} ${d * 3}`
  if (dash === 'dashDot') return `${d * 4} ${d * 3} ${d} ${d * 3}`
  return ''
}

function isDashedLine(line) {
  return !!(line && line.dash && line.dash !== 'solid')
}

function fmt(v) { return Number(v).toFixed(2) }

function polyPointsPx(poly, w, h) {
  return String(poly).split(',').map((pair) => {
    const [px, py] = pair.trim().split(/\s+/)
    return `${fmt(parseFloat(px) / 100 * w)},${fmt(parseFloat(py) / 100 * h)}`
  }).join(' ')
}

/** 1.3.0：shape 的 line.dash 预览描边（SVG overlay，与导出 prstDash 同源）。返回 '' 表示走原 CSS solid border。 */
function shapeDashOverlay(el, w, h, padPx) {
  if (!el.line || !isDashedLine(el.line)) return ''
  const sw = Number(el.line.width ?? 1)
  const color = String(el.line.color ?? '#000000')
  const dash = dashArrayOf(el.line.dash, sw)
  const stroke = `fill="none" stroke="${color}" stroke-width="${sw}"` + (dash ? ` stroke-dasharray="${dash}"` : '')
  let geom = ''
  const kind = el.kind ?? 'rect'
  if (kind === 'ellipse') {
    geom = `<ellipse cx="${fmt(w / 2)}" cy="${fmt(h / 2)}" rx="${fmt(w / 2)}" ry="${fmt(h / 2)}" ${stroke}/>`
  } else if (kind === 'roundRect' || kind === 'flowchartTerminator') {
    const r = kind === 'roundRect' ? Math.min(w, h) * 0.08 : Math.min(w, h) / 2
    geom = `<rect x="0" y="0" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(r)}" ry="${fmt(r)}" ${stroke}/>`
  } else {
    const poly = SHAPE_POLY[kind]
    geom = poly
      ? `<polygon points="${polyPointsPx(poly, w, h)}" ${stroke} stroke-linejoin="round"/>`
      : `<rect x="0" y="0" width="${fmt(w)}" height="${fmt(h)}" ${stroke}/>`
  }
  return `<svg class="el-shape-stroke" style="position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">${geom}</svg>`
}

/** fill：'#hex' | {color, alpha} | {type: gradient, stops(可含 alpha), angle} → CSS background/fill。 */
function fillCss(fill) {
  if (typeof fill === 'string') return fill
  if (fill && typeof fill === 'object') {
    if (fill.type === 'gradient') {
      const stops = (fill.stops ?? []).map((s) => `${s.alpha !== undefined ? hexToRgba(s.color, s.alpha) : s.color} ${s.pos}%`).join(', ')
      if (!stops) return '#CCCCCC'
      const ang = fill.angle ?? 90 // OOXML 0°=左→右；CSS 0deg=下→上 → +90 归一
      return `linear-gradient(${(ang + 90) % 360}deg, ${stops})`
    }
    if (fill.color && fill.alpha !== undefined) return hexToRgba(fill.color, fill.alpha)
    if (fill.color) return fill.color
  }
  return '#CCCCCC'
}

/** hex + alpha(0-100) → rgba()。 */
function hexToRgba(hex, alpha) {
  const s = String(hex).replace('#', '').padEnd(6, '0')
  const r = parseInt(s.slice(0, 2), 16)
  const g = parseInt(s.slice(2, 4), 16)
  const b = parseInt(s.slice(4, 6), 16)
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, Number(alpha) / 100)).toFixed(3)})`
}

/** custGeom path.commands → SVG path d（arcTo 弧转换：OOXML stAng 0=3 点钟，y 向下正角顺时针）。 */
function svgPathD(path) {
  const d = []
  let cur = null
  for (const c of path.commands ?? []) {
    if (c.cmd === 'moveTo') { cur = c.pts[0]; d.push(`M ${cur[0]} ${cur[1]}`) }
    else if (c.cmd === 'lnTo') { cur = c.pts[0]; d.push(`L ${cur[0]} ${cur[1]}`) }
    else if (c.cmd === 'quadBezTo') { const [p, e] = c.pts; cur = e; d.push(`Q ${p[0]} ${p[1]} ${e[0]} ${e[1]}`) }
    else if (c.cmd === 'cubicBezTo') { const [p1, p2, e] = c.pts; cur = e; d.push(`C ${p1[0]} ${p1[1]} ${p2[0]} ${p2[1]} ${e[0]} ${e[1]}`) }
    else if (c.cmd === 'arcTo' && cur) {
      const st = (Number(c.stAng) / 60000) * Math.PI / 180
      const sw = (Number(c.swAng) / 60000) * Math.PI / 180
      const cx = cur[0] - Number(c.wR) * Math.cos(st)
      const cy = cur[1] - Number(c.hR) * Math.sin(st)
      const ex = cx + Number(c.wR) * Math.cos(st + sw)
      const ey = cy + Number(c.hR) * Math.sin(st + sw)
      d.push(`A ${Number(c.wR)} ${Number(c.hR)} 0 ${Math.abs(sw) > Math.PI ? 1 : 0} ${sw >= 0 ? 1 : 0} ${ex.toFixed(2)} ${ey.toFixed(2)}`)
      cur = [ex, ey]
    }
    else if (c.cmd === 'close') d.push('Z')
  }
  return d.join(' ')
}

function slug(name, index) {
  const s = String(name).replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 40) || 'page'
  return `${String(index + 1).padStart(2, '0')}_${s}`
}

/** 单个元素的 HTML + 快照记录。 */
function elementHtml(el, ctx, debug) {
  const { x, y, w, h } = el.bounds
  const pos = `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px`
  // 相对路径修正：HTML 在 <outDir>/ 下，media 在 deck 根（src 约定相对 deck 根 → 加 ../）
  const mediaSrc = (src) => {
    if (/^(https?:|data:|file:)/.test(src)) return src
    return src.startsWith('./') ? '../' + src.slice(2) : '../' + src
  }
  const snap = (extra) => ({
    id: el.id,
    kind: el.type,
    bounds: el.bounds,
    ...(el.role ? { role: el.role } : {}),
    // 阶段 A：**结构声明字段必须进 layout.json**——`ppt_verify` 吃的是 layout.json，
    // 白名单式快照漏字段会让"结构关系/豁免/图专属检查"在门禁层凭空消失。
    // （与 normalizePage 同型的坑；150 元素规模基线脚本正是靠这条断言抓到的。）
    ...(el.contains ? { contains: el.contains } : {}),
    ...(el.badgeOf ? { badgeOf: el.badgeOf } : {}),
    ...(el.roleReason ? { roleReason: el.roleReason } : {}),
    ...(el.attach ? { attach: el.attach } : {}),
    ...(el.attachNotes ? { attachNotes: el.attachNotes } : {}),
    ...(el.arrow ? { arrow: el.arrow } : {}),
    ...extra,
  })
  switch (el.type) {
    case 'text': {
      const s = el.style
      // 1.3.0：默认字体栈对齐导出的 theme minorFont（未设 fontFamily 时导出省略 latin/ea）；
      // 默认色对齐导出的 #000000；fitFontSize 是 layout.autoFitOf 的缩字结果（预览与导出同源）。
      const fs = el.fitFontSize ?? s.fontSize
      const style = [
        pos,
        `font-size:${fs}px;line-height:${s.lineHeight ?? 1.2};color:${s.color ?? '#000000'}`,
        `font-family:${s.fontFamily || DEFAULT_FONT_CSS}`,
        s.bold ? 'font-weight:bold' : '',
        s.italic ? 'font-style:italic' : '',
        Number.isFinite(Number(s.letterSpacing)) && Number(s.letterSpacing) !== 0 ? `letter-spacing:${Number(s.letterSpacing)}px` : '',
        s.align ? `text-align:${s.align}` : '',
        debug ? 'outline:1px dashed rgba(220,38,38,0.5)' : '',
        // 1.3.0：wrap:false 对齐导出 bodyPr wrap="none"（不折行，仅显式 \n 分段）；wrap:true 保持 pre-wrap。
        `overflow:visible;white-space:${s.wrap === false ? 'pre' : 'pre-wrap'};word-break:${s.wrap === false ? 'normal' : 'break-word'}`,
      ].filter(Boolean).join(';')
      return { html: `<div class="el" id="${esc(el.id)}" data-kind="text" style="${style}">${esc(el.content?.text ?? '')}</div>`, snap: snap({ style: s, metrics: el.metrics, text: el.content?.text ?? '', ...(el.fitFontSize !== undefined ? { fitFontSize: el.fitFontSize, autoFit: el.autoFit } : {}) }) }
    }
    case 'shape': {
      // 1.3.0：custGeom → SVG path 与导出一致：渐变用 SVG linearGradient（alpha→stop-opacity），应用 rotation/dash。
      if (el.kind === 'custGeom' && el.path?.commands?.length) {
        const view = [Number(el.path.w ?? 100000), Number(el.path.h ?? 100000)]
        const gid = `cg-${String(el.id ?? 'x').replace(/[^\w\u4e00-\u9fff-]/g, '_')}`
        let defs = ''
        let fillVal = 'none'
        if (typeof el.fill === 'string') fillVal = el.fill
        else if (el.fill && el.fill.type === 'gradient') {
          const stops = (el.fill.stops ?? []).map((s) => {
            const pos = Math.max(0, Math.min(100, Number(s.pos) || 0))
            const op = s.alpha !== undefined ? ` stop-opacity="${Math.max(0, Math.min(1, Number(s.alpha) / 100))}"` : ''
            return `<stop offset="${pos}%" stop-color="${s.color}"${op}/>`
          }).join('')
          if (stops) {
            const ang = (Number.isFinite(Number(el.fill.angle)) ? Number(el.fill.angle) : 90) * Math.PI / 180
            const dx = Math.cos(ang), dy = Math.sin(ang)
            const x1 = (0.5 - 0.5 * dx).toFixed(4), y1 = (0.5 - 0.5 * dy).toFixed(4)
            const x2 = (0.5 + 0.5 * dx).toFixed(4), y2 = (0.5 + 0.5 * dy).toFixed(4)
            defs = `<defs><linearGradient id="${gid}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stops}</linearGradient></defs>`
            fillVal = `url(#${gid})`
          }
        } else if (el.fill && el.fill.color) fillVal = fillCss(el.fill)
        const sw = Number(el.line?.width ?? 0)
        const dash = el.line ? dashArrayOf(el.line.dash, sw) : ''
        const strokeAttrs = el.line
          ? `stroke="${el.line.color ?? '#000000'}" stroke-width="${sw}"${dash ? ` stroke-dasharray="${dash}"` : ''}`
          : 'stroke="none"'
        const rot = Number(el.rotation || 0)
        const style = `${pos};overflow:visible${rot ? `;transform:rotate(${rot}deg);transform-origin:center` : ''}`
        const svg = `<svg class="el" id="${esc(el.id)}" data-kind="shape" data-shape="custGeom" style="${style}" viewBox="0 0 ${view[0]} ${view[1]}" preserveAspectRatio="none">${defs}<path d="${svgPathD(el.path)}" fill="${fillVal}" ${strokeAttrs}/></svg>`
        return { html: svg, snap: snap({ shape: el.kind, fill: el.fill, path: el.path, rotation: el.rotation }) }
      }
      const dashed = isDashedLine(el.line)
      let geomCss = ''
      if (el.kind === 'ellipse') geomCss += ';border-radius:50%'
      else if (el.kind === 'roundRect') geomCss += `;border-radius:${fmt(Math.min(w, h) * 0.08)}px`
      else if (el.kind === 'flowchartTerminator') geomCss += `;border-radius:${fmt(Math.min(w, h) / 2)}px`
      else if (el.kind === 'flowchartProcess') { /* rect */ }
      else {
        const poly = SHAPE_POLY[el.kind]
        if (poly) geomCss += `;clip-path:polygon(${poly})`
      }
      const fillCssVal = el.fill ? `background:${fillCss(el.fill)}` : ''
      const rotCss = el.rotation ? `;transform:rotate(${el.rotation}deg)` : ''
      if (dashed) {
        // 1.3.0：虚线 shape = 外层定位/旋转 + 内层填充（clip/radius） + SVG 描边 overlay（与导出 prstDash 同源）。
        const fillInner = `<div style="position:absolute;left:0;top:0;width:100%;height:100%;${[fillCssVal, geomCss.replace(/^;/, '')].filter(Boolean).join(';')}"></div>`
        return { html: `<div class="el" id="${esc(el.id)}" data-kind="shape" data-shape="${el.kind}" style="${pos}${rotCss}">${fillInner}${shapeDashOverlay(el, w, h)}</div>`, snap: snap({ shape: el.kind, fill: el.fill, rotation: el.rotation }) }
      }
      let css = pos + geomCss
      if (fillCssVal) css += `;${fillCssVal}`
      if (el.line) css += `;border:${el.line.width}px solid ${el.line.color}`
      if (rotCss) css += rotCss
      return { html: `<div class="el" id="${esc(el.id)}" data-kind="shape" data-shape="${el.kind}" style="${css}"></div>`, snap: snap({ shape: el.kind, fill: el.fill, rotation: el.rotation }) }
    }
    case 'line': {
      // 2026-10-23（1.2.5）：预览层终于与**导出层**同口径——此前这里从 v0.3.0 起只画
      // `points` 前两个点（>2 点折线只剩首段）、`arrow` 只画尾箭头、`line.dash` 完全忽略；
      // 而导出层（阶段 A）早已是 custGeom 开放路径 + headEnd/tailEnd + prstDash ⇒ "预览≠成品"。
      // 现在：全部点画一条折线、`'both'` 两端箭头（起点用 auto-start-reverse 的独立 marker）、
      // dash/dot/dashDot 映射为 stroke-dasharray（按线宽近似 OOXML prstDash 预设比例）。
      const points = Array.isArray(el.points) ? el.points : []
      const strokeW = Number(el.line?.width ?? 1)
      const color = el.line?.color ?? '#000000'
      // 与 export-pptx.js 的 arrowState() 严格同义：true|'end' ⇒ 尾端；'both' ⇒ 两端；其余 none。
      const arrow = el.arrow === 'both' ? 'both' : (el.arrow === true || el.arrow === 'end' ? 'end' : 'none')
      // OOXML prstDash 的预设比例（线宽 d）：dash=4d/3d｜dot=d/3d｜dashDot=4d/3d/d/3d。
      const dashArray = el.line?.dash === 'dash' ? `${strokeW * 4} ${strokeW * 3}`
        : el.line?.dash === 'dot' ? `${strokeW} ${strokeW * 3}`
          : el.line?.dash === 'dashDot' ? `${strokeW * 4} ${strokeW * 3} ${strokeW} ${strokeW * 3}`
            : ''
      const dashAttr = dashArray ? ` stroke-dasharray="${dashArray}"` : ''
      // marker 必须**每个元素独立**：旧实现所有线共用 id="arr"，同一页两条不同颜色的线
      // 会一起用第一条线的 marker 颜色（第二根箭头颜色错）。id 做确定性清洗但保留中文/下划线。
      const mid = `ln-${String(el.id ?? 'x').replace(/[^\w\u4e00-\u9fff-]/g, '_')}`
      const markerEndId = `${mid}-end`
      const markerStartId = `${mid}-start`
      const markerDefs = `<defs><marker id="${markerEndId}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="${color}"/></marker>`
        + (arrow === 'both' ? `<marker id="${markerStartId}" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="${color}"/></marker>` : '')
        + '</defs>'
      const startAttr = arrow === 'both' ? ` marker-start="url(#${markerStartId})"` : ''
      const endAttr = arrow === 'none' ? '' : ` marker-end="url(#${markerEndId})"`
      const polylinePoints = points.map(([px, py]) => `${px},${py}`).join(' ')
      // 1.3.0：补 class="el"——measure 脚本只采集 .el，此前 line 元素不进 measured.json（元素契约漏项）。
      const svg = `<svg class="el" id="${esc(el.id)}" data-kind="line" style="position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;pointer-events:none" viewBox="${x} ${y} ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${markerDefs}<polyline points="${polylinePoints}" fill="none" stroke="${color}" stroke-width="${strokeW}" stroke-linejoin="round"${dashAttr}${startAttr}${endAttr}/></svg>`
      return { html: svg, snap: snap({ points: el.points }) }
    }
    case 'image': {
      const fit = { cover: 'cover', contain: 'contain', fill: '100% 100%' }[el.fit] ?? 'cover'
      return { html: `<img class="el" id="${esc(el.id)}" data-kind="image" style="${pos};object-fit:${fit}" src="${esc(mediaSrc(el.src))}" />`, snap: snap({ src: el.src, fit: el.fit }) }
    }
    case 'table': {
      // 1.3.0：表格预览与导出（tableFrame）三处对齐：等宽列/等高行、无边框、表头 DDEBF7+bold、
      // 文字 #1F2937、padding 3.6/1.8pt（=marL/R 45720 / marT/B 22860 EMU）、默认字体栈。
      const header = el.header !== false
      const rows = [header ? el.cols : null, ...el.rows].filter(Boolean)
      const ncols = Math.max(1, ...rows.map((r) => r.length))
      // 字号取 normalizePage 算好的 fontPt（= max(11, theme.minFontSize)）——预览与成品同一来源。
      // 此前这里硬编码 12px、成品硬编码 11pt：同一份内容两层不一致，且都绕开了 audit 的字号下限。
      const cellPt = Number(el.fontPt) || 11
      const rowH = rows.length ? h / rows.length : h
      const tableStyle = `${pos};border-collapse:collapse;table-layout:fixed;font-family:${DEFAULT_FONT_CSS};color:#1F2937;line-height:1.2`
      const trs = rows.map((r, ri) => {
        const isH = header && ri === 0
        const tds = Array.from({ length: ncols }, (_, ci) => {
          const c = r[ci]
          const hStyle = isH ? 'background:#DDEBF7;font-weight:bold;' : ''
          return `<td style="padding:1.8px 3.6px;font-size:${cellPt}px;vertical-align:middle;${hStyle}">${esc(c ?? '')}</td>`
        }).join('')
        return `<tr style="height:${fmt(rowH)}px">${tds}</tr>`
      }).join('')
      const html = `<table class="el" id="${esc(el.id)}" data-kind="table" style="${tableStyle}"><tbody>${trs}</tbody></table>`
      return { html, snap: snap({ cols: el.cols.length, rows: el.rows.length, fontPt: cellPt, metrics: el.metrics }) }
    }
    case 'chart': {
      const svg = chartSvg(el.chart, w, h)
      // colors 进快照（2026-09-14）：verify 的"图表显式配色 vs theme.colors"建议必须能看到它，
      // 否则 layout.json 里只有 chartType，那条建议永远不会触发。
      return { html: `<div class="el" id="${esc(el.id)}" data-kind="chart" style="${pos}">${svg}</div>`, snap: snap({ chartType: el.chart.type, ...(el.chart.colors ? { colors: el.chart.colors } : {}) }) }
    }
    default:
      return { html: `<div class="el" id="${esc(el.id)}" data-kind="unknown" style="${pos};border:1px solid #f00">${el.type}</div>`, snap: snap({}) }
  }
}

/** 渲染整个 deck。debug=true 时给文本元素加描边。返回 { outDir, htmlFiles, layout }。 */
/** 页面背景解析：'#hex' | {type: solid, color} | {type: image, src, fit} → { css, record }
 * v0.6.1（P7）：string 分支同样 resolveColor（$themeRef → 实际 hex），渲染与 layout 记录一致。 */
function resolveBackground(bg, ctx) {
  if (typeof bg === 'string') {
    const c = ctx.resolveColor(bg)
    return { css: c, record: { type: 'solid', color: c } }
  }
  if (bg?.type === 'solid') {
    const c = ctx.resolveColor(bg.color ?? '#FFFFFF')
    return { css: c, record: { type: 'solid', color: c } }
  }
  if (bg?.type === 'image') {
    const src = bg.src
    const uri = /^(https?:|data:|file:)/.test(src) ? src : '../' + (src.startsWith('./') ? src.slice(2) : src)
    const recordFit = bg.fit ?? 'cover'
    const fit = bg.fit === 'fill' ? '100% 100%' : recordFit
    // 1.2.6：contain 的留白需要底色（与导出层同口径：background.color ?? 白）。预览是单层 CSS，
    // 所以底色与图片合并成一条 background 简写；cover/fill 不需要底色。
    const base = recordFit === 'contain' && bg.color ? ctx.resolveColor(bg.color) : null
    const css = base
      ? `${base} url("${uri}") center / ${fit} no-repeat`
      : `url("${uri}") center / ${fit} no-repeat`
    return { css, record: { type: 'image', src, fit: recordFit, ...(base ? { color: base } : {}) } }
  }
  return { css: '#FFFFFF', record: { type: 'solid', color: '#FFFFFF' } }
}

export async function renderDeck(ctx, { out = 'preview', debug = false } = {}) {
  const outDir = join(ctx.dir, out)
  await mkdir(outDir, { recursive: true })
  const layout = {
    // 2026-10-23 1.2.6：输入指纹。ppt_verify 读 layout.json 前先比对它，过期则自动重渲（防"旧快照假绿"）。
    inputsHash: await deckInputsHash(ctx.dir),
    size: ctx.size,
    theme: {
      colors: ctx.colors ?? {},
      textStyles: ctx.textStyles ?? {},
      grid: ctx.deck.theme?.grid ?? { base: 8 },
      safeArea: ctx.deck.theme?.safeArea ?? null,
      minFontSize: ctx.minFontSize,
      themeConformance: ctx.deck.theme?.themeConformance ?? 'strict',
    },
    pages: [],
  }
  const pageFiles = []
  const bodyHtml = []
  const chartWarnings = [] // P1 修复：图表静默失败显式化
  let sharedStyle = null
  for (const page of ctx.pages) {
    const els = normalizePage(page, ctx)
    const bgRes = resolveBackground(page.page.background, ctx)
    const sa = ctx.safeAreaOf(page.page)
    const hasSa = sa.top > 0 || sa.bottom > 0 || sa.left > 0 || sa.right > 0
    const parts = []
    const snaps = []
    for (const el of els) {
      const r = elementHtml(el, ctx, debug)
      parts.push(r.html)
      snaps.push(r.snap)
      if (el.type === 'chart') {
        const issue = chartIssue(el.chart)
        if (issue) chartWarnings.push(`第 ${page.index + 1} 页（${page.name}）${el.id}: ${issue}`)
      }
    }
    // debug 模式：绘制安全区参考框（模板背景非内容区边界）
    if (debug && hasSa) {
      parts.push(`<div class="el sa-guide" style="position:absolute;left:${sa.left}px;top:${sa.top}px;width:${Math.max(0, ctx.size.width - sa.left - sa.right)}px;height:${Math.max(0, ctx.size.height - sa.top - sa.bottom)}px;border:2px dashed rgba(0,150,255,.75);pointer-events:none"></div>`)
    }
    const name = slug(page.name, page.index)
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>*{box-sizing:border-box;margin:0}body{background:#64748b} .slide{position:relative;width:${ctx.size.width}px;height:${ctx.size.height}px;background:${bgRes.css};box-shadow:0 2px 12px rgba(0,0,0,.3);overflow:hidden;font-family:${DEFAULT_FONT_CSS}}</style></head><body><div class="slide">${parts.join('')}</div></body></html>`
    await writeFile(join(outDir, `${name}.html`), html)
    pageFiles.push(`${name}.html`)
    if (!sharedStyle) sharedStyle = html.match(/<style>[\s\S]*?<\/style>/)?.[0] ?? ''
    const slideOnly = html.replace(/<!doctype html>[\s\S]*?<head><meta charset="utf-8">/, '').replace(/<style>[\s\S]*?<\/style>/, '').replace(/<\/head>[\s\S]*?<body>/, '').replace(/<\/body><\/html>$/, '')
      .replace('<div class="slide">', `<div class="slide" style='background:${bgRes.css.replace(/'/g, '\\\'')}'>`)
    bodyHtml.push(`<section style="margin:0 auto 24px;width:${ctx.size.width}px;padding:4px 0"><div style="font:12px monospace;color:#e2e8f0;padding:2px 8px">${page.index + 1}. ${esc(page.name)}</div>${slideOnly}</section>`)
    layout.pages.push({
      index: page.index, // 内部数组下标（0 基）
      pageNo: page.index + 1, // **跨档配对键**：1 基人类页号；measured.json 写同名字段（见 measurement.js）
      file: page.ref,
      name: page.name,
      background: bgRes.record,
      safeArea: sa,
      expectedOverlaps: page.page.expectedOverlaps ?? [],
      expectedOutOfSafeArea: page.page.expectedOutOfSafeArea ?? [],
      contrastExempt: page.page.contrastExempt ?? [],
      overlapMode: page.page.overlapMode ?? 'declared',
      // 1.3.0：页面级关系容差覆盖与块展开记录（ppt_verify 吃快照，不能只在 YAML 里有）。
      ...(page.page.relationTolerance !== undefined ? { relationTolerance: page.page.relationTolerance } : {}),
      blocksExpanded: page.blocks ?? [],
      // 阶段 A：**逻辑组合必须随 layout.json 落盘**——`ppt_verify` 吃的是 layout.json，
      // 不透传则"结构关系/豁免/图专属检查"在门禁这一层凭空消失（本轮修过同型问题：normalizePage 白名单吞字段）。
      groups: page.page.groups ?? [],
      elements: snaps,
    })
  }
  const deckHtml = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(ctx.deck.title ?? 'deck')}</title>${sharedStyle}<style>body{background:#334155;padding:16px}</style></head><body style="background:#334155">${bodyHtml.join('')}</body></html>`
  await writeFile(join(outDir, 'deck.html'), deckHtml)
  await writeFile(join(outDir, 'layout.json'), JSON.stringify(layout, null, 2))
  return { outDir, htmlFiles: pageFiles, layout, chartWarnings }
}
