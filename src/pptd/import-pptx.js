/**
 * PPTX → PPTD 导入器（补完/修改/总结的基础）：内容保真、版式参考。
 * 抽取：文本（内容+字号/颜色/粗体）、形状（rect/ellipse/triangle）、
 * 图片（拷入 media/）、表格；chart 降级为文本占位（保留标题/说明）。
 * 输出 deck 项目目录（deck.yaml + pages/*.yaml + media/），几何保留供参考。
 */
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, basename } from 'node:path'
import { zipRead, decodeXml } from '../zips.js'
import { parseXml, children, first, allText } from '../xmljs.js'
import { auditLoss, lossAuditLine, LOSS_AUDIT_FILE } from './loss-audit.js'

const EMU = 12700
const px = (emu) => Math.round(emu / EMU)

// ── 仿射/颜色/版式继承基础设施（2026-12-31 导入保真修复）──────────────────────────────
// 旧实现只会搬运“页面上显式写出的 XML”：组合变换读错节点、渐变 alpha 下钻错层、
// 继承字色/字号不解析、图片填充和带样式文本矩形被丢弃。下面这组纯 helper 供导入器共用，
// 不依赖宿主；所有坐标最终落到页面 px（1px = 1pt，EMU/12700）。

const round2 = (n) => Math.round(Number(n) * 100) / 100

/** 2D 仿射矩阵 [a c e; b d f]：映射 (x,y) → (a*x+c*y+e, b*x+d*y+f)（y 向下，rot 顺时针）。 */
const XF_ID = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }
const xfMul = (m1, m2) => ({
  a: m1.a * m2.a + m1.c * m2.b,
  b: m1.b * m2.a + m1.d * m2.b,
  c: m1.a * m2.c + m1.c * m2.d,
  d: m1.b * m2.c + m1.d * m2.d,
  e: m1.a * m2.e + m1.c * m2.f + m1.e,
  f: m1.b * m2.e + m1.d * m2.f + m1.f,
})
const xfPoint = (m, x, y) => ({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f })
const xfTranslate = (tx, ty) => ({ a: 1, b: 0, c: 0, d: 1, e: tx, f: ty })
const xfScale = (sx, sy) => ({ a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 })
const xfRotate = (deg) => {
  const r = (Number(deg) || 0) * Math.PI / 180
  const c = Math.cos(r), s = Math.sin(r)
  return { a: c, b: s, c: -s, d: c, e: 0, f: 0 }
}

const DEFAULT_CLR_MAP = {
  bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2',
  accent1: 'accent1', accent2: 'accent2', accent3: 'accent3', accent4: 'accent4', accent5: 'accent5', accent6: 'accent6',
  hlink: 'hlink', folHlink: 'folHlink',
}
const THEME_FALLBACK = { lt1: '#FFFFFF', dk1: '#000000', lt2: '#F3F4F6', dk2: '#1F2937', tx1: '#000000', bg1: '#FFFFFF' }

function hexToRgb(hex) {
  const h = String(hex).replace('#', '')
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) || 0)
}
function rgbToHex(rgb) {
  return '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase()
}
function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  let h = 0, s = 0
  const l = (max + min) / 2
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h /= 6
  }
  return [h, s, l]
}
function hslToRgb([h, s, l]) {
  if (s === 0) return [l * 255, l * 255, l * 255]
  const hue = (p, q, t) => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue(p, q, h + 1 / 3) * 255, hue(p, q, h) * 255, hue(p, q, h - 1 / 3) * 255]
}

/** DrawingML 颜色修改（tint/shade/lumMod/lumOff/satMod）；不做时保持原色。 */
function applyColorMods(hex, colorNode) {
  let rgb = hexToRgb(hex)
  const pct = (n) => Number(n?.attrs?.val) / 100000
  for (const mod of colorNode?.children ?? []) {
    const val = pct(mod)
    if (!Number.isFinite(val)) continue
    if (mod.tag === 'tint') rgb = rgb.map((v) => v * val + 255 * (1 - val))
    else if (mod.tag === 'shade') rgb = rgb.map((v) => v * val)
    else if (mod.tag === 'lumMod') { const [h, s, l] = rgbToHsl(rgb); rgb = hslToRgb([h, s, Math.max(0, Math.min(1, l * val))]) }
    else if (mod.tag === 'lumOff') { const [h, s, l] = rgbToHsl(rgb); rgb = hslToRgb([h, s, Math.max(0, Math.min(1, l + val))]) }
    else if (mod.tag === 'satMod') { const [h, s, l] = rgbToHsl(rgb); rgb = hslToRgb([h, Math.max(0, Math.min(1, s * val)), l]) }
  }
  return rgbToHex(rgb)
}

function parseThemePart(files, part) {
  const out = { clr: {}, fonts: { major: undefined, minor: undefined } }
  const raw = part ? files.get(part) : undefined
  if (!raw) return out
  try {
    const root = parseXml(decodeXml(raw))
    const themeNode = first(root, 'theme') ?? root
    const te = first(themeNode, 'themeElements') ?? themeNode
    const cs = first(te, 'clrScheme')
    for (const c of cs?.children ?? []) {
      const srgb = first(c, 'srgbClr')
      const sys = first(c, 'sysClr')
      const val = srgb?.attrs?.val ?? sys?.attrs?.lastClr ?? sys?.attrs?.val
      if (val) out.clr[c.tag] = '#' + String(val).toUpperCase()
    }
    const fs = first(te, 'fontScheme')
    const pick = (tag) => {
      const f = fs ? first(fs, tag) : undefined
      const latin = f ? first(f, 'latin') : undefined
      return latin?.attrs?.typeface || undefined
    }
    out.fonts.major = pick('majorFont')
    out.fonts.minor = pick('minorFont')
  } catch { /* 损坏主题不致命：回退默认色/无字体 */ }
  return out
}

/** 绑定主题 + clrMap 的 colorOf(node)：支持 srgbClr/schemeClr/sysClr 与常见颜色修改。 */
function makeColorOf(theme, clrMap = DEFAULT_CLR_MAP) {
  return (node) => {
    if (!node) return undefined
    const holder = first(node, 'solidFill') ?? node
    // 颜色节点可能在 fill 下直接出现，也可能被 gradFill/gs 等包一层；只向下找 1 层
    const srgb = first(holder, 'srgbClr') ?? (holder.tag === 'srgbClr' ? holder : undefined)
    if (srgb?.attrs?.val) return applyColorMods('#' + String(srgb.attrs.val).toUpperCase(), srgb)
    const scheme = first(holder, 'schemeClr') ?? (holder.tag === 'schemeClr' ? holder : undefined)
    if (scheme?.attrs?.val) {
      const k = clrMap[scheme.attrs.val] ?? scheme.attrs.val
      const base = theme.clr[k] ?? THEME_FALLBACK[k] ?? THEME_FALLBACK[scheme.attrs.val] ?? '#000000'
      return applyColorMods(base, scheme)
    }
    const sys = first(holder, 'sysClr') ?? (holder.tag === 'sysClr' ? holder : undefined)
    if (sys?.attrs?.lastClr ?? sys?.attrs?.val) return '#' + String(sys.attrs.lastClr ?? sys.attrs.val).toUpperCase()
    const prst = first(holder, 'prstClr')?.attrs?.val
    if (prst) {
      const named = { black: '#000000', white: '#FFFFFF', red: '#FF0000', green: '#008000', blue: '#0000FF', yellow: '#FFFF00', gray: '#808080' }
      if (named[prst]) return named[prst]
    }
    return undefined
  }
}

function relsOfPart(files, part) {
  const raw = files.get(part)
  if (!raw) return new Map()
  try {
    const root = parseXml(decodeXml(raw))
    const rels = root.children.find((c) => c.tag === 'Relationships') ?? root
    return new Map(rels.children.filter((c) => c.tag === 'Relationship').map((r) => [r.attrs.Id, r.attrs.Target]))
  } catch { return new Map() }
}

function firstRelTarget(rels, pattern, basePart) {
  for (const t of rels.values()) {
    if (pattern.test(String(t))) return resolveRelPath(basePart, String(t))
  }
  return null
}

function phOf(sp) {
  const nv = first(sp, 'nvSpPr') ?? first(sp, 'nvPicPr') ?? first(sp, 'nvGraphicFramePr') ?? first(sp, 'nvCxnSpPr')
  const nvPr = nv ? first(nv, 'nvPr') : undefined
  const ph = nvPr ? first(nvPr, 'ph') : undefined
  if (!ph) return null
  return { type: ph.attrs?.type, idx: ph.attrs?.idx !== undefined ? String(ph.attrs.idx) : undefined }
}

function collectPlaceholders(spTree) {
  const out = []
  const walk = (node) => {
    if (node.tag === 'sp') {
      const ph = phOf(node)
      if (ph) out.push({ sp: node, ph })
    }
    for (const c of node.children ?? []) {
      if (c.tag === 'sp' || c.tag === 'grpSp') walk(c)
    }
  }
  for (const c of spTree?.children ?? []) if (c.tag === 'sp') walk(c)
  return out
}

function findPlaceholderEntry(phs, ph) {
  if (!ph) return null
  if (ph.idx !== undefined) {
    const hit = phs.find((x) => x.ph.idx !== undefined && String(x.ph.idx) === String(ph.idx))
    if (hit) return hit
  }
  if (ph.type) {
    const hit = phs.find((x) => x.ph.type === ph.type)
    if (hit) return hit
  }
  return null
}

function findPlaceholder(phs, ph) {
  const hit = findPlaceholderEntry(phs, ph)
  return hit ? hit.sp : null
}

function lstStyleDefRPr(txBody, level) {
  const lst = txBody ? first(txBody, 'lstStyle') : undefined
  if (!lst) return undefined
  const lvl = first(lst, `lvl${Math.max(1, Math.min(9, level))}pPr`) ?? first(lst, 'defPPr') ?? first(lst, 'lvl1pPr')
  return lvl ? first(lvl, 'defRPr') : undefined
}

function fontRefOf(sp) {
  const style = first(sp, 'style')
  return style ? first(style, 'fontRef') : undefined
}

function typefaceOf(node) {
  if (!node) return undefined
  const latin = first(node, 'latin')
  const ea = first(node, 'ea')
  return latin?.attrs?.typeface || ea?.attrs?.typeface || undefined
}

function runColorOf(node, colorOf) {
  if (!node) return undefined
  return colorOf(node)
}

/** 沿 OOXML 继承链求有效文本样式：run → pPr/defRPr → shape lstStyle → layout/master 占位符 → txStyles → defaultTextStyle。 */
function resolveTextStyle(sp, tx, styleCtx) {
  const p0 = tx ? first(tx, 'p') : undefined
  const pPr = p0 ? first(p0, 'pPr') : undefined
  const r0 = p0 ? first(p0, 'r') : undefined
  const rPr = r0 ? first(r0, 'rPr') : undefined
  const level = Number(pPr?.attrs?.lvl ?? 0) + 1
  const ph = sp ? phOf(sp) : null
  const layoutEntry = ph ? findPlaceholderEntry(styleCtx.layoutPhs ?? [], ph) : null
  const layoutPh = layoutEntry?.sp
  // 真实 PowerPoint 正文占位符常只写 idx（如 <p:ph idx="1"/>，无 type）；layout/master 的匹配需
  // 用 idx 找到条目后把它的 type 推断出来，再去匹配 master 与决定 txStyles（bodyStyle vs otherStyle）。
  const inferredPh = ph ? { type: ph.type ?? layoutEntry?.ph?.type, idx: ph.idx ?? layoutEntry?.ph?.idx } : null
  const masterEntry = inferredPh ? findPlaceholderEntry(styleCtx.masterPhs ?? [], inferredPh) : null
  const masterPh = masterEntry?.sp
  const txStyles = styleCtx.txStyles
  const phType = inferredPh?.type
  const isTitle = phType === 'title' || phType === 'ctrTitle'
  const isBody = phType && ['body', 'subTitle', 'obj', 'tbl', 'chart', 'dgm', 'media', 'pic', 'clipArt'].includes(phType)
  const isIdxOnlyBody = !phType && ph?.idx !== undefined
  const masterStyleTag = isTitle ? 'titleStyle' : (isBody || isIdxOnlyBody ? 'bodyStyle' : 'otherStyle')
  const masterStyle = txStyles ? first(txStyles, masterStyleTag) : undefined
  const defaultStyle = styleCtx.defaultTextStyle

  const candidates = []
  const addDefRPr = (n) => { if (n) candidates.push({ kind: 'rPr', node: n }) }
  const addFontRef = (spNode) => { const fr = spNode ? fontRefOf(spNode) : undefined; if (fr) candidates.push({ kind: 'fontRef', node: fr }) }
  addDefRPr(rPr)
  addDefRPr(pPr ? first(pPr, 'defRPr') : undefined)
  addDefRPr(tx ? lstStyleDefRPr(tx, level) : undefined)
  addFontRef(sp)
  if (layoutPh) { addDefRPr(lstStyleDefRPr(first(layoutPh, 'txBody'), level)); addFontRef(layoutPh) }
  if (masterPh) { addDefRPr(lstStyleDefRPr(first(masterPh, 'txBody'), level)); addFontRef(masterPh) }
  if (masterStyle) {
    const lvl = first(masterStyle, `lvl${Math.max(1, Math.min(9, level))}pPr`) ?? first(masterStyle, 'defPPr') ?? first(masterStyle, 'lvl1pPr')
    addDefRPr(lvl ? first(lvl, 'defRPr') : undefined)
  }
  if (defaultStyle) {
    const lvl = first(defaultStyle, `lvl${Math.max(1, Math.min(9, level))}pPr`) ?? first(defaultStyle, 'defPPr') ?? first(defaultStyle, 'lvl1pPr')
    addDefRPr(lvl ? first(lvl, 'defRPr') : undefined)
  }
  // 非占位符文本也常继承 master 的 otherStyle
  if (masterStyleTag !== 'otherStyle' && txStyles && !ph) {
    const other = first(txStyles, 'otherStyle')
    const lvl = other ? (first(other, `lvl${Math.max(1, Math.min(9, level))}pPr`) ?? first(other, 'lvl1pPr')) : undefined
    addDefRPr(lvl ? first(lvl, 'defRPr') : undefined)
  }

  let sz, color, font, bold, italic, letterSpacing
  const colorOf = styleCtx.colorOf
  for (const c of candidates) {
    if (sz === undefined && c.node.attrs?.sz !== undefined && Number.isFinite(Number(c.node.attrs.sz))) sz = Number(c.node.attrs.sz) / 100
    if (letterSpacing === undefined && c.node.attrs?.spc !== undefined && Number.isFinite(Number(c.node.attrs.spc))) letterSpacing = Number(c.node.attrs.spc) / 100
    if (color === undefined) color = runColorOf(c.node, colorOf)
    if (font === undefined) {
      if (c.kind === 'fontRef') {
        const idx = c.node.attrs?.idx
        font = (idx === 'major' ? styleCtx.themeFonts?.major : styleCtx.themeFonts?.minor) || typefaceOf(c.node)
      } else font = typefaceOf(c.node)
    }
    if (bold === undefined && c.node.attrs?.b !== undefined) bold = c.node.attrs.b === '1' || c.node.attrs.b === 'true'
    if (italic === undefined && c.node.attrs?.i !== undefined) italic = c.node.attrs.i === '1' || c.node.attrs.i === 'true'
  }
  const align = pPr?.attrs?.algn ? ({ left: 'left', ctr: 'center', r: 'right', just: 'left' }[pPr.attrs.algn] ?? undefined) : undefined
  const lnSpc = pPr ? first(pPr, 'lnSpc') : undefined
  const spcPct = lnSpc ? first(lnSpc, 'spcPct') : undefined
  // OOXML ST_TextSpacingPercent：val=120000 表示 120%（1.2）；旧实现多乘 100 把 1.2 变成 120
  const lineHeight = spcPct?.attrs?.val ? Math.round(Number(spcPct.attrs.val) / 100000 * 100) / 100 : undefined
  return {
    sz: sz ?? 18,
    color,
    font,
    bold: !!bold,
    italic: !!italic,
    align,
    lineHeight,
    letterSpacing,
  }
}

/** 组合 grpSpPr/xfrm → 子坐标到父坐标的仿射矩阵（全部换成 px）。 */
function groupMatrix(node) {
  const grpSpPr = first(node, 'grpSpPr') ?? first(node, 'spPr')
  const x = grpSpPr ? first(grpSpPr, 'xfrm') : undefined
  if (!x) return XF_ID
  const off = first(x, 'off')
  const ext = first(x, 'ext')
  const chOff = first(x, 'chOff')
  const chExt = first(x, 'chExt')
  if (!off || !ext || !chOff || !chExt) return XF_ID
  const offX = Number(off.attrs?.x ?? 0) / EMU, offY = Number(off.attrs?.y ?? 0) / EMU
  const extW = Math.max(1e-6, Number(ext.attrs?.cx ?? 0) / EMU), extH = Math.max(1e-6, Number(ext.attrs?.cy ?? 0) / EMU)
  const chOffX = Number(chOff.attrs?.x ?? 0) / EMU, chOffY = Number(chOff.attrs?.y ?? 0) / EMU
  const chExtW = Math.max(1e-6, Number(chExt.attrs?.cx ?? 0) / EMU), chExtH = Math.max(1e-6, Number(chExt.attrs?.cy ?? 0) / EMU)
  const sx = extW / chExtW, sy = extH / chExtH
  const rot = x.attrs?.rot !== undefined ? Number(x.attrs.rot) / 60000 : 0
  const flipH = x.attrs?.flipH === '1' || x.attrs?.flipH === 'true'
  const flipV = x.attrs?.flipV === '1' || x.attrs?.flipV === 'true'
  let m = xfTranslate(-chOffX, -chOffY)
  m = xfMul(xfScale(sx, sy), m)
  if (flipH) m = xfMul(xfMul(xfTranslate(extW, 0), xfScale(-1, 1)), m)
  if (flipV) m = xfMul(xfMul(xfTranslate(0, extH), xfScale(1, -1)), m)
  if (rot) m = xfMul(xfMul(xfTranslate(extW / 2, extH / 2), xfMul(xfRotate(rot), xfTranslate(-extW / 2, -extH / 2))), m)
  m = xfMul(xfTranslate(offX, offY), m)
  return m
}

function rotOf(node) {
  const spPr = first(node, 'spPr')
  let x = spPr ? first(spPr, 'xfrm') : first(node, 'xfrm')
  if (x && !first(x, 'off')) x = first(x, 'xfrm') || x
  const v = x?.attrs?.rot
  return v !== undefined && Number.isFinite(Number(v)) ? Number(v) / 60000 : 0
}

/** 矩形 + 自身旋转 经仿射映射后，求 DSL 可表示的 bounds 与旋转角（非可旋转元素由调用方降级为 AABB+loss 标记）。 */
function transformRect(bounds, ownRot, xf) {
  const b = bounds && typeof bounds === 'object' ? bounds : { x: Number(bounds?.[0]) || 0, y: Number(bounds?.[1]) || 0, w: Number(bounds?.[2]) || 1, h: Number(bounds?.[3]) || 1 }
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2
  const r = (Number(ownRot) || 0) * Math.PI / 180
  const cos = Math.cos(r), sin = Math.sin(r)
  const local = [[-b.w / 2, -b.h / 2], [b.w / 2, -b.h / 2], [b.w / 2, b.h / 2], [-b.w / 2, b.h / 2]]
  const pts = local.map(([dx, dy]) => {
    const x = cx + dx * cos - dy * sin
    const y = cy + dx * sin + dy * cos
    return xfPoint(xf, x, y)
  })
  const center = { x: (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4, y: (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4 }
  const e1 = { x: pts[1].x - pts[0].x, y: pts[1].y - pts[0].y }
  const e2 = { x: pts[3].x - pts[0].x, y: pts[3].y - pts[0].y }
  const w = Math.max(1, Math.hypot(e1.x, e1.y))
  const h = Math.max(1, Math.hypot(e2.x, e2.y))
  let deg = Math.atan2(e1.y, e1.x) * 180 / Math.PI
  while (deg > 180) deg -= 360
  while (deg <= -180) deg += 360
  if (Math.abs(deg) < 0.01) deg = 0
  const rect = { x: round2(center.x - w / 2), y: round2(center.y - h / 2), w: round2(w), h: round2(h) }
  return { bounds: rect, rotation: round2(deg) }
}

/** v0.9.1 候选 A：常见 prst → shape.kind 直通（白名单 = schema SHAPE_KINDS；未见名→rect 兜底并记录 _styleRaw.prst）。 */
const PRST_MAP = new Set([
  'roundRect', 'ellipse', 'triangle',
  'rightArrow', 'leftArrow', 'upArrow', 'downArrow', 'leftRightArrow',
  'pentagon', 'hexagon', 'chevron', 'parallelogram', 'diamond', 'octagon', 'star5',
  'flowchartProcess', 'flowchartDecision', 'flowchartData', 'flowchartTerminator',
])

/** 每页自己的 layout/master/theme 上下文：背景、占位符样式、txStyles、clrMap、字体。 */
function makeSlideStyleCtx(files, slidePart, slideRels, mediaNames, defaultTheme, defaultTextStyle) {
  const layoutTarget = [...slideRels.values()].find((t) => /slideLayouts\/slideLayout\d+\.xml/i.test(String(t)))
  const layoutPart = layoutTarget ? resolveRelPath(slidePart, String(layoutTarget)) : 'ppt/slideLayouts/slideLayout1.xml'
  const layoutRaw = files.get(layoutPart)
  let layoutXml = null
  if (layoutRaw) {
    const parsed = parseXml(decodeXml(layoutRaw))
    layoutXml = first(parsed, 'sldLayout') ?? parsed
  }
  const layoutRels = relsOfPart(files, layoutPart.replace(/([^/]+)$/, '_rels/$1.rels'))
  const masterTarget = [...layoutRels.values()].find((t) => /slideMasters\/slideMaster\d+\.xml/i.test(String(t)))
  const masterPart = masterTarget ? resolveRelPath(layoutPart, String(masterTarget)) : 'ppt/slideMasters/slideMaster1.xml'
  const masterRaw = files.get(masterPart)
  let masterXml = null
  if (masterRaw) {
    const parsed = parseXml(decodeXml(masterRaw))
    masterXml = first(parsed, 'sldMaster') ?? parsed
  }
  const masterRels = relsOfPart(files, masterPart.replace(/([^/]+)$/, '_rels/$1.rels'))
  const themeTarget = [...masterRels.values()].find((t) => /theme\/theme\d+\.xml/i.test(String(t)))
  const themePart = themeTarget ? resolveRelPath(masterPart, String(themeTarget)) : 'ppt/theme/theme1.xml'
  const theme = files.get(themePart) ? parseThemePart(files, themePart) : defaultTheme
  const clrMapNode = masterXml ? first(masterXml, 'clrMap') : undefined
  const clrMap = { ...DEFAULT_CLR_MAP, ...(clrMapNode?.attrs ?? {}) }
  const colorOf = makeColorOf(theme, clrMap)
  const layoutSpTree = layoutXml ? first(first(layoutXml, 'cSld'), 'spTree') : null
  const masterSpTree = masterXml ? first(first(masterXml, 'cSld'), 'spTree') : null
  const layoutPhs = collectPlaceholders(layoutSpTree)
  const masterPhs = collectPlaceholders(masterSpTree)
  const txStyles = masterXml ? first(masterXml, 'txStyles') : undefined
  const styleCtx = { colorOf, layoutPhs, masterPhs, txStyles, defaultTextStyle, themeFonts: theme.fonts, theme }
  return {
    styleCtx,
    layoutBg: layoutXml ? bgOfSlide(layoutXml, layoutRels, mediaNames, colorOf) : null,
    masterBg: masterXml ? bgOfSlide(masterXml, masterRels, mediaNames, colorOf) : null,
  }
}

export async function importPptx(pptxPath, outDir) {
  const buf = await readFile(pptxPath)
  const files = zipRead(buf)
  const get = (p) => {
    const d = files.get(p)
    if (!d) throw new Error(`pptx part missing: ${p}`)
    return decodeXml(d)
  }

  // 尺寸
  const pres = first(parseXml(get('ppt/presentation.xml')), 'presentation')
  const sldSz = pres ? first(pres, 'sldSz') : undefined
  const width = sldSz ? px(Number(sldSz.attrs.cx ?? 12192000)) : 960
  const height = sldSz ? px(Number(sldSz.attrs.cy ?? 6858000)) : 540

  // 主题/版式/母版按页解析（支持多 layout；2026-12-31 继承字色/字号/占位符 bounds 修复）
  const defaultTheme = parseThemePart(files, 'ppt/theme/theme1.xml')
  const defaultTextStyle = first(pres, 'defaultTextStyle')

  // slide 顺序
  const sldIdLst = pres ? first(pres, 'sldIdLst') : undefined
  const slideIds = (sldIdLst?.children ?? []).filter((c) => c.tag === 'sldId')
  const relsOf = (xmlText) => {
    if (!xmlText) return new Map()
    const tree = parseXml(xmlText)
    const root = tree.children.find((c) => c.tag === 'Relationships') ?? tree
    return new Map(root.children.filter((c) => c.tag === 'Relationship').map((r) => [r.attrs.Id, r.attrs.Target]))
  }
  const relMap = relsOf(get('ppt/_rels/presentation.xml.rels'))

  // 抽取每页
  const pages = []
  const mediaNames = new Set()
  for (let i = 0; i < slideIds.length; i++) {
    const rId = slideIds[i].attrs['r:id'] ?? slideIds[i].attrs.id
    const target = relMap.get(rId) ?? `slides/slide${i + 1}.xml`
    const part = target.startsWith('/') ? target.slice(1) : 'ppt/' + target.replace(/^\.\.\//, '')
    const slideXml = get(part)
    const relsXml = files.get(part.replace(/\/[^/]+$/, '/_rels/' + basename(part) + '.rels'))?.toString('utf8')
    const slideRels = relsOf(relsXml)
    const slide = first(parseXml(slideXml), 'sld')
    const spTree = first(first(slide, 'cSld'), 'spTree')
    const slideStyle = makeSlideStyleCtx(files, part, slideRels, mediaNames, defaultTheme, defaultTextStyle)
    const parsed = parseShapes(spTree, slideRels, mediaNames, { width, height }, slideStyle.styleCtx)
    const slideBg = bgOfSlide(slide, slideRels, mediaNames, slideStyle.styleCtx.colorOf)
    // 1.2.6：我们导出的 contain 背景 ="纯色 p:bg + spTree 第一层锁定图片形状（名称前缀固定）"。
    // 导入时还原成 background:{type:image, fit:contain, color}，而不是"纯色背景 + 一张普通图片"。
    let containBg = null
    if (slideBg?.type === 'solid') {
      const firstPic = (spTree?.children ?? []).find((c) => c.tag === 'pic')
      const nv = firstPic ? first(firstPic, 'nvPicPr') : undefined
      const cNvPr = nv ? first(nv, 'cNvPr') : undefined
      const picName = cNvPr?.attrs?.name
      if (typeof picName === 'string' && picName.startsWith('背景图（contain')) {
        const wantId = sanitize(picName)
        const picEl = parsed.elements.find((el) => el.elementType === 'image' && el.elementId === wantId)
        if (picEl) {
          parsed.elements = parsed.elements.filter((el) => el !== picEl)
          containBg = { type: 'image', src: picEl.src, fit: 'contain', color: slideBg.color }
        }
      }
    }
    // 背景优先级：原生 slide bg > 满页图 > 布局 bg > 无
    const bg = containBg ?? slideBg ?? parsed.bg ?? slideStyle.layoutBg ?? slideStyle.masterBg ?? null
    // 讲稿（备注页）：slide rels → notesSlide → 段落文本（2026-09-14 与导出的备注通道对称）
    const notes = notesOfSlide(files, part, slideRels)
    pages.push({ index: i, elements: parsed.elements, background: bg, notes })
  }

  // 写项目
  await mkdir(outDir, { recursive: true })
  await mkdir(join(outDir, 'pages'), { recursive: true })
  await mkdir(join(outDir, 'media'), { recursive: true })
  const band = detectBands(pages, { width, height }) // D4：跨页页眉/页脚带探测（写入建议，不自动启用）
  const stats = collectStyleStats(pages) // P0-1：样式聚合（theme 建议）
  const pageRefs = []
  for (const page of pages) {
    const name = `slide_${String(page.index + 1).padStart(2, '0')}`
    const ref = `pages/${name}.yaml`
    pageRefs.push(ref)
    const yaml = pageYaml(page, name)
    await writeFile(join(outDir, ref), yaml)
  }
  const deckYaml = yamlDeck({ title: basename(pptxPath).replace(/\.pptx$/i, ''), width, height, pageRefs, band, stats })
  // 真相层 v0.9.0/0.9.1：保留原始 pptx → source.pptx（零失真源）+ Office 真渲染整页 → reference/previews/
  await copyFile(pptxPath, join(outDir, 'source.pptx')).catch(() => {})
  let refPreviews = null
  try {
    const { findPowerPoint, renderPptxToPng } = await import('../msrender.js')
    // 测试/批处理可用环境变量跳过 Office 真渲染（默认行为不变；参考层退化为仅 source.pptx）
    if (findPowerPoint() && !process.env.PPT_STUDIO_SKIP_IMPORT_RENDER) {
      const r = await renderPptxToPng(pptxPath, join(outDir, 'reference', 'previews'), { timeoutMs: 300000 })
      if (r.pages) refPreviews = r.files.map((f) => 'reference/previews/' + basename(f))
    }
  } catch { /* 无 Office / 渲染失败：参考任务退化为骨架层 + source.pptx（可用 ppt_visual 补渲） */ }
  // 参考双轨注入：referenceSource 无条件（source 总在；previews 视 Office 可用性）
  const refBlock = `referenceSource:\n  name: ${JSON.stringify(basename(pptxPath))}\n  source: source.pptx\n${refPreviews?.length ? `  previews:\n${refPreviews.map((p) => `    - ${JSON.stringify(p)}`).join('\n')}\n` : ''}`
  await writeFile(join(outDir, 'deck.yaml'), deckYaml + refBlock)
  for (const name of mediaNames) {
    const data = files.get('ppt/media/' + name)
    if (data) await writeFile(join(outDir, 'media', name), data)
  }
  // A2 修复（反馈二）：页面引用 vs media 目录一致性自检——rels 指向包外/特殊格式的资源
  // 此前静默引用 media/placeholder.png（未提取）→ 导出时 ENOENT 硬失败且无指引；
  // 现在：缺失清单可行动提示 + 自动生成 1×1 白色占位图（导出立即可用，人工替换后自然清除）。
  const referenced = new Set()
  for (const page of pages) {
    if (page.background?.type === 'image' && typeof page.background.src === 'string') referenced.add(basename(page.background.src))
    for (const el of page.elements) if (el.elementType === 'image' && typeof el.src === 'string') referenced.add(basename(el.src))
  }
  const missingMedia = [...referenced].filter((bn) => !existsSync(join(outDir, 'media', bn)))
  if (missingMedia.length) {
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    for (const bn of missingMedia) await writeFile(join(outDir, 'media', bn), tinyPng)
  }
  // P0-1：原始样式清单（改版求一致场景直接复用；渐变 stops/阴影/字体引用保留原值）
  const stylesJson = {
    source: basename(pptxPath),
    size: { width, height },
    generatedBy: 'dsh-ppt-studio',
    note: '原始样式清单（改版求一致时直接复用；字段：fill/gradient/line/font/sz/color/bold/italic/align/shadow；页面元素按 page+id 定位）',
    elements: pages.flatMap((p) => p.elements.map((el) => ({ page: p.index + 1, id: el.elementId, ...(el._styleRaw ?? {}) }))),
  }
  await writeFile(join(outDir, 'import-styles.json'), JSON.stringify(stylesJson, null, 2))
  // 启发 B（审计半）：重建有损审计——源稿里 DSL/导出无法保真的特性（动画/阴影/超链接/切换/
  // SmartArt/不可嵌入媒体/主题渐变）。单独成文 loss-audit.json（理由见下方 return 注释），
  // 工具输出用 lossAuditLine 给一行结论，支撑"只改某几页 ⇒ 优先 ppt_splice"的选择。
  const lossAudit = auditLoss(files, { source: basename(pptxPath) })
  await writeFile(join(outDir, LOSS_AUDIT_FILE), JSON.stringify(lossAudit, null, 2))
  const bgCount = pages.filter((p) => p.background).length
  const styleCount = Object.keys(stats.colors).length
  return {
    outDir, pages: pages.length, media: [...mediaNames], size: { width, height },
    reference: refPreviews?.length ? { previews: refPreviews, source: 'source.pptx' } : null,
    // 启发 B：损失审计报告 + 一行结论（tools.js 的 ppt_import 只加这一行输出）。
    // JSON 独立成 loss-audit.json（而非塞进 import-styles.json）：① 语义相反——styles 记"我们保住了什么"，
    // audit 记"我们保不住什么"，混在一起会让"改版求一致直接复用 styles"的既有使用者读到无关字段；
    // ② 生命周期不同：audit 是决策输入（改哪几页 / 要不要 splice），styles 是素材账本；
    // ③ 独立文件名便于模型/用户直接定位与断言（smoke 无需解析既有 schema，向后兼容、零破坏）。
    lossAudit, lossLine: lossAuditLine(lossAudit),
    warnings: ['chart 降级为文本占位；未映射 prst 形状近似为矩形（import-styles.json 有记录）',
      ...(missingMedia.length ? [`⚠ 原稿 ${missingMedia.length} 个媒体引用未提取（${missingMedia.join('、')}——rels 指向包外/特殊格式）：已在 media/ 生成 1×1 白色占位图，导出可用；建议人工替换或删除对应页面元素`] : []),
      ...(existsSync(join(outDir, 'source.pptx')) ? ['已保留原始 pptx ⊳ source.pptx（零失真真相层；参考双轨 v0.9.1）'] : []),
      ...(refPreviews?.length ? [`已生成整页真渲染 ⊳ reference/previews/（${refPreviews.length} 页，Office COM）——参考任务先看真身再动手`] : ['⚠ 未生成整页真渲染（无 Office 或渲染失败）：可用 ppt_visual 对 source.pptx 补渲；骨架层仍可用']),
      ...(styleCount ? [`已保留样式：${styleCount} 个颜色 / 字体与字号已映射（import-styles.json 含渐变/阴影原始值）`] : []),
      ...(bgCount ? [`已提取 ${bgCount} 页背景（含背景图/色/满页图）`] : []),
      ...(band ? [`检测到跨页页眉/页脚带（上 ${band.top}px / 下 ${band.bottom}px）：deck.yaml 已写入建议 safeArea（注释呈现，未启用；确认为模板后取消注释并微调）`] : [])],
  }
}

/** P0-1：样式聚合统计（theme 建议）：颜色频次 / 字号频次 / 字体频次。 */
function collectStyleStats(pages) {
  const colors = {}
  const fonts = {}
  const sizes = {}
  for (const p of pages) {
    for (const el of p.elements) {
      const raw = el._styleRaw ?? {}
      for (const c of [raw.fill, raw.color, raw.line?.color].filter(Boolean)) colors[c] = (colors[c] ?? 0) + 1
      if (raw.font) fonts[raw.font] = (fonts[raw.font] ?? 0) + 1
      if (raw.sz) sizes[raw.sz] = (sizes[raw.sz] ?? 0) + 1
    }
  }
  return { colors, fonts, sizes }
}

/**
 * D4：跨页重复元素带探测 → safeArea 建议（只写注释，不自动启用）。
 * 原理：页眉/页脚/logo 通常"跨页同位置重复"；统计元素矩形签名出现页数，
 * 重复率 ≥ max(2, 60% 页数) 且位于顶部 30% / 底部 30% 页高 → 形成带。
 */
function detectBands(pages, size, minPages = 3) {
  if (pages.length < minPages) return null
  const sigOf = (el) => {
    const b = el.bounds
    return `${el.elementType}:${el.kind ?? ''}:${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.w)},${Math.round(b.h)}`
  }
  const counts = new Map()
  for (const p of pages) {
    const seen = new Set()
    for (const el of p.elements) {
      const s = sigOf(el)
      if (seen.has(s)) continue
      seen.add(s)
      counts.set(s, (counts.get(s) ?? 0) + 1)
    }
  }
  const need = Math.max(2, Math.ceil(pages.length * 0.6))
  const tops = []
  const bottoms = []
  for (const p of pages) {
    for (const el of p.elements) {
      if ((counts.get(sigOf(el)) ?? 0) < need) continue
      const b = el.bounds
      if (b.y + b.h <= size.height * 0.3) tops.push(b.y + b.h)
      else if (b.y >= size.height * 0.7) bottoms.push(b.y)
    }
  }
  const hint = {}
  if (tops.length) hint.top = Math.max(...tops)
  if (bottoms.length) hint.bottom = size.height - Math.min(...bottoms)
  if (!Object.keys(hint).length) return null
  return hint
}

/**
 * 保真解析（v0.7.1 升级；2026-12-31 修复）：递归遍历 spTree——
 * - grpSp 组合：读 grpSpPr/xfrm（off/ext/chOff/chExt + rot/flip），用仿射矩阵链换算 bounds 与线 points；
 * - cxnSp 连接线：解析为 line 元素（flipH/flipV 决定方向，tailEnd → arrow），points 逐点走同一矩阵；
 * - sp/pic/graphicFrame：形状自身 rot 保留；不可旋转元素（图片/表格/文本）旋转会记 _rotationDropped 供 loss 审计。
 */
function applyXfToEl(el, xf) {
  if (el.elementType === 'line' && Array.isArray(el.points)) {
    el.points = el.points.map(([x, y]) => {
      const p = xfPoint(xf, Number(x), Number(y))
      return [round2(p.x), round2(p.y)]
    })
    const xs = el.points.map((p) => p[0])
    const ys = el.points.map((p) => p[1])
    const minX = Math.min(...xs), maxX = Math.max(...xs)
    const minY = Math.min(...ys), maxY = Math.max(...ys)
    el.bounds = { x: round2(minX), y: round2(minY), w: Math.max(1, round2(maxX - minX)), h: Math.max(1, round2(maxY - minY)) }
    return { rotation: 0 }
  }
  if (el.bounds) {
    const ownRot = el.rotation ?? el._ownRot ?? 0
    const geo = transformRect(el.bounds, ownRot, xf)
    el.bounds = safeBounds(geo.bounds)
    if (Math.abs(geo.rotation) > 0.01) {
      if (el.elementType === 'shape') el.rotation = geo.rotation
      else el._rotationDropped = geo.rotation
    } else if (el.elementType === 'shape' && el.rotation !== undefined && Math.abs(el.rotation) < 0.01) {
      delete el.rotation
    } else if (el.elementType !== 'shape' && Math.abs(ownRot) > 0.01) {
      el._rotationDropped = ownRot
    }
    return geo
  }
  return { rotation: 0 }
}

function pushEl(el, st, xf) {
  if (!el) return
  // v0.11 候选 C：形状内文本（_shapeText = 附加 text 元素；**先画形状、后画文本**，否则文本被遮挡）
  const extra = el._shapeText
  delete el._shapeText
  applyXfToEl(el, xf)
  st.out.push(el)
  if (extra) {
    if (extra.bounds) {
      const geo = transformRect(extra.bounds, 0, xf)
      extra.bounds = safeBounds(geo.bounds)
      if (Math.abs(geo.rotation) > 0.01) extra._rotationDropped = geo.rotation
    }
    st.out.push(extra)
    el._autoTextEl = extra
  }
}

function parseShapes(spTree, slideRels, mediaNames, pageSize, styleCtx) {
  const out = []
  let bg = null
  const st = { ...styleCtx, slideRels, mediaNames, pageSize, out, bgRef: (b) => { bg = b } }
  for (const node of spTree?.children ?? []) walkNode(node, st, XF_ID)
  // elementId 去重（原稿常见重复名如 "_文本框"；重复名追加 -2/-3...）
  const seen = new Map()
  for (const el of out) {
    const base = el.elementId
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    if (n > 0) el.elementId = `${base}-${n + 1}`
  }
  return { elements: out, bg }
}

/** 递归子节点（xf: 当前坐标系 → 页面 px 的仿射矩阵）。 */
function walkNode(node, st, xf) {
  if (node.tag === 'grpSp') {
    const childXf = xfMul(xf, groupMatrix(node))
    for (const child of node.children ?? []) walkNode(child, st, childXf)
    return
  }
  if (node.tag === 'sp') pushEl(spToEl(node, st), st, xf)
  else if (node.tag === 'cxnSp') pushEl(cxnToEl(node, st), st, xf)
  else if (node.tag === 'pic') {
    const el = picToEl(node, st.slideRels, st.mediaNames)
    if (!el) return
    applyXfToEl(el, xf)
    if (isFullPagePic(el.bounds, st.pageSize) && !el._rotationDropped) st.bgRef({ type: 'image', src: el.src, fit: 'cover' })
    else pushEl(el, st, XF_ID)
  } else if (node.tag === 'graphicFrame') {
    const graphicData = first(node, 'graphic') && first(first(node, 'graphic'), 'graphicData')
    if (!graphicData) return
    const uri = graphicData.attrs.uri ?? ''
    if (uri.includes('/table')) {
      const tbl = first(graphicData, 'tbl')
      if (tbl) pushEl(tableToEl(node, tbl), st, xf)
    } else {
      pushEl(chartToEl(node), st, xf)
    }
  }
}

/** 连接线（cxnSp）→ line 元素；flipH/flipV 决定端点；tailEnd → 箭头。 */
function cxnToEl(node, st) {
  const nv = first(node, 'nvCxnSpPr') ?? node
  const cNvPr = first(nv, 'cNvPr')
  const id = cNvPr?.attrs?.name ?? cNvPr?.attrs?.id ?? 'conn'
  const b = xfrmOf(node) ?? { x: 0, y: 0, w: 100, h: 10 }
  const spPr = first(node, 'spPr')
  const xf = spPr ? first(spPr, 'xfrm') : undefined
  const flipH = xf?.attrs?.flipH === '1'
  const flipV = xf?.attrs?.flipV === '1'
  const x1 = flipH ? b.x + b.w : b.x
  const x2 = flipH ? b.x : b.x + b.w
  const y1 = flipV ? b.y + b.h : b.y
  const y2 = flipV ? b.y : b.y + b.h
  const ln = lineOf(node, st.colorOf)
  const lnNode = spPr ? first(spPr, 'ln') : undefined
  const arrow = !!(lnNode && first(lnNode, 'tailEnd'))
  return {
    elementId: sanitize(id), elementType: 'line', bounds: safeBounds(b),
    points: [[x1, y1], [x2, y2]],
    ...(ln && Object.keys(ln).length ? { line: ln } : {}),
    ...(arrow ? { arrow: true } : {}),
    _styleRaw: { line: ln },
  }
}

function xfrmOf(node) {
  const spPr = first(node, 'spPr')
  let x = spPr ? first(spPr, 'xfrm') : first(node, 'xfrm')
  if (x && !first(x, 'off')) x = first(x, 'xfrm') || x // 兼容嵌套 a:xfrm
  const off = x ? first(x, 'off') : undefined
  const ext = x ? first(x, 'ext') : undefined
  if (!off || !ext) return null
  return { x: px(Number(off.attrs.x ?? 0)), y: px(Number(off.attrs.y ?? 0)), w: Math.max(1, px(Number(ext.attrs.cx ?? 0))), h: Math.max(1, px(Number(ext.attrs.cy ?? 0))) }
}

/** 防御性 bounds（占位符/异常几何兜底为默认占位，避免 undefined/NaN 进入校验）。输入数组/对象均可，输出对象 {x,y,w,h}（内部契约）。 */
function safeBounds(b) {
  const obj = Array.isArray(b) ? { x: b[0], y: b[1], w: b[2], h: b[3] } : (b && typeof b === 'object' ? b : null)
  const x = Number(obj?.x)
  const y = Number(obj?.y)
  const w = Number(obj?.w)
  const h = Number(obj?.h)
  if ([x, y, w, h].every((n) => Number.isFinite(n)) && w > 0 && h > 0) return { x, y, w, h }
  return { x: 0, y: 0, w: 200, h: 50 }
}

function solidColor(node) {
  let fill = first(node, 'solidFill')
  if (!fill) {
    const ln = first(node, 'ln')
    if (ln) fill = first(ln, 'solidFill')
  }
  const s = fill ? first(fill, 'srgbClr') : undefined
  return s ? '#' + String(s.attrs.val).toUpperCase() : undefined
}

/** P0-1：填充样式：solidFill（srgb/scheme + alpha，v0.11 候选 C）或 gradFill（v0.9.1 双 stop + 逐 stop alpha）。 */
function fillOf(node, colorOf) {
  const spPr = first(node, 'spPr')
  const solid = spPr ? first(spPr, 'solidFill') : undefined
  if (solid) {
    const sc = first(solid, 'srgbClr') ?? first(solid, 'schemeClr')
    const alpha = alphaOf(sc)
    const color = colorOf(solid)
    return color ? (alpha !== undefined ? { color, alpha } : { color }) : {}
  }
  const grad = spPr ? first(spPr, 'gradFill') : undefined
  if (grad) {
    const gsLst = first(grad, 'gsLst') ?? grad
    const stops = []
    for (const gs of children(gsLst, 'gs')) {
      const c = colorOf(gs)
      const pos = gs.attrs?.pos !== undefined ? Number(gs.attrs.pos) / 1000 : undefined // OOXML pos 0-100000（0-100%）
      // 2026-12-31 修复：alpha 在 gs 下的 srgbClr/schemeClr 颜色节点里，不在 gs 直接子节点
      const colorNode = first(gs, 'srgbClr') ?? first(gs, 'schemeClr') ?? first(gs, 'sysClr') ?? first(gs, 'prstClr') ?? gs
      const alpha = alphaOf(colorNode)
      if (c) stops.push({ ...(pos !== undefined && Number.isFinite(pos) ? { pos } : {}), color: c, ...(alpha !== undefined ? { alpha } : {}) })
    }
    if (stops.length) {
      const lin = first(grad, 'lin')
      const angle = lin?.attrs?.ang !== undefined ? Math.round(Number(lin.attrs.ang) / 60000) % 360 : undefined
      const kind = grad.children?.some?.((c) => c.tag === 'path') ? 'path' : grad.children?.some?.((c) => c.tag === 'radialGradient') ? 'radial' : undefined
      const normalized = stops.map((s, i) => ({ pos: s.pos ?? (i / (stops.length - 1)) * 100, color: s.color, ...(s.alpha !== undefined ? { alpha: s.alpha } : {}) }))
      // 兼容：color = 末 stop（实色端）；gradient = 完整对象（闭环渲染/导出用）
      return { color: stops[stops.length - 1].color, gradient: { type: kind ?? 'linear', stops: normalized, ...(angle !== undefined ? { angle } : {}) } }
    }
  }
  return {}
}

/** 颜色节点（srgbClr/schemeClr）的 alpha（0-100，OOXML val/1000）；兼容传 gs 包装节点。 */
function alphaOf(colorNode) {
  if (!colorNode) return undefined
  let holder = colorNode
  if (!first(colorNode, 'alpha') && !['srgbClr', 'schemeClr', 'sysClr', 'prstClr'].includes(colorNode.tag)) {
    holder = first(colorNode, 'srgbClr') ?? first(colorNode, 'schemeClr') ?? first(colorNode, 'sysClr') ?? first(colorNode, 'prstClr') ?? colorNode
  }
  const a = first(holder, 'alpha')
  return a?.attrs?.val !== undefined ? Number(a.attrs.val) / 1000 : undefined
}

/** p:sp 的图片填充（spPr/blipFill）。返回 { rId, hasCrop, crop } 或 null。 */
function blipInfoOf(node) {
  const spPr = first(node, 'spPr')
  const blipFill = spPr ? first(spPr, 'blipFill') : undefined
  if (!blipFill) return null
  const blip = first(blipFill, 'blip')
  const rId = blip?.attrs?.['r:embed'] ?? blip?.attrs?.embed
  if (!rId) return null
  const srcRect = first(blipFill, 'srcRect')
  const crop = srcRect ? ['l', 't', 'r', 'b'].map((k) => Math.abs(Number(srcRect.attrs?.[k] ?? 0))) : [0, 0, 0, 0]
  return { rId, hasCrop: crop.some((v) => v > 0), crop }
}

/** custGeom pathLst → PPTD path（{w, h, commands}，路径坐标为抽象单位——原样保留，不除以 EMU）。 */
function custPathOf(custGeom) {
  const pathLst = first(custGeom, 'pathLst')
  const path = pathLst ? first(pathLst, 'path') : undefined
  if (!path) return null
  const w = path.attrs?.w !== undefined && Number.isFinite(Number(path.attrs.w)) ? Number(path.attrs.w) : undefined
  const h = path.attrs?.h !== undefined && Number.isFinite(Number(path.attrs.h)) ? Number(path.attrs.h) : undefined
  const commands = []
  for (const c of path.children ?? []) {
    const pts = (c.tag === 'moveTo' || c.tag === 'lnTo' || c.tag === 'quadBezTo' || c.tag === 'cubicBezTo')
      ? children(c, 'pt').map((pt) => [Number(pt.attrs?.x ?? 0), Number(pt.attrs?.y ?? 0)])
      : []
    if (c.tag === 'moveTo' || c.tag === 'lnTo' || c.tag === 'quadBezTo' || c.tag === 'cubicBezTo') {
      if (pts.length === ({ moveTo: 1, lnTo: 1, quadBezTo: 2, cubicBezTo: 3 })[c.tag]) commands.push({ cmd: c.tag, pts })
    } else if (c.tag === 'arcTo') {
      commands.push({ cmd: 'arcTo', wR: Number(c.attrs?.wR ?? 0), hR: Number(c.attrs?.hR ?? 0), stAng: Number(c.attrs?.stAng ?? 0), swAng: Number(c.attrs?.swAng ?? 0) })
    } else if (c.tag === 'close') {
      commands.push({ cmd: 'close' })
    }
  }
  if (!commands.length) return null
  return { ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}), commands }
}

/** 文本内容提取（isText 与形状内文本共用）：沿继承链求有效样式 → {content, raw}。 */
function textContentOf(tx, text, styleCtx, sp) {
  const st = resolveTextStyle(sp, tx, styleCtx)
  return {
    content: {
      text,
      ...(Math.abs(st.sz - 18) > 0.01 ? { fontSize: st.sz } : {}),
      ...(st.bold ? { bold: true } : {}),
      ...(st.italic ? { italic: true } : {}),
      ...(st.color ? { color: st.color } : {}),
      ...(st.font ? { fontFamily: st.font } : {}),
      ...(st.align ? { align: st.align } : {}),
      ...(st.lineHeight && Math.abs(st.lineHeight - 1.2) > 0.05 ? { lineHeight: st.lineHeight } : {}),
      ...(st.letterSpacing !== undefined && Math.abs(st.letterSpacing) > 0.001 ? { letterSpacing: st.letterSpacing } : {}),
    },
    raw: { sz: st.sz, font: st.font, color: st.color, bold: st.bold, italic: st.italic, align: st.align, lineHeight: st.lineHeight, ...(st.letterSpacing !== undefined ? { letterSpacing: st.letterSpacing } : {}) },
  }
}

function boundsOfSp(node, styleCtx) {
  const own = xfrmOf(node)
  if (own) return own
  const ph = phOf(node)
  if (!ph) return null
  const lp = findPlaceholder(styleCtx.layoutPhs ?? [], ph)
  const mp = findPlaceholder(styleCtx.masterPhs ?? [], ph)
  return (lp && xfrmOf(lp)) ?? (mp && xfrmOf(mp)) ?? null
}

/** P0-1：描边样式 a:ln → {color, width(px)}。 */
function lineOf(node, colorOf) {
  const spPr = first(node, 'spPr')
  const ln = spPr ? first(spPr, 'ln') : undefined
  if (!ln) return undefined
  if (first(ln, 'noFill')) return undefined
  const w = Number(ln.attrs?.w ?? 0)
  const c = colorOf(ln)
  const width = w > 0 ? Math.max(1, Math.round(w / EMU)) : undefined
  if (!c && !width) return undefined
  return { ...(c ? { color: c } : {}), ...(width ? { width } : {}) }
}

function spToEl(node, styleCtx) {
  const { colorOf } = styleCtx
  const nv = first(node, 'nvSpPr') ?? node
  const cNvPr = first(nv, 'cNvPr')
  const id = cNvPr?.attrs?.name ?? cNvPr?.attrs?.id ?? 'sp'
  const bounds = boundsOfSp(node, styleCtx)
  const tx = first(node, 'txBody')
  const spPr = first(node, 'spPr')
  const prstGeom = spPr ? first(spPr, 'prstGeom') : undefined
  const prst = prstGeom?.attrs?.prst
  const custGeom = spPr ? first(spPr, 'custGeom') : undefined
  const text = tx ? allText(tx).replace(/[\t ]+/g, ' ').trim().split(/\n\s*\n|(?<=。)\s*/) : []
  const textNonEmpty = text.join(' ').trim().length > 0
  const rot = rotOf(node)
  // P0-1：原始样式（import-styles.json 用）
  const raw = {}
  const fill = fillOf(node, colorOf)
  if (fill.color) raw.fill = fill.color
  if (fill.gradient) raw.gradient = fill.gradient
  const ln = lineOf(node, colorOf)
  if (ln) raw.line = ln
  const blip = blipInfoOf(node)
  const spPrFx = spPr ? first(spPr, 'effectLst') || first(spPr, 'effectDag') : undefined
  if (spPrFx && (spPrFx.children ?? []).some((c) => ['outerShdw', 'innerShdw', 'prstShdw', 'glow', 'reflection', 'softEdge', 'blur', 'fillOverlay'].includes(c.tag))) raw.shadow = true
  const tc = textNonEmpty && tx ? textContentOf(tx, text.join(' '), styleCtx, node) : null

  // 图片填充（p:sp + spPr/blipFill）：旧实现完全丢弃；现在导入为 image 元素（保留图片可见性），
  // 形状边框/裁剪/旋转在 loss-audit 里如实计入图片填充/裁剪/变换损失。
  if (blip) {
    let src = 'media/placeholder.png'
    if (styleCtx.slideRels) {
      const t = styleCtx.slideRels.get(blip.rId)
      if (t) {
        const bn = basename(t)
        styleCtx.mediaNames.add(bn)
        src = 'media/' + bn
      }
    }
    const el = {
      elementId: sanitize(id), elementType: 'image', bounds: safeBounds(bounds ?? { x: 0, y: 0, w: 100, h: 100 }),
      src, fit: blip.hasCrop ? 'cover' : 'fill',
      _styleRaw: { ...raw, pictureFill: true, crop: blip.crop, ...(ln ? { line: ln } : {}) },
    }
    if (rot) el._ownRot = rot
    if (tc) {
      el._shapeText = {
        elementId: sanitize(`${id}_txt`), elementType: 'text', bounds: { ...el.bounds },
        content: { ...tc.content, align: tc.content.align ?? 'center' },
        _styleRaw: { ...tc.raw, shapeText: true },
      }
    }
    return el
  }

  // 文本元素只在“确实没有框体样式”时成立；有填充/边框的 rect+文字必须走 shape + _shapeText，
  // 否则填充/边框（旧实现只进 _styleRaw）会在预览/导出里丢失。
  const hasShapeStyle = !!(fill.color || fill.gradient || ln)
  const isText = textNonEmpty && !custGeom && !hasShapeStyle && (!prst || prst === 'rect')
  if (isText) {
    Object.assign(raw, tc.raw)
    const el = { elementId: sanitize(id), elementType: 'text', bounds: safeBounds(bounds ?? { x: 0, y: 0, w: 200, h: 50 }), content: tc.content, _styleRaw: raw }
    if (rot) el._ownRot = rot
    return el
  }
  // v0.11 候选 C：kind 判定——custGeom 优先，然后 prst 白名单，然后 rect
  let kind = 'rect'
  let path = null
  if (custGeom) {
    path = custPathOf(custGeom)
    if (path) kind = 'custGeom'
  }
  if (kind === 'rect' && PRST_MAP.has(prst)) kind = prst
  const out = {
    elementId: sanitize(id), elementType: 'shape', kind,
    bounds: safeBounds(bounds ?? { x: 0, y: 0, w: 100, h: 100 }),
  }
  if (rot) out.rotation = rot
  if (path) out.path = path
  if (fill.gradient) {
    // v0.9.1：渐变闭环——fill 直通对象（render/export 双端支持）；color 兜底 = 末 stop（旧兼容）
    out.fill = { type: 'gradient', stops: fill.gradient.stops, ...(fill.gradient.angle !== undefined ? { angle: fill.gradient.angle } : {}) }
    out._styleRaw = { ...raw, gradient: fill.gradient, prst: prst !== kind ? prst : undefined }
  } else if (fill.color) {
    out.fill = fill.alpha !== undefined ? { color: fill.color, alpha: fill.alpha } : fill.color
    if (prst && prst !== 'rect' && !PRST_MAP.has(prst)) raw.prst = prst // 未映射 prst 记录（兜底 rect）
    if (Object.keys(raw).length) out._styleRaw = raw
  } else {
    if (prst && prst !== 'rect' && !PRST_MAP.has(prst)) raw.prst = prst
    if (Object.keys(raw).length) out._styleRaw = raw
  }
  if (ln) out.line = ln
  // 形状内文本（含带填充/边框的 rect）：提取为独立文本元素，主流程保证形状先画、文本在上。
  if (tc) {
    const b = safeBounds(bounds ?? { x: 0, y: 0, w: 100, h: 100 })
    const extra = {
      elementId: sanitize(`${id}_txt`), elementType: 'text',
      bounds: { x: b.x, y: b.y, w: b.w, h: b.h },
      content: { ...tc.content, ...(tc.content.align ? {} : (kind !== 'rect' ? { align: 'center' } : {})) },
      _styleRaw: { ...tc.raw, shapeText: true },
    }
    out._shapeText = extra // 主流程合并（去重）、先画形状后画文本
  }
  return out
}

function picToEl(node, slideRels, mediaNames) {
  const nv = first(node, 'nvPicPr') ?? node
  const cNvPr = first(nv, 'cNvPr')
  const id = cNvPr?.attrs?.name ?? cNvPr?.attrs?.id ?? 'pic'
  const blipFill = first(node, 'blipFill')
  const blip = blipFill ? first(blipFill, 'blip') : undefined
  const rId = blip?.attrs?.['r:embed'] ?? blip?.attrs?.embed
  let src = 'media/placeholder.png'
  if (rId && slideRels) {
    const t = slideRels.get(rId)
    if (t) {
      const bn = basename(t)
      mediaNames.add(bn)
      src = 'media/' + bn
    }
  }
  const el = { elementId: sanitize(id), elementType: 'image', bounds: safeBounds(xfrmOf(node) ?? {x: 0, y: 0, w: 200, h: 150}), src, fit: 'cover' }
  const rot = rotOf(node)
  if (rot) el._ownRot = rot
  return el
}

function tableToEl(node, tbl) {
  const nv = first(node, 'nvGraphicFramePr') ?? node
  const cNvPr = first(nv, 'cNvPr')
  const id = cNvPr?.attrs?.name ?? cNvPr?.attrs?.id ?? 'table'
  const grid = first(tbl, 'tblGrid')
  const gridCols = (grid?.children ?? []).map((g) => g.attrs?.w)
  const rows = []
  for (const tr of children(tbl, 'tr')) {
    const row = []
    for (const tc of children(tr, 'tc')) {
      row.push(allText(tc).trim())
    }
    rows.push(row)
  }
  const ncols = Math.max(1, gridCols.length, ...rows.map((r) => r.length))
  // 2026-12-31：第三方表格没有“表头”概念。读 tblPr@firstRow：真则首行→cols、其余→rows；
  // 否则显式 header:false + 全部行留在 rows（旧实现不写 header → layout 默认 true → 凭空多合成表头且每轮循环+1 行）。
  const tblPr = first(tbl, 'tblPr')
  const firstRow = ['1', 'true'].includes(String(tblPr?.attrs?.firstRow ?? ''))
  const useHeader = firstRow && rows.length >= 2
  const header = useHeader ? rows[0] : []
  const cols = Array.from({ length: ncols }, (_, i) => (useHeader && header[i] !== undefined ? header[i] : `Col${i + 1}`))
  const dataRows = useHeader ? rows.slice(1) : rows
  return {
    elementId: sanitize(id), elementType: 'table',
    bounds: safeBounds(xfrmOf(node) ?? {x: 0, y: 0, w: 400, h: 200}),
    cols, rows: dataRows, header: useHeader, _gridCols: gridCols,
  }
}

function chartToEl(node) {
  const nv = first(node, 'nvGraphicFramePr') ?? node
  const cNvPr = first(nv, 'cNvPr')
  const id = cNvPr?.attrs?.name ?? cNvPr?.attrs?.id ?? 'chart'
  return {
    elementId: sanitize(id), elementType: 'text',
    bounds: safeBounds(xfrmOf(node) ?? {x: 0, y: 0, w: 400, h: 220}),
    content: { text: `[chart: ${id}] 图表已降级为文本占位，请重新生成图表样式` },
  }
}

function sanitize(id) {
  return String(id).replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 40) || 'el'
}

/** 从 <p:cSld><p:bg> 解析背景（背景色/背景图；图经 rels 提取到 media）。node：sld/sldLayout 根或 #root。 */
function bgOfSlide(node, rels, mediaNames, colorOf) {
  const sld = first(node, 'sld') ?? first(node, 'sldLayout') ?? first(node, 'sldMaster') ?? node
  const bg = first(first(sld, 'cSld'), 'bg')
  if (!bg) return null
  const bgPr = first(bg, 'bgPr')
  if (!bgPr) return null
  const solidFill = first(bgPr, 'solidFill')
  if (solidFill) {
    const c = (colorOf ? colorOf(solidFill) : undefined)
      ?? (first(solidFill, 'srgbClr') ? '#' + String(first(solidFill, 'srgbClr').attrs.val).toUpperCase() : undefined)
      ?? (first(solidFill, 'schemeClr') ? ({ lt1: '#FFFFFF', dk1: '#000000', tx1: '#000000', bg1: '#FFFFFF' }[first(solidFill, 'schemeClr').attrs.val] ?? '#FFFFFF') : undefined)
    if (c) return { type: 'solid', color: c }
  }
  const blipFill = first(bgPr, 'blipFill')
  const blip = blipFill ? first(blipFill, 'blip') : undefined
  const rId = blip?.attrs?.['r:embed'] ?? blip?.attrs?.embed
  if (rId && rels) {
    const t = rels.get(rId)
    if (t) {
      const bn = basename(t)
      mediaNames.add(bn)
      // 1.2.6：p:bg 图片的 fit 对称回读——有 `a:srcRect` ⇒ 导出时是 cover（按框裁切）；
      // 没有 ⇒ 只可能是 fill/拉伸（旧版导出与第三方 pptx 的常见形态）。
      const hasSrcRect = Boolean(blipFill ? first(blipFill, 'srcRect') : undefined)
      return { type: 'image', src: 'media/' + bn, fit: hasSrcRect ? 'cover' : 'fill' }
    }
  }
  return null
}

/** 满页图（≥95% 页面）识别为页面背景，从 elements 移除。 */
function isFullPagePic(bounds, size) {
  return bounds && bounds.w >= size.width * 0.95 && bounds.h >= size.height * 0.95
}

function yamlDeck({ title, width, height, pageRefs, band, stats }) {
  const pages = pageRefs.map((r) => `  - ${r}`).join('\n')
  const bandNote = band
    ? `# 检测到跨页页眉/页脚带（模板特征）：建议安全区如下（注释呈现，未启用；确认为模板后取消注释并微调）\n# safeArea: {${['top', 'bottom'].filter((k) => band[k] !== undefined).map((k) => `${k}: ${band[k]}`).join(', ')}}\n`
    : ''
  // P0-1：样式聚合 → theme 建议块（聚合自原稿；页面本身已带内联样式，此块供"改版求一致"直接复用）
  const themeNote = stats ? themePresetOf(stats) : null
  return `# 由 dsh-ppt-studio 从 pptx 导入（内容保真，版式可从新）
${bandNote}${themeNote ? themeNote + '\n' : ''}version: 1
title: ${JSON.stringify(title)}
size: [${width}, ${height}]
pages:
${pages}
`
}

/** P0-1：样式聚合 → theme 建议（colors 高频 top7 + 全量扩展色板 + textStyles）。 */
/** A7 修复（反馈二 ★）：全量色板并入（含低频但原稿真实使用的颜色）——否则审阅
 *  theme-conformance 把原稿色全报"不在主题色板"，作者被迫手工补色。 */
function themePresetOf(stats) {
  const colorRank = Object.entries(stats.colors).sort((a, b) => b[1] - a[1])
  if (!colorRank.length) return null
  const ink = colorRank[0][0]
  const prim = colorRank.slice(0, 7).map(([c], i) => `    c${i + 1}: "${c}"${i === 0 ? '   # 最高频（建议作 ink/主色）' : ''}`).join('\n')
  const ext = colorRank.slice(7).map(([c], i) => `    c${i + 8}: "${c}"   # 原稿色板扩展（低频但审阅不再误报）`).join('\n')
  const colors = prim + (ext ? '\n' + ext : '')
  const szRank = Object.entries(stats.sizes).sort((a, b) => b[1] - a[1])
  const fontRank = Object.entries(stats.fonts).sort((a, b) => b[1] - a[1])[0]?.[0]
  const maxSz = szRank.length ? Math.max(...szRank.map(([s]) => Number(s)), 12) : 18
  const minSz = szRank.length ? Math.min(...szRank.map(([s]) => Number(s)), 12) : 12
  const bodySz = szRank[0]?.[0] ?? 14
  return [
    `# 建议主题（P0-1 聚合自原稿样式，可调；页面字段已内联，无需引用也可渲染）`,
    '# 色板为原稿全量（c1-c7 高频 + c8 起扩展低频色；theme-conformance 以全集为基准，不再误报原稿色）',
    'theme:',
    '  colors:',
    colors,
    '  textStyles:',
    `    title: {fontSize: ${maxSz}, color: "${ink}", bold: true}${fontRank ? `   # 字体 ${fontRank}` : ''}`,
    `    body: {fontSize: ${bodySz}, color: "${ink}"}`,
    `    label: {fontSize: ${minSz}, color: "${ink}"}`,
  ].join('\n')
}

function pageYaml(page, name) {
  const els = page.elements.map((el, i) => {
    const b = el.bounds
    const raw = el._styleRaw ?? {}
    const lines = []
    lines.push(`  - elementId: ${JSON.stringify(el.elementId ?? `el${i + 1}`)}`)
    lines.push(`    elementType: ${el.elementType}`)
    lines.push(`    bounds: [${b.x}, ${b.y}, ${b.w}, ${b.h}]`)
    if (el.rotation) lines.push(`    rotation: ${el.rotation}`)
    if (el.kind) lines.push(`    kind: ${el.kind}`)
    if (el.elementType === 'line') {
      const pts = el.points ?? [[el.x1, el.y1], [el.x2, el.y2]]
      lines.push(`    points: ${JSON.stringify(pts)}`)
      if (el.arrow) lines.push(`    arrow: true`)
      // line 颜色/宽度由下方通用 el.line 行输出
    }
    if (el.fit) lines.push(`    fit: ${el.fit}`)
    if (el.src) lines.push(`    src: ${JSON.stringify(el.src)}`)
    // P0-1：样式保留；v0.9.1 渐变闭环（fill 对象直通，不再单一归主色）；v0.11 alpha 直通
    if (el.fill && typeof el.fill === 'object' && el.fill.type === 'gradient') {
      lines.push('    fill:')
      lines.push('      type: gradient')
      lines.push('      stops:')
      for (const s of el.fill.stops) lines.push(`        - {pos: ${s.pos}, color: "${s.color}"${s.alpha !== undefined ? `, alpha: ${s.alpha}` : ''}}`)
      if (el.fill.angle !== undefined) lines.push(`      angle: ${el.fill.angle}   # OOXML lin@ang 顺时针`)
    } else if (el.fill) {
      lines.push(`    fill: ${JSON.stringify(el.fill)}`)
    }
    // v0.11 候选 C：custGeom 路径（commands 多行）
    if (el.path) {
      lines.push('    path:')
      if (el.path.w !== undefined) lines.push(`      w: ${el.path.w}`)
      if (el.path.h !== undefined) lines.push(`      h: ${el.path.h}`)
      lines.push('      commands:')
      for (const c of el.path.commands) {
        if (c.cmd === 'close') lines.push('        - {cmd: close}')
        else if (c.cmd === 'arcTo') lines.push(`        - {cmd: arcTo, wR: ${c.wR}, hR: ${c.hR}, stAng: ${c.stAng}, swAng: ${c.swAng}}`)
        else lines.push(`        - {cmd: ${c.cmd}, pts: ${JSON.stringify(c.pts)}}`)
      }
    }
    if (raw.gradient && typeof raw.gradient === 'object') {
      const stopsTxt = (raw.gradient.stops ?? []).map((s) => s.color).join('→')
      lines.push(`    # import: 渐变 ${stopsTxt}（${raw.gradient.type ?? 'linear'}${raw.gradient.angle !== undefined ? `, angle ${raw.gradient.angle}°` : ''}）直通 fill.gradient`)
    }
    if (el.line) lines.push(`    line: {color: ${JSON.stringify(el.line.color ?? '#000000')}${el.line.width ? `, width: ${el.line.width}` : ''}}`)
    if (el.cols) {
      lines.push(`    cols: [${el.cols.map((c) => JSON.stringify(c)).join(', ')}]`)
      lines.push(`    rows: ${JSON.stringify(el.rows)}`)
    }
    if (el.header !== undefined) lines.push(`    header: ${el.header}`)
    if (el.chart) lines.push(`    chart: ${JSON.stringify(el.chart).replace(/^\{(.*)\}$/, '$1')}`)
    if (el.content) {
      lines.push('    content:')
      lines.push(`      text: ${JSON.stringify(el.content.text)}`)
      if (el.content.fontSize) lines.push(`      fontSize: ${el.content.fontSize}`)
      if (el.content.color) lines.push(`      color: ${JSON.stringify(el.content.color)}`)
      if (el.content.bold) lines.push(`      bold: true`)
      if (el.content.italic) lines.push(`      italic: true`)
      if (el.content.fontFamily) lines.push(`      fontFamily: ${JSON.stringify(el.content.fontFamily)}`)
      if (el.content.align) lines.push(`      align: ${el.content.align}`)
      if (el.content.lineHeight) lines.push(`      lineHeight: ${el.content.lineHeight}`)
      if (el.content.letterSpacing !== undefined) lines.push(`      letterSpacing: ${el.content.letterSpacing}`)
    }
    return lines.join('\n')
  }).join('\n')
  // 导入的形状+文本（_shapeText）同 bounds；显式声明“形状内文本”的预期重叠，避免导入即触发 unexpected-overlap
  const autoOverlaps = page.elements
    .filter((el) => el._autoTextEl && el._autoTextEl.elementId)
    .map((el) => ({ pair: [el.elementId, el._autoTextEl.elementId], reason: '导入的形状内文本（同一形状的框体与文本）' }))
  const overlapYaml = autoOverlaps.length
    ? `expectedOverlaps:\n${autoOverlaps.map((o) => `  - pair: ${JSON.stringify(o.pair)}\n    reason: ${JSON.stringify(o.reason)}`).join('\n')}\n`
    : ''
  return `# 导入自原 pptx（几何仅供参考，可由 layout 编辑器重排；样式已保留；v0.9.1 prst 形状/渐变直通）
pageType: content
${notesYaml(page.notes)}${page.background ? `background: ${JSON.stringify(page.background)}\n` : ''}${overlapYaml}elements:
${els}
`
}

/** 讲稿 → 页面 yaml 的 notes 行：单行走引号，多行走 YAML 块标量（与导出侧对称）。 */
function notesYaml(notes) {
  const s = typeof notes === 'string' ? notes.replace(/\s+$/, '') : ''
  if (!s) return ''
  if (!s.includes('\n')) return `notes: ${JSON.stringify(s)}\n`
  return `notes: |\n${s.split(/\r?\n/).map((l) => '  ' + l).join('\n')}\n`
}

/** slide rels 里的 notesSlide → 讲稿文本（段落还原成 \n）。无关系 / 部件缺失 → null。 */
function notesOfSlide(files, slidePart, slideRels) {
  const target = [...slideRels.values()].find((t) => /notesSlides\//.test(String(t)))
  if (!target) return null
  const raw = files.get(resolveRelPath(slidePart, String(target)))
  if (!raw) return null
  const tree = parseXml(decodeXml(raw))
  const paras = []
  const visit = (n) => {
    if (n.tag === 'p') { paras.push(allText(n).trim()); return }
    for (const c of n.children) visit(c)
  }
  visit(tree)
  const out = paras.join('\n').trim()
  return out || null
}

/** 把 slide 内部的相对 Target（../notesSlides/x.xml）解析成包内绝对路径。 */
function resolveRelPath(basePart, target) {
  const segs = [...basePart.split('/').slice(0, -1), ...target.split('/')]
  const out = []
  for (const s of segs) {
    if (s === '..') out.pop()
    else if (s !== '.' && s !== '') out.push(s)
  }
  return out.join('/')
}
