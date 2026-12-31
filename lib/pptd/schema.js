/**
 * PPTD v1 中间层：结构校验 + 归一化（resolveDeck）。
 *
 * deck.yaml:
 *   version: 1
 *   title: str
 *   size: {width, height} | [w, h]   # 默认 960x540（16:9，1px = 1pt）
 *   theme:
 *     colors: {primary: '#2563EB', ...}
 *     textStyles: {title: {fontSize, color, fontFamily, bold, align, lineHeight}, ...}
 *     safeArea: {top, bottom, left, right}   # 背景模板的非内容区安全边距（verify 视其外为出界）
 *     minFontSize: 12                         # 用户给出字号下限时设置（如"不得小于14号"→14）；缺省无强制下限
 *   pages: [pages/01_cover.yaml, ...]
 *
 * pages/<n>_<name>.yaml:
 *   pageType: cover|content|...
 *   background: '#hex' | '$themeRef' | {type: solid, color} | {type: image, src, fit?}  # fit: cover|contain|fill
 *   safeArea: {top, bottom, left, right}      # 可选，覆盖主题安全区
 *   expectedOverlaps: [{pair: [idA, idB]}, ...]   # 设计阶段声明的有意重叠（审阅与声明对照）
 *   expectedOutOfSafeArea: [idA, ...]         # 有意落在模板页眉页脚带/安全区外的元素（出界分级声明制）
 *   overlapMode: declared | lenient
 *   notes: str                                # 讲稿：导出成 pptx 备注页（notesSlide + notesMaster）；多行文本原样分段
 *   elements:
 *     - elementId: str              # 页内唯一
 *       elementType: text|shape|line|image|table|chart
 *       bounds: [x, y, w, h]        # px, 原点左上（line 可省略：由 points 的 AABB 自动推导）
 *       # text    → content: {text, style|fontSize|fontFamily|color|bold|align|lineHeight|wrap}
 *       # shape   → kind: rect|ellipse|triangle, fill, line:{color,width}, rotation
 *       # line    → points: [[x,y],...] | {x1,y1,x2,y2}, arrow: bool, line:{color,width}
 *       # image   → src(相对 deck 目录), fit: cover|contain|fill
 *       # table   → cols: [...], rows: [[...]], header: bool
 *       # chart   → chart: {type: bar|line|pie, data:{cols,rows}, series:[{name,x,y}] , colors:[...],
 *       #                    render: native|vector（默认 native = 原生可编辑图表 + 内嵌数据工作簿）,
 *       #                    legend: bool|top|bottom|left|right（默认 auto：多系列/饼图显示，单系列不显示）,
 *       #                    labels: bool（默认 auto：饼图显示百分比+分类名，其余不显示）,
 *       #                    axes: bool（默认 true；饼图忽略）}
 */
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import YAML from 'yaml'

const TEXT_STYLE_KEYS = ['fontSize', 'fontFamily', 'color', 'bold', 'italic', 'align', 'lineHeight', 'wrap', 'letterSpacing']
/** relationTolerance 页面级覆盖的合法键（与 relations.js 的 RELATION_DEFAULTS 对齐）。 */
const RELATION_TOLERANCE_KEYS = ['pad', 'tol', 'duplicateTol', 'badgeMaxRatio', 'overlapTol']
const ELEMENT_KEYS = {
  text: ['content'],
  shape: ['kind', 'fill', 'line'],
  line: ['points', 'arrow', 'line', 'attach'],
  image: ['src', 'fit'],
  table: ['cols', 'rows', 'header'],
  chart: ['chart'],
}
/**
 * 阶段 A（docs/08 §1）：**所有元素通用**的结构声明键。
 * 语义：`contains` 视觉容器 / `badgeOf` 徽章归属 / `roleReason` 角色覆盖理由。
 * 几何反验证在 `src/pptd/relations.js`（本文件只做类型与引用存在性等**结构**校验）。
 */
const STRUCT_KEYS = ['contains', 'badgeOf', 'roleReason']
/** attach 的边枚举：与 geometry 层的判定共用一份（relations.js），避免两处枚举漂移。 */
import { ATTACH_SIDES } from './relations.js'
import { materializeBlock } from './blocks.js'
import { measureText } from './layout.js'

/**
 * shape.kind 白名单（v0.9.1 候选 A：常见 prst 直通）。
 * 前 4 个为原始支持；其余为 OOXML prst 常见形状——kind 名 = OOXML prst 名（export 直通 / import 保留）。
 */
export const SHAPE_KINDS = [
  'rect', 'roundRect', 'ellipse', 'triangle', 'custGeom',       // 原始 + 自定义几何（v0.11 候选 C）
  'rightArrow', 'leftArrow', 'upArrow', 'downArrow', 'leftRightArrow', // 箭头
  'pentagon', 'hexagon', 'chevron', 'parallelogram', 'diamond', 'octagon', 'star5', // 多边形/星
  'notchedRightArrow', // 流程图常用（阶段 A 补齐：用户真实稿每页 4–8 个）
  'flowchartProcess', 'flowchartDecision', 'flowchartData', 'flowchartTerminator', // 流程图
]

/** custGeom 路径命令白名单（OOXML pathLst 全集子集）。 */
export const PATH_CMDS = new Set(['moveTo', 'lnTo', 'quadBezTo', 'cubicBezTo', 'arcTo', 'close'])

/** fill：'#hex' 或 '$themeRef'（实色）| {color, alpha?} | {type: 'gradient', stops: [{pos, color, alpha?}], angle?}（v0.11 候选 C）。 */
function validateFill(fill, path, errors) {
  if (typeof fill === 'string') {
    if (!/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(fill) && !fill.startsWith('$')) errors.push(`${path}: hex color、$themeRef 或渐变/alpha 对象（v0.11 支持线性渐变与透明度）`)
    return
  }
  if (typeof fill === 'number' || fill === null) {
    errors.push(`${path}: hex color、$themeRef 或 {color, alpha?} 渐变对象`)
    return
  }
  if (!fill || typeof fill !== 'object') { errors.push(`${path}: hex color 或渐变对象`); return }
  if (fill.type !== undefined && fill.type !== 'gradient') errors.push(`${path}.type: gradient（省略 = {color, alpha} 纯色形式）`)
  if (fill.color !== undefined && typeof fill.color !== 'string') errors.push(`${path}.color: hex color 或 $themeRef`)
  if (fill.alpha !== undefined && !(typeof fill.alpha === 'number' && fill.alpha >= 0 && fill.alpha <= 100)) errors.push(`${path}.alpha: number 0-100（透明度百分比，OOXML alpha val/1000）`)
  if (fill.type === 'gradient') {
    if (!Array.isArray(fill.stops) || fill.stops.length < 2) {
      errors.push(`${path}.stops: [{pos, color}] 至少 2 个（pos 0-100）`)
    } else {
      fill.stops.forEach((s, i) => {
        if (!s || typeof s.pos !== 'number' || s.pos < 0 || s.pos > 100) errors.push(`${path}.stops[${i}].pos: number 0-100`)
        if (typeof s.color !== 'string' || !/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(s.color)) errors.push(`${path}.stops[${i}].color: hex color`)
        if (s.alpha !== undefined && !(typeof s.alpha === 'number' && s.alpha >= 0 && s.alpha <= 100)) errors.push(`${path}.stops[${i}].alpha: number 0-100`)
      })
    }
    if (fill.angle !== undefined && !(typeof fill.angle === 'number' && Number.isFinite(fill.angle))) errors.push(`${path}.angle: number (degrees, OOXML lin@ang 顺时针)`)
  }
}

/** custGeom 路径校验（kind=custGeom 时）：path.commands 白名单 + 点数 + arcTo 字段。 */
function validatePath(el, path, errors) {
  if (el.kind !== 'custGeom') return
  const p = el.path
  if (!p || typeof p !== 'object') { errors.push(`${path}.path: required object（kind=custGeom：{w, h, commands}）`); return }
  if (p.w !== undefined && !(typeof p.w === 'number' && p.w > 0)) errors.push(`${path}.path.w: positive number（路径坐标空间宽）`)
  if (p.h !== undefined && !(typeof p.h === 'number' && p.h > 0)) errors.push(`${path}.path.h: positive number`)
  if (!Array.isArray(p.commands) || !p.commands.length) {
    errors.push(`${path}.path.commands: non-empty array（moveTo/lnTo/quadBezTo/cubicBezTo/arcTo/close）`)
    return
  }
  p.commands.forEach((c, i) => {
    const cp = `${path}.path.commands[${i}]`
    if (!c || typeof c.cmd !== 'string' || !PATH_CMDS.has(c.cmd)) { errors.push(`${cp}.cmd: ${[...PATH_CMDS].join('|')}`); return }
    const ptN = { moveTo: 1, lnTo: 1, quadBezTo: 2, cubicBezTo: 3 }[c.cmd]
    if (c.cmd === 'close') return
    if (c.cmd === 'arcTo') {
      for (const k of ['wR', 'hR', 'stAng', 'swAng']) {
        if (typeof c[k] !== 'number' || !Number.isFinite(c[k])) errors.push(`${cp}.${k}: number（OOXML 弧参数：角度单位 60000/度）`)
      }
      return
    }
    if (!Array.isArray(c.pts) || c.pts.length !== ptN || c.pts.some((pt) => !Array.isArray(pt) || pt.length !== 2 || pt.some((n) => typeof n !== 'number' && !Number.isFinite(n)))) {
      errors.push(`${cp}.pts: [[x,y]×${ptN}]（路径坐标空间整数）`)
    }
  })
}

export class PptError extends Error {
  constructor(messages) { super(messages.join('\n')); this.messages = messages }
}

/** M3：theme token 引用完整性（静默回退是真缺陷——缺失 $ref 渲染将出字面 $xxx/默认样式）。 */
function themeRefCheck(page, theme, file) {
  const errors = []
  const colors = Object.keys(theme.colors ?? {})
  const textStyles = Object.keys(theme.textStyles ?? {})
  const checkRef = (v, where) => {
    if (typeof v !== 'string' || !v.startsWith('$')) return
    const name = v.slice(1)
    if (!colors.includes(name)) errors.push(`[${file}] ${where}：颜色引用 $${name} 不在 theme.colors（渲染/导出将出现字面 $${name}）——加入 theme 或改用实色`)
  }
  const checkColor = (v, where) => { if (typeof v === 'string') checkRef(v, where) }
  // 背景：字符串 / {type:'solid', color} / {type:'image', color} / 渐变 stops。
  // 这里此前只查元素样式，page.background 的 $ref 解析失败会渲染成字面量而不报错。
  checkColor(page.background, 'background')
  if (page.background && typeof page.background === 'object') {
    checkColor(page.background.color, 'background.color')
    if (Array.isArray(page.background.stops)) {
      page.background.stops.forEach((s, i) => checkColor(s?.color, `background.stops[${i}].color`))
    }
  }
  for (const [k, s] of Object.entries(theme.textStyles ?? {})) {
    if (typeof s?.color === 'string') checkRef(s.color, `theme.textStyles.${k}.color`)
  }
  for (const el of page.elements ?? []) {
    const w = `elements.${el.elementId}`
    if (el.content?.color !== undefined) checkRef(el.content.color, `${w}.content.color`)
    if (typeof el.content?.style === 'string' && el.content.style.startsWith('$')) {
      const name = el.content.style.slice(1)
      if (!textStyles.includes(name)) errors.push(`[${file}] ${w}.content.style：样式引用 $${name} 不在 theme.textStyles（静默回退默认样式）`)
    }
    if (typeof el.fill === 'string') checkRef(el.fill, `${w}.fill`)
    else if (el.fill && typeof el.fill === 'object') {
      if (typeof el.fill.color === 'string') checkRef(el.fill.color, `${w}.fill.color`)
      for (const s of el.fill.stops ?? []) if (typeof s.color === 'string') checkRef(s.color, `${w}.fill.stops`)
    }
    if (el.line?.color !== undefined) checkRef(el.line.color, `${w}.line.color`)
    // 图表显式配色（resolveColor 未命中时会留下字面 $name，预览/导出颜色失真）。
    if (Array.isArray(el.chart?.colors)) {
      el.chart.colors.forEach((c, i) => checkColor(c, `${w}.chart.colors[${i}]`))
    }
  }
  return errors
}

/** 页面级 relationTolerance 覆盖：非负有限数值对象（docs/08）。 */
function validateRelationTolerance(rt, file, errors) {
  if (rt === undefined) return
  if (!rt || typeof rt !== 'object' || Array.isArray(rt)) {
    errors.push(`[${file}] relationTolerance: object {${RELATION_TOLERANCE_KEYS.join(', ')}}（非负有限数值）`)
    return
  }
  for (const k of RELATION_TOLERANCE_KEYS) {
    if (rt[k] !== undefined && !(typeof rt[k] === 'number' && Number.isFinite(rt[k]) && rt[k] >= 0)) {
      errors.push(`[${file}] relationTolerance.${k}: non-negative finite number`)
    }
  }
}

/** 结构校验：返回 PptError（含全部错误）或 null。 */
export function validateDeck(deck) {
  const errors = []
  if (!deck || typeof deck !== 'object') return fail('deck must be a YAML object')
  if (deck.version !== 1) errors.push(`deck.version must be 1 (got ${deck.version})`)
  if (deck.title !== undefined && typeof deck.title !== 'string') errors.push('deck.title must be a string')
  // 1.0.0 严谨性：空 pages 将静默产出 0 页 pptx（PowerPoint 打不开）——直接拦截
  if (!Array.isArray(deck.pages) || deck.pages.length === 0) {
    errors.push('deck.pages: at least 1 page reference（无页 deck 无法渲染/导出——请添加 pages: [pages/01.yaml, ...]）')
  }
  const size = normalizeSize(deck.size)
  if (!size) errors.push('deck.size must be {width,height} or [w,h] > 0')
  if (deck.theme) {
    if (deck.theme.colors) {
      for (const [k, v] of Object.entries(deck.theme.colors)) {
        if (typeof v !== 'string' || !/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(v)) errors.push(`theme.colors.${k}: expected hex color, got ${JSON.stringify(v)}`)
      }
    }
    if (deck.theme.textStyles) {
      for (const [k, v] of Object.entries(deck.theme.textStyles)) {
        if (!v || typeof v !== 'object') errors.push(`theme.textStyles.${k}: expected object`)
        else validateTextStyle(v, `theme.textStyles.${k}.`, errors)
      }
    }
    if (deck.theme.safeArea !== undefined && !validSafeArea(deck.theme.safeArea)) {
      errors.push('theme.safeArea: {top,bottom,left,right} numbers ≥ 0（背景模板非内容区安全边距；verify 视其外为出界）')
    }
    if (deck.theme.grid !== undefined) {
      const g = deck.theme.grid
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        errors.push('theme.grid: object {base: positive number}（8px 网格节奏；base 必须是正有限数）')
      } else if (g.base !== undefined && !(typeof g.base === 'number' && Number.isFinite(g.base) && g.base > 0)) {
        errors.push('theme.grid.base: positive finite number（网格基距，缺省 8）')
      }
    }
    if (deck.theme.minFontSize !== undefined && !(typeof deck.theme.minFontSize === 'number' && deck.theme.minFontSize > 0)) {
      errors.push('theme.minFontSize: positive number（字号下限，导出 auto-fit 不会缩到它以下）')
    }
    if (deck.theme.themeConformance !== undefined && !['strict', 'suggest', 'off'].includes(deck.theme.themeConformance)) {
      errors.push('theme.themeConformance: strict（默认，颜色出板=门禁）| suggest（仅建议）| off')
    }
  }
  // 双轨真相层 v0.9.0：referenceTemplate（模板参考元数据，非渲染字段；materializeTemplate 注入）
  if (deck.referenceTemplate !== undefined) {
    const rt = deck.referenceTemplate
    if (!rt || typeof rt !== 'object' || Array.isArray(rt)) errors.push('deck.referenceTemplate: object (id/name/source/previews/audit；模板双轨参考元数据)')
    else {
      if (rt.id !== undefined && typeof rt.id !== 'string') errors.push('deck.referenceTemplate.id: string')
      if (rt.name !== undefined && typeof rt.name !== 'string') errors.push('deck.referenceTemplate.name: string')
      if (rt.source !== undefined && typeof rt.source !== 'string') errors.push('deck.referenceTemplate.source: string（reference/template.pptx 路径）')
      if (rt.previews !== undefined && (!Array.isArray(rt.previews) || rt.previews.some((p) => typeof p !== 'string'))) errors.push('deck.referenceTemplate.previews: [string]（Office 真渲染参考页路径）')
      if (rt.audit !== undefined && !(typeof rt.audit === 'string' || (rt.audit && typeof rt.audit === 'object'))) errors.push('deck.referenceTemplate.audit: string（audit.yaml 路径）或 styleAudit 内联对象')
    }
  }
  // 参考双轨 v0.9.1：referenceSource（用户文件参考元数据；importPptx 注入——参考任务与模板同通道）
  if (deck.referenceSource !== undefined) {
    const rs = deck.referenceSource
    if (!rs || typeof rs !== 'object' || Array.isArray(rs)) errors.push('deck.referenceSource: object (name/source/previews；用户源文件参考元数据)')
    else {
      if (rs.name !== undefined && typeof rs.name !== 'string') errors.push('deck.referenceSource.name: string')
      if (rs.source !== undefined && typeof rs.source !== 'string') errors.push('deck.referenceSource.source: string（source.pptx 路径）')
      if (rs.previews !== undefined && (!Array.isArray(rs.previews) || rs.previews.some((p) => typeof p !== 'string'))) errors.push('deck.referenceSource.previews: [string]（Office 真渲染参考页路径）')
    }
  }
  // 手术模式 v0.10.0：surgicalMap（可选页映射 {模板页号: deck 页号}，1-based；缺省序号对齐）
  if (deck.surgicalMap !== undefined) {
    const sm = deck.surgicalMap
    if (!sm || typeof sm !== 'object' || Array.isArray(sm)) {
      errors.push('deck.surgicalMap: object {模板页号(1-based): deck 页号(1-based)}（手术模式页映射；缺省=序号对齐）')
    } else {
      for (const [k, v] of Object.entries(sm)) {
        if (!/^\d+$/.test(k)) errors.push(`deck.surgicalMap.${k}: key 必须是模板页号（正整数）`)
        if (!Number.isInteger(v) || v < 1) errors.push(`deck.surgicalMap.${k}: 值必须是 deck 页号（正整数，1-based）`)
      }
    }
  }
  const pages = Array.isArray(deck.pages) ? deck.pages : []
  if (pages.length === 0) errors.push('deck.pages: at least one page required')
  // deck.blocks：所有块定义（含页面未引用的坏块）都要过结构与元素 schema 校验。
  // 此前只在 resolveDeck 的使用处展开时才校验 ⇒ 未引用的坏块永久隐藏在 deck.yaml 里。
  if (deck.blocks !== undefined) {
    if (!deck.blocks || typeof deck.blocks !== 'object' || Array.isArray(deck.blocks)) {
      errors.push('deck.blocks: object（块名 → {elements, groups?}）')
    } else {
      for (const [name, block] of Object.entries(deck.blocks)) {
        const bp = `deck.blocks.${name}`
        if (!block || typeof block !== 'object' || Array.isArray(block)) { errors.push(`${bp}: object {elements, groups?}`); continue }
        if (block.elements !== undefined && !Array.isArray(block.elements)) { errors.push(`${bp}.elements: array`); continue }
        if (block.groups !== undefined && !Array.isArray(block.groups)) { errors.push(`${bp}.groups: array`); continue }
        // 注意：validatePage 是**返回** PptError（不 throw），这里必须接收返回值。
        const bperr = validatePage({ elements: Array.isArray(block.elements) ? block.elements : [], ...(Array.isArray(block.groups) && block.groups.length ? { groups: block.groups } : {}) }, bp)
        // 保持旧诊断路径兼容：页面对块的引用错误仍会出现在 [ref#blocks[i].<name>]；
        // 未引用坏块也能在 deck.blocks.<name> 被校验到，这里同时提示两种路径。
        if (bperr) errors.push(...bperr.messages.map((m) => `${m}（页面引用时的诊断路径：#blocks[i].<name>）`))
      }
    }
  }
  return errors.length ? fail(errors) : null
}

/** 校验一个页面对象（YAML 已解析）。 */
export function validatePage(page, file) {
  const errors = []
  if (!page || typeof page !== 'object') return fail(`[${file}] page must be a YAML object`)
  if (page.version !== undefined && page.version !== 1) errors.push(`[${file}] page.version must be 1`)
  // 1.3.0 校验缺口：这些字段过去会被静默忽略/强转，导出结果与源文件不一致却不报错。
  if (page.notes !== undefined && typeof page.notes !== 'string') errors.push(`[${file}] notes: string（讲稿文本；导出为备注页，非字符串会被静默忽略）`)
  if (page.pageType !== undefined && typeof page.pageType !== 'string') errors.push(`[${file}] pageType: string（cover|content|...）`)
  if (page.title !== undefined && typeof page.title !== 'string') errors.push(`[${file}] title: string（页面标题/报告显示名）`)
  validateRelationTolerance(page.relationTolerance, file, errors)
  const elements = Array.isArray(page.elements) ? page.elements : []
  const ids = new Set()
  // 声明引用的存在性统一**延后**校验：声明可能写在其引用的元素之前，边扫边查会误报。
  const deferredRefs = []
  elements.forEach((el, i) => {
    const path = `[${file}] elements[${i}]`
    if (!el || typeof el !== 'object') { errors.push(`${path}: expected object`); return }
    if (typeof el.elementId !== 'string') errors.push(`${path}.elementId: required string`)
    else if (ids.has(el.elementId)) errors.push(`${path}.elementId: duplicate "${el.elementId}"`)
    else ids.add(el.elementId)
    const type = el.elementType
    if (!(type in ELEMENT_KEYS)) errors.push(`${path}.elementType: unknown "${type}" (${Object.keys(ELEMENT_KEYS).join('/')})`)
    // bounds：line 可省略（由 points 的 AABB 自动推导）；其余元素必须提供
    if (type === 'line') {
      if (el.bounds !== undefined && !validBounds(el.bounds)) errors.push(`${path}.bounds: [x,y,w,h] numbers, w/h > 0（line 可省略，由 points 自动推导）`)
    } else if (!validBounds(el.bounds)) {
      errors.push(`${path}.bounds: [x,y,w,h] numbers, w/h > 0（line 除外——line 省略 bounds 时由 points 推导）`)
    }
    if (el.role !== undefined && !['background', 'content', 'decoration'].includes(el.role)) {
      errors.push(`${path}.role: background|content|decoration（层叠语义：背景/内容/装饰；decoration 完全豁免重叠报告）`)
    }
    // ── 阶段 A：结构声明字段（docs/08 §1）──
    // 类型/形状在这里查；引用存在性延后；几何反验证在 relations.js。
    if (el.roleReason !== undefined && (typeof el.roleReason !== 'string' || el.roleReason.trim() === '')) {
      errors.push(`${path}.roleReason: non-empty string（role 覆盖推断值时的理由；会进入门禁报告"声明复核"段）`)
    }
    if (el.contains !== undefined) {
      if (!Array.isArray(el.contains) || el.contains.length === 0 || el.contains.some((x) => typeof x !== 'string' || x === '')) {
        errors.push(`${path}.contains: non-empty array of element ids（视觉容器：声明"我包住这些元素"）`)
      } else {
        const dup = [...new Set(el.contains.filter((x, i, a) => a.indexOf(x) !== i))]
        if (dup.length) errors.push(`${path}.contains: 重复声明 ${dup.join('/')}`)
        for (const cid of el.contains) {
          if (cid === el.elementId) errors.push(`${path}.contains: 不能包含自己`)
          else deferredRefs.push({ path: `${path}.contains`, field: 'id', ref: cid })
        }
      }
    }
    if (el.badgeOf !== undefined) {
      if (typeof el.badgeOf !== 'string' || el.badgeOf === '') errors.push(`${path}.badgeOf: element id string（徽章/标签的归属对象）`)
      else if (el.badgeOf === el.elementId) errors.push(`${path}.badgeOf: 不能归属自己`)
      else deferredRefs.push({ path: `${path}.badgeOf`, field: 'id', ref: el.badgeOf })
    }
    if (el.attach !== undefined && type !== 'line') {
      errors.push(`${path}.attach: 只对 elementType: line 有效（把线段两端锚到元素边上）`)
    }
    if (type === 'text') {
      validateText(el, path, errors)
      // B1 修复（反馈二 ★）：元素级残留样式键 → 明确报错（此前静默忽略按默认 18pt 度量，
      // 造成"写法错误 → 146 条假错误"的误导排查）
      const topStyle = TEXT_STYLE_KEYS.filter((k) => el[k] !== undefined)
      if (topStyle.length) {
        errors.push(`${path}: 样式键 ${topStyle.join('/')} 写在元素级——样式必须写在 content 内部（content: {text: "...", fontSize: 14, color: "#000"}）；元素级样式会被静默忽略并按默认 18pt 度量`)
      }
    }
    if (type === 'shape') validateShape(el, path, errors)
    if (type === 'line') validateLine(el, path, errors, deferredRefs)
    if (type === 'image') {
      if (typeof el.src !== 'string') errors.push(`${path}.src: required string`)
      if (el.fit !== undefined && !['cover', 'contain', 'fill'].includes(el.fit)) errors.push(`${path}.fit: cover|contain|fill`)
    }
    if (type === 'table') validateTable(el, path, errors)
    if (type === 'chart') validateChart(el, path, errors)
  })
  // ── 阶段 A：延后校验的结构声明引用（顺序无关） ──
  for (const d of deferredRefs) {
    if (!ids.has(d.ref)) errors.push(`${d.path}: "${d.ref}" 不是本页元素 id（防呆：结构声明必须指向真实元素）`)
  }
  // ── 阶段 A：groups（逻辑组合，可嵌套）──
  // 这里做**结构**校验（类型/唯一性/存在性/唯一直接父组/无环）；
  // 几何反验证（包含、附着、徽章）在 src/pptd/relations.js。
  if (page.groups !== undefined) {
    if (!Array.isArray(page.groups)) {
      errors.push(`[${file}] groups: array of {id, label?, members: [元素或组 id]}（逻辑组合：剪枝/审阅/声明作用域）`)
    } else {
      const gids = new Set()
      page.groups.forEach((g, i) => {
        const gp = `[${file}] groups[${i}]`
        if (!g || typeof g !== 'object' || Array.isArray(g)) { errors.push(`${gp}: expected object {id, members}`); return }
        if (typeof g.id !== 'string' || g.id === '') errors.push(`${gp}.id: required non-empty string`)
        else if (gids.has(g.id)) errors.push(`${gp}.id: duplicate "${g.id}"`)
        else if (ids.has(g.id)) errors.push(`${gp}.id: "${g.id}" 与元素 id 同名（组与元素共用同一命名空间）`)
        else gids.add(g.id)
        if (g.label !== undefined && typeof g.label !== 'string') errors.push(`${gp}.label: string（人类可读用途，审阅输出里显示）`)
        if (!Array.isArray(g.members) || g.members.length === 0 || g.members.some((m) => typeof m !== 'string' || m === '')) {
          errors.push(`${gp}.members: non-empty array of element/group ids`)
        }
      })
      const parentOf = new Map()
      page.groups.forEach((g, i) => {
        if (!g || typeof g !== 'object' || typeof g.id !== 'string') return
        for (const m of Array.isArray(g.members) ? g.members : []) {
          if (typeof m !== 'string' || m === '') continue
          if (!ids.has(m) && !gids.has(m)) errors.push(`[${file}] groups[${i}].members: "${m}" 既不是元素也不是组 id`)
          else if (parentOf.has(m)) errors.push(`[${file}] groups[${i}].members: "${m}" 同时属于组 "${parentOf.get(m)}" 与 "${g.id}"（只允许一个直接父组）`)
          else parentOf.set(m, g.id)
        }
      })
      // 嵌套无环（DFS）
      const byId = new Map(page.groups.filter((g) => g && typeof g.id === 'string').map((g) => [g.id, g]))
      const state = new Map()
      const dfs = (id, stack) => {
        if (state.get(id) === 'done') return
        if (state.get(id) === 'visiting') { errors.push(`[${file}] groups: 嵌套成环 ${[...stack, id].join(' → ')}`); return }
        state.set(id, 'visiting')
        for (const m of byId.get(id)?.members ?? []) if (byId.has(m)) dfs(m, [...stack, id])
        state.set(id, 'done')
      }
      for (const id of [...byId.keys()].sort()) dfs(id, [])
    }
  }
  if (page.rowBounds !== undefined) errors.push(`[${file}] rowBounds: unsupported in v1`)
  if (page.expectedOverlaps !== undefined) {
    if (!Array.isArray(page.expectedOverlaps)) {
      errors.push(`[${file}] expectedOverlaps: array of {pair: [idA, idB]}（设计阶段声明的有意重叠，审阅与声明对照）`)
    } else {
      page.expectedOverlaps.forEach((po, i) => {
        if (!po || !Array.isArray(po.pair) || po.pair.length !== 2 || po.pair.some((x) => typeof x !== 'string')) {
          errors.push(`[${file}] expectedOverlaps[${i}]: {pair: [idA, idB]} with two element ids`)
        } else {
          // 1.0.0 严谨性：声明 id 存在性防呆（与 expectedOutOfSafeArea/contrastExempt 同款）——
          // 声明指向不存在的元素 = "以为声明了却仍报错"的静默失灵（疑似 typos 直接拦截）
          for (const idX of po.pair) {
            if (!ids.has(idX)) errors.push(`[${file}] expectedOverlaps[${i}]: "${idX}" 不是本页元素 id（防呆：声明必须指向真实元素）`)
          }
          // 阶段 A：reason 缺失只算**警告**（docs/08 §1.1：缺失 ⇒ 警告，不破坏既有 deck），类型错则当场报错
          if (po.reason !== undefined && (typeof po.reason !== 'string' || po.reason.trim() === '')) {
            errors.push(`[${file}] expectedOverlaps[${i}].reason: non-empty string（机器可读的设计理由；会进入门禁报告"声明复核"段）`)
          }
        }
      })
    }
  }
  if (page.source !== undefined && typeof page.source !== 'string') {
    errors.push(`[${file}] source: string（数据来源标注；ppt_crosscheck 核查表用）`)
  }
  if (page.overlapMode !== undefined && !['declared', 'lenient'].includes(page.overlapMode)) {
    errors.push(`[${file}] overlapMode: declared（默认，未声明重叠即报错）| lenient（未声明仅提示）`)
  }
  if (page.safeArea !== undefined && !validSafeArea(page.safeArea)) {
    errors.push(`[${file}] safeArea: {top,bottom,left,right} numbers ≥ 0（页面级覆盖主题安全区）`)
  }
  if (page.expectedOutOfSafeArea !== undefined) {
    // 出界分级声明制（C3 修订，v0.3.2）：有意落在模板页眉页脚带/安全区外的元素，逐元素手工声明；
    // id 必须存在于本页（防呆：声明无效当场报错，避免"以为声明了却仍报错"）
    if (!Array.isArray(page.expectedOutOfSafeArea)) {
      errors.push(`[${file}] expectedOutOfSafeArea: array of element ids（有意落在安全区外的元素；仅对"超安全区"级生效，超页面边界永远不可声明）`)
    } else {
      page.expectedOutOfSafeArea.forEach((idX, i) => {
        if (typeof idX !== 'string') errors.push(`[${file}] expectedOutOfSafeArea[${i}]: element id string`)
        else if (!ids.has(idX)) errors.push(`[${file}] expectedOutOfSafeArea[${i}]: "${idX}" 不是本页元素 id（防呆：声明必须指向真实元素）`)
      })
    }
  }
  if (page.contrastExempt !== undefined) {
    // P1-1：对比度豁免声明（已确认承载层深色但算法仍误报时使用；id 必须存在）
    if (!Array.isArray(page.contrastExempt)) {
      errors.push(`[${file}] contrastExempt: array of element ids（已确认对比度正常的文本元素；id 必须存在）`)
    } else {
      page.contrastExempt.forEach((idX, i) => {
        if (typeof idX !== 'string') errors.push(`[${file}] contrastExempt[${i}]: element id string`)
        else if (!ids.has(idX)) errors.push(`[${file}] contrastExempt[${i}]: "${idX}" 不是本页元素 id（防呆：豁免必须指向真实元素）`)
      })
    }
  }
  validateBackground(page.background, file, errors)
  return errors.length ? fail(errors) : null
}

/** 页面背景校验：'#hex' | '$themeRef' | {type: solid, color} | {type: image, src, fit?} */
function validateBackground(bg, file, errors) {
  if (bg === undefined || bg === null) return
  if (typeof bg === 'string') {
    if (!/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(bg) && !/^\$[A-Za-z0-9_]+$/.test(bg)) {
      errors.push(`[${file}] background: hex color string、$themeRef 或 {type: solid|image, ...}`)
    }
    return
  }
  if (typeof bg !== 'object') {
    errors.push(`[${file}] background: hex string 或 {type: solid, color} / {type: image, src}`)
    return
  }
  if (bg.type === 'solid') {
    if (typeof bg.color !== 'string' || !/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/.test(bg.color) && !/^\$[A-Za-z0-9_]+$/.test(bg.color)) errors.push(`[${file}] background.color: hex color`)
  } else if (bg.type === 'image') {
    if (typeof bg.src !== 'string') errors.push(`[${file}] background.src: string (相对 deck 根或 URL)`)
    if (bg.fit !== undefined && !['cover', 'contain', 'fill'].includes(bg.fit)) errors.push(`[${file}] background.fit: cover|contain|fill`)
  } else {
    errors.push(`[${file}] background.type: solid|image`)
  }
}

function validateText(el, path, errors) {
  const c = el.content ?? {}
  if (typeof c.text !== 'string') errors.push(`${path}.content.text: required string`)
  validateTextStyle(c, `${path}.content.`, errors)
}

function validateTextStyle(s, path, errors) {
  for (const k of TEXT_STYLE_KEYS) {
    const v = s[k]
    if (v === undefined) continue
    if (k === 'fontSize' && !(typeof v === 'number' && v > 0)) errors.push(`${path}${k}: positive number`)
    if (k === 'fontFamily' && typeof v !== 'string') errors.push(`${path}${k}: string`)
    if (k === 'color' && typeof v !== 'string') errors.push(`${path}${k}: color string ($ref or hex)`)
    if (k === 'bold' && typeof v !== 'boolean') errors.push(`${path}${k}: boolean`)
    if (k === 'italic' && typeof v !== 'boolean') errors.push(`${path}${k}: boolean`)
    if (k === 'align' && !['left', 'center', 'right'].includes(v)) errors.push(`${path}${k}: left|center|right`)
    if (k === 'lineHeight' && !(typeof v === 'number' && v > 0)) errors.push(`${path}${k}: positive number`)
    if (k === 'wrap' && typeof v !== 'boolean') errors.push(`${path}${k}: boolean`)
    if (k === 'letterSpacing' && !(typeof v === 'number' && Number.isFinite(v))) errors.push(`${path}${k}: finite number（px；负值收紧字距）`)
  }
}

function validateShape(el, path, errors) {
  if (!SHAPE_KINDS.includes(el.kind)) errors.push(`${path}.kind: ${SHAPE_KINDS.slice(0, 4).join('|')} 或常见 prst（${SHAPE_KINDS.slice(4).join('|')}）`)
  if (el.fill !== undefined) validateFill(el.fill, `${path}.fill`, errors)
  if (el.kind === 'custGeom') validatePath(el, path, errors)
  if (el.rotation !== undefined && !(typeof el.rotation === 'number' && Number.isFinite(el.rotation))) errors.push(`${path}.rotation: number (degrees)`)
  if (el.line) {
    if (typeof el.line.color !== 'string') errors.push(`${path}.line.color: string`)
    if (el.line.width !== undefined && !(typeof el.line.width === 'number' && el.line.width > 0)) errors.push(`${path}.line.width: positive number`)
    // 1.3.0：形状描边虚线此前只校验 line 元素、shape 的 line.dash 被静默丢弃 ⇒ 这里补齐枚举校验。
    if (el.line.dash !== undefined && !['solid', 'dash', 'dot', 'dashDot'].includes(el.line.dash)) {
      errors.push(`${path}.line.dash: solid|dash|dot|dashDot`)
    }
  }
}

function validateLine(el, path, errors, deferredRefs = []) {
  const pts = Array.isArray(el.points) ? el.points : null
  const ptsOk = pts !== null && pts.length >= 2
    && pts.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n)))
  const xyOk = typeof el.x1 === 'number' && typeof el.y1 === 'number' && typeof el.x2 === 'number' && typeof el.y2 === 'number'
  // 阶段 A：>2 点折线已支持（导出为 custGeom 开放路径，见 docs/08 §6）；非法点列仍显式报错
  if (el.points !== undefined && !ptsOk) {
    errors.push(`${path}.points: [[x,y],…] 至少 2 点、每点两个有限数字（>2 点为折线，阶段 A 起支持）`)
  } else if (el.points === undefined && !xyOk) {
    errors.push(`${path}.points: [[x,y],…] 至少 2 点，或 x1,y1,x2,y2 numbers`)
  }
  if (el.arrow !== undefined && !(typeof el.arrow === 'boolean' || el.arrow === 'end' || el.arrow === 'both')) {
    errors.push(`${path}.arrow: true|false|'end'|'both'（true 等价 'end'；'both' = 两端箭头）`)
  }
  if (el.line?.dash !== undefined && !['solid', 'dash', 'dot', 'dashDot'].includes(el.line.dash)) {
    errors.push(`${path}.line.dash: solid|dash|dot|dashDot`)
  }
  // ── attach：把两端锚到元素边上（导出时解析成坐标；几何反验证在 relations.js）──
  const a = el.attach
  if (a === undefined) return
  if (!a || typeof a !== 'object' || Array.isArray(a)) {
    errors.push(`${path}.attach: {from?: {ref, side}, to?: {ref, side}}（side: ${ATTACH_SIDES.join('|')}）`)
    return
  }
  for (const end of ['from', 'to']) {
    const spec = a[end]
    if (spec === undefined) continue
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { errors.push(`${path}.attach.${end}: {ref, side}`); continue }
    if (typeof spec.ref !== 'string' || spec.ref === '') errors.push(`${path}.attach.${end}.ref: element id string`)
    else deferredRefs.push({ path: `${path}.attach.${end}`, field: 'ref', ref: spec.ref })
    if (!ATTACH_SIDES.includes(spec.side)) errors.push(`${path}.attach.${end}.side: ${ATTACH_SIDES.join('|')}`)
  }
  if (a.from === undefined && a.to === undefined) errors.push(`${path}.attach: 至少给 from 或 to 之一`)
}

function validateTable(el, path, errors) {
  if (!Array.isArray(el.cols) || el.cols.length === 0) errors.push(`${path}.cols: non-empty array`)
  if (!Array.isArray(el.rows)) errors.push(`${path}.rows: array`)
  else el.rows.forEach((r, i) => { if (!Array.isArray(r)) errors.push(`${path}.rows[${i}]: array`) })
}

function validateChart(el, path, errors) {
  const c = el.chart
  if (!c || typeof c !== 'object') { errors.push(`${path}.chart: required object`); return }
  if (!['bar', 'line', 'pie'].includes(c.type)) errors.push(`${path}.chart.type: bar|line|pie`)
  const d = c.data
  if (!d || !Array.isArray(d.cols) || d.cols.length === 0) errors.push(`${path}.chart.data.cols: non-empty array`)
  if (!d || !Array.isArray(d.rows)) errors.push(`${path}.chart.data.rows: array`)
  if (c.series && !Array.isArray(c.series)) errors.push(`${path}.chart.series: array`)
  // 第三轮（chart 默认原生可编辑）：以下字段**全可选有默认**，旧 deck（不写 render）行为 = native。
  if (c.render !== undefined && !CHART_RENDER.includes(c.render)) {
    errors.push(`${path}.chart.render: ${CHART_RENDER.join('|')}（默认 native = PowerPoint 里可"编辑数据"的原生图表；vector = 矢量拼绘降级）`)
  }
  if (c.legend !== undefined && typeof c.legend !== 'boolean' && !CHART_LEGEND_POS.includes(c.legend)) {
    errors.push(`${path}.chart.legend: true|false|${CHART_LEGEND_POS.join('|')}（默认 auto：多系列与饼图显示图例，单系列不显示）`)
  }
  if (c.labels !== undefined && typeof c.labels !== 'boolean') {
    errors.push(`${path}.chart.labels: boolean（数据标签；默认 auto：饼图显示百分比+分类名，柱/线不显示）`)
  }
  if (c.axes !== undefined && typeof c.axes !== 'boolean') {
    errors.push(`${path}.chart.axes: boolean（坐标轴/网格线/刻度标签；默认 true；饼图忽略）`)
  }
  // 矢量降级不画图例/数据标签/坐标轴 ⇒ 显式要求这些字段时**报错**而不是静默忽略
  // （本仓库的既有纪律：B1 修复"元素级样式被静默忽略"就是同类问题）。
  if (c.render === 'vector') {
    for (const k of ['legend', 'labels', 'axes']) {
      if (c[k] !== undefined) errors.push(`${path}.chart.${k}: 仅 render=native（原生图表）生效；矢量拼绘不画图例/数据标签/坐标轴——请改用 render=native 或删掉 ${k}`)
    }
  }
}

/** 图表渲染通路（第三轮）：native = 原生 DrawingML 图表部件（默认）；vector = 旧的矢量拼绘降级。 */
export const CHART_RENDER = ['native', 'vector']
/** 图例位置（对应 OOXML legendPos t/b/l/r）。 */
export const CHART_LEGEND_POS = ['top', 'bottom', 'left', 'right']

/**
 * 图表可选字段的**默认值**（schema 层唯一真相；预览 svgCharts 与导出 export-pptx 都读它 ⇒ 三层同源）。
 * `legend`/`labels` 为 'auto' 时由 `resolveChart()`（svgCharts.js）按"实际系列数/图表类型"落地：
 *   · legend auto = 多系列或饼图 → 'bottom'，单系列 → false（单系列图例是噪音）
 *   · labels auto = 饼图 → true（百分比+分类名），柱/线 → false（每个数据点都标数字会糊成一团）
 * @param {object} chart
 * @returns {{render:'native'|'vector', legend:boolean|'top'|'bottom'|'left'|'right'|'auto', labels:boolean|'auto', axes:boolean}}
 */
export function chartOptions(chart) {
  const c = chart ?? {}
  return {
    render: CHART_RENDER.includes(c.render) ? c.render : 'native',
    legend: typeof c.legend === 'boolean' || CHART_LEGEND_POS.includes(c.legend) ? c.legend : 'auto',
    labels: typeof c.labels === 'boolean' ? c.labels : 'auto',
    axes: c.axes !== false,
  }
}

function validBounds(b) {
  return Array.isArray(b) && b.length === 4 && b.every((n) => typeof n === 'number' && Number.isFinite(n)) && b[2] > 0 && b[3] > 0
}

function validSafeArea(sa) {
  if (!sa || typeof sa !== 'object') return false
  return ['top', 'bottom', 'left', 'right'].every(
    (k) => sa[k] === undefined || (typeof sa[k] === 'number' && Number.isFinite(sa[k]) && sa[k] >= 0),
  )
}

function normalizeSize(size) {
  if (Array.isArray(size)) return size.length === 2 && size.every((n) => typeof n === 'number' && n > 0) ? { width: size[0], height: size[1] } : null
  if (size && typeof size === 'object' && size.width > 0 && size.height > 0) return { width: size.width, height: size.height }
  return null
}

function fail(messages) { return new PptError(Array.isArray(messages) ? messages : [messages]) }

/**
 * 读取并归一化一个 deck 项目：
 * 返回 { dir, deck, size, theme, colorOf, resolveColor, pages: [{ file, page, name, index }] }
 * 抛 PptError。
 */
export async function resolveDeck(dir) {
  const deckFile = join(dir, 'deck.yaml')
  if (!existsSync(deckFile)) throw fail(`deck.yaml not found under ${dir}`)
  let deck
  try {
    deck = YAML.parse(await readFile(deckFile, 'utf8')) ?? {}
  } catch (e) {
    // B2 修复（反馈二）：解析错误给出可行动提示（多对声明拆每对一行等）
    throw fail(`deck.yaml 解析失败：${String(e).slice(0, 200)}\n提示：常见笔误——expectedOverlaps 把多对声明写在同一行（- {pair: ...} - {pair: ...}），需拆为每对一行`) 
  }
  const err = validateDeck(deck)
  if (err) throw err
  const size = normalizeSize(deck.size) ?? { width: 960, height: 540 }
  const theme = deck.theme ?? {}
  const colors = theme.colors ?? {}
  const textStyles = theme.textStyles ?? {}
  const pages = []
  const blocksExpanded = new Map() // 阶段 D-②：记录每页展开了哪些块（供报告/自证）
  for (const ref of deck.pages) {
    const file = join(dir, ref)
    if (!existsSync(file)) throw fail(`page file missing: ${ref}`)
    let page
    try {
      page = YAML.parse(await readFile(file, 'utf8')) ?? {}
    } catch (e) {
      throw fail(`[${ref}] YAML 解析失败：${String(e).slice(0, 200)}\n提示：常见笔误——expectedOverlaps 把多对声明写在同一行，需拆为每对一行`)
    }
    // ── 阶段 D-②：`blocks`（组合作为可复用块）物化 —— copy 语义、按 at 平移、id 加前缀并重映射内部引用 ──
    // 1.3.0：先物化、后对**合并后的完整页**做 validatePage + themeRefCheck。
    // 旧顺序先校验原页 ⇒ expectedOverlaps/expectedOutOfSafeArea/contrastExempt/contains/badgeOf/attach
    // 无法引用块生成的 bk1_*；合并后也不再复验 ⇒ 页面已有 bk1_x 与块生成 id 冲突、块内 $missing
    // 颜色引用都静默通过。块内仍先单独校验一次以保留 `#blocks[i].name` 诊断路径。
    if (page && typeof page === 'object' && !Array.isArray(page) && page.blocks !== undefined) {
      if (!Array.isArray(page.blocks)) throw fail(`[${ref}] blocks: 数组（每项 {name, at?: [x, y]}）`)
      if (page.elements !== undefined && !Array.isArray(page.elements)) throw fail(`[${ref}] elements: array（块展开前发现非法 elements）`)
      if (page.groups !== undefined && !Array.isArray(page.groups)) throw fail(`[${ref}] groups: array（块展开前发现非法 groups）`)
      page.blocks.forEach((use, i) => {
        const name = use?.name
        if (typeof name !== 'string' || !name) throw fail(`[${ref}] blocks[${i}].name: 必填字符串（deck.blocks 里的块名）`)
        const block = deck.blocks?.[name]
        if (!block) throw fail(`[${ref}] blocks[${i}]: deck.blocks 里没有块 "${name}"（现有：${Object.keys(deck.blocks ?? {}).join(', ') || '无'}）`)
        const at = Array.isArray(use.at) ? use.at : [0, 0]
        if (!(at.length === 2 && at.every((n) => typeof n === 'number'))) throw fail(`[${ref}] blocks[${i}].at: [x, y] numbers`)
        const out = materializeBlock(block, { at, prefix: `bk${i + 1}_` })
        // 块内展开结果单独校验（含 groups 结构），错误信息带块名与来源页，便于定位。
        const blockPage = { elements: out.elements, ...(out.groups.length ? { groups: out.groups } : {}) }
        const blockTag = `${ref}#blocks[${i}].${name}`
        const berr = validatePage(blockPage, blockTag)
        if (berr) throw berr
        const bterr = themeRefCheck(blockPage, theme, blockTag)
        if (bterr.length) throw fail(bterr)
        page.elements = [...(page.elements ?? []), ...out.elements]
        if (out.groups.length) page.groups = [...(page.groups ?? []), ...out.groups]
        const doc = blocksExpanded.get(ref) ?? []
        doc.push({ name, at, elements: out.elements.length, groups: out.groups.length })
        blocksExpanded.set(ref, doc)
      })
    }
    const perr = validatePage(page, ref)
    if (perr) throw perr
    const terr = themeRefCheck(page, theme, ref)
    if (terr.length) throw fail(terr)
    // ── 阶段 B：`diagram` 物化（IR → 普通元素 + 结构关系）──
    // 展开在这里 ⇒ normalizePage / 预览 / 导出 / verify **全部零改动**，预览与成品天然同源（docs/12 §5）。
    // 没有 `diagram` 的页完全不进这段 ⇒ 既有工程逐字节不变。
    pages.push({ file: join(dir, ref), ref, page, name: (page.title ?? ref.replace(/\.yaml$/, '')).toString(), index: pages.length, blocks: blocksExpanded.get(ref) ?? [] })
  }
  const resolveColor = (v) => {
    if (typeof v !== 'string') {
      // v0.9.1：渐变对象（stops 内 $ref 一并解析）；v0.11：{color, alpha} 形式 color 的 $ref 解析
      if (v && typeof v === 'object' && v.type === 'gradient' && Array.isArray(v.stops)) {
        return { ...v, stops: v.stops.map((s) => ({ ...s, color: typeof s.color === 'string' && s.color.startsWith('$') ? (colors[s.color.slice(1)] ?? s.color) : s.color })) }
      }
      if (v && typeof v === 'object' && typeof v.color === 'string' && v.color.startsWith('$')) {
        return { ...v, color: colors[v.color.slice(1)] ?? v.color }
      }
      return v
    }
    if (v.startsWith('$')) return colors[v.slice(1)] ?? v
    return v
  }
  // 字号下限（2026-09-06 用户拍板）：仅当用户在 theme.minFontSize 显式给出时存在；
  // 未给出 → null（无强制下限——下限来源 = 用户指令，不是插件默认值）
  const minFontSize = typeof theme.minFontSize === 'number' && theme.minFontSize > 0 ? theme.minFontSize : null
  const safeAreaOf = (page) => {
    const t = theme.safeArea ?? {}
    const p = page.safeArea ?? {}
    const num = (v) => (typeof v === 'number' && v >= 0 ? v : 0)
    return {
      top: num(p.top ?? t.top),
      bottom: num(p.bottom ?? t.bottom),
      left: num(p.left ?? t.left),
      right: num(p.right ?? t.right),
    }
  }
  const resolveTextStyle = (obj) => {
    const merged = {}
    for (const k of TEXT_STYLE_KEYS) if (obj[k] !== undefined) merged[k] = obj[k]
    // 1.3.0：区分「显式写了 lineHeight」与「缺省 1.2」——导出只在显式时写 a:lnSpc，
    // 保证未写 lineHeight 的老工程导出 XML 逐字节不变（verify-primitives 字节门槛）。
    const lineHeightExplicit = merged.lineHeight !== undefined
    if (merged.fontSize === undefined) merged.fontSize = 18
    if (merged.lineHeight === undefined) merged.lineHeight = 1.2
    if (merged.wrap === undefined) merged.wrap = true
    if (lineHeightExplicit) merged.lineHeightExplicit = true
    if (merged.color !== undefined) merged.color = resolveColor(merged.color)
    return merged
  }
  const styleOf = (content) => {
    const ref = typeof content.style === 'string' && content.style.startsWith('$') ? textStyles[content.style.slice(1)] : {}
    const own = {}
    for (const k of TEXT_STYLE_KEYS) if (content[k] !== undefined) own[k] = content[k]
    return resolveTextStyle({ ...ref, ...own })
  }
  return {
    dir,
    deck,
    size,
    theme,
    colors,
    textStyles,
    minFontSize,
    safeAreaOf,
    resolveColor,
    resolveTextStyle,
    styleOf,
    pages,
    blocksExpanded,
  }
}
