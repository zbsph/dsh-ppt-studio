/**
 * 布局断言引擎（数字审阅核心）：输入 layout.json（renderDeck 或引擎快照），
 * 输出机器结果 + markdown 报告。
 *
 * 断言（v1）：
 *  - ERROR out-of-page    元素超出**页面边界**（永远不可声明，放映不可见）
 *  - ERROR out-of-safe-area 元素超出**安全区**但仍在页面内（声明制：expectedOutOfSafeArea 命中 → confirmed）
 *                          ——2026-09-18 起与 out-of-page 分码：两者处置完全不同（改布局 vs 补声明），
 *                            共用一个 code 会让消费方与模型都分不清要做什么
 *  - ERROR overlap        AABB 相交（容差 1px；排除 id 前缀同源组）
 *  - ERROR text-overflow  文本估算高度/宽度超出容器（wrap=false 时宽度计入）
 *  - ERROR table-overflow 表格单元格内容按列宽换行后超出表格高度（2026-09-18 新增：表格此前是内容门禁的盲区）
 *  - WARN  near-align     疑似未对齐：同缘差 ∈ (1, 6]px
 *  - WARN  hotspot        网格聚类密集区（单个网格 ≥ 5 个元素）
 *  - WARN  density        单页内容元素（text/table/chart）≥ 12（信息密度警示）
 *  - ERROR theme-conformance  元素颜色不在 theme.colors 且非中性灰（themeConformance: strict 默认 / suggest 降为 warning / off 跳过）
 *  - ERROR measured-overflow  M2 实测档：实测溢出而估算漏报（实测=终审）；估算也报 = warning
 *  - ERROR measured-unpaired  M2 实测档：两档页号契约不一致（缺 pageNo / 找不到对应页）——**契约破坏必须报错**，
 *                             不得静默跳过（静默返空与"真没问题"在输出上不可区分，2026-09-18 假绿灯事故的根因）
 */

// 阶段 A（docs/08 §5）：结构关系（推导 + 几何反验证）。注意方向是 verify → relations，不反向
// （relations.js 不依赖 verify），因此不存在循环依赖。
import { deriveRelations, checkDiagram, summaryLine, usesStructure } from './pptd/relations.js'
import { effectiveBoundsOf, obbIntersects, elementRotation } from './pptd/layout.js'
import { checkLineRules } from './pptd/line-rules.js'

const TOL = 1 // px
const rectObj = (b) => (Array.isArray(b) ? { x: b[0], y: b[1], w: b[2], h: b[3] } : b)

const NEUTRAL_GRAY_RE = /^#(?:[0-9a-fA-F]{6})$/ // 黑白灰中性色宽判：RGB 各分量近等
function isNeutral(color) {
  if (!color || typeof color !== 'string') return true
  const m = color.match(/^#([0-9a-fA-F]{6})$/)
  if (!m) return true
  const v = parseInt(m[1], 16)
  const r = (v >> 16) & 0xff
  const g = (v >> 8) & 0xff
  const b = v & 0xff
  if (Math.abs(r - g) <= 8 && Math.abs(g - b) <= 8 && Math.abs(r - b) <= 8) return true // 灰度/中性
  return false
}

/** 页面美学建议（severity: 'suggestion'，永不作为门禁；冲突断言不受影响）。 */
export function aestheticSuggestions(page, size, theme) {
  const out = []
  const els = page.elements ?? []
  const pw = size.width
  const ph = size.height
  if (els.length < 2) return out
  const themeColors = new Set(Object.values(theme?.colors ?? {}).filter(Boolean))
  const themeFontSizes = new Set(Object.values(theme?.textStyles ?? {}).map((s) => s?.fontSize).filter(Boolean))

  // 1. 元素集重心 vs 页面中心（防"下方留大空白"构图失衡）
  {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const el of els) {
      const eb = effectiveBoundsOf(el)
      minX = Math.min(minX, eb.x); minY = Math.min(minY, eb.y)
      maxX = Math.max(maxX, eb.x + eb.w); maxY = Math.max(maxY, eb.y + eb.h)
    }
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    const dx = Math.abs(cx - pw / 2) / pw
    const dy = Math.abs(cy - ph / 2) / ph
    if (dx > 0.08) out.push({ severity: 'suggestion', code: 'aesthetic-center', id: 'balance', message: `构图重心水平偏移 ${Math.round(dx * 100)}%（请检查左右留白/元素摆放）` })
    if (dy > 0.08) out.push({ severity: 'suggestion', code: 'aesthetic-center', id: 'balance', message: `构图重心垂直偏移 ${Math.round(dy * 100)}%（请检查上下留白/是否有空白带）` })
  }

  // 2. 外边界一致性（左右边距差）
  {
    const leftM = Math.min(...els.map((e) => effectiveBoundsOf(e).x))
    const rightM = Math.min(...els.map((e) => pw - (effectiveBoundsOf(e).x + effectiveBoundsOf(e).w)))
    if (Math.abs(leftM - rightM) > 20) {
      out.push({ severity: 'suggestion', code: 'aesthetic-margin', id: 'margin', message: `左右外边界不一致（左 ${Math.round(leftM)}px / 右 ${Math.round(rightM)}px），建议对齐` })
    }
  }

  // 3. 左缘列数（散落排版）
  {
    const xs = [...new Set(els.map((e) => Math.round(effectiveBoundsOf(e).x / 8) * 8))]
    if (xs.length > 5) out.push({ severity: 'suggestion', code: 'aesthetic-columns', id: 'columns', message: `左缘落在 ${xs.length} 个不同列位，建议收敛到 3-5 列网格` })
  }

  // 4. 同排相邻间距节奏（变异系数）
  {
    const gaps = []
    for (let i = 0; i < els.length; i++) {
      for (let j = i + 1; j < els.length; j++) {
        const a = effectiveBoundsOf(els[i]), b = effectiveBoundsOf(els[j])
        const vOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        if (vOverlap < Math.min(2, a.h * 0.3, b.h * 0.3)) continue
        const g = b.x - (a.x + a.w)
        if (g > 0 && g < 200) gaps.push(g)
      }
    }
    if (gaps.length >= 4) {
      const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length
      const vars = gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length
      const cv = Math.sqrt(vars) / (mean || 1)
      if (cv > 0.9) out.push({ severity: 'suggestion', code: 'aesthetic-rhythm', id: 'spacing', message: `同排间距节奏不统一（${gaps.length} 处间距变异系数 ${cv.toFixed(2)}），建议统一 8/16/24px 节奏` })
    }
  }

  // 5. 网格节奏（坐标/尺寸偏好 8px 基）
  {
    const base = theme?.grid?.base ?? 8
    const off = els.filter((e) => {
      const eb = effectiveBoundsOf(e)
      const vals = [eb.x, eb.y, eb.w, eb.h]
      return vals.some((v) => Math.abs(v % base) > 4)
    })
    if (off.length > Math.max(2, els.length * 0.3)) {
      out.push({ severity: 'suggestion', code: 'aesthetic-grid', id: 'grid', message: `${off.length}/${els.length} 个元素偏离 ${base}px 网格节奏（>4px），建议对齐到网格` })
    }
  }

  // 6. 字号层级 + 最小字号
  {
    const fsSet = new Set()
    for (const el of els) {
      if (el.kind === 'text' && el.style?.fontSize) fsSet.add(el.style.fontSize)
    }
    if (fsSet.size > 4) out.push({ severity: 'suggestion', code: 'aesthetic-fonts', id: 'hierarchy', message: `页面字号有 ${fsSet.size} 种（${[...fsSet].join('/')}），建议精简为 3-4 级层级` })
    const minFs = Math.min(...fsSet)
    if (minFs < 12) out.push({ severity: 'suggestion', code: 'aesthetic-fonts', id: 'minimum', message: `最小字号 ${minFs}pt 低于通读建议值 12pt——若用户给出下限按用户指令执行；未给则确认设计意图（建议级，非门禁）` })
    const stray = [...fsSet].filter((f) => !themeFontSizes.has(f))
    if (themeFontSizes.size > 0 && stray.length > 0) {
      out.push({ severity: 'suggestion', code: 'aesthetic-theme', id: 'fontStyle', message: `字号 ${stray.join('/')} 不在 theme.textStyles 中，建议纳入主题样式（页面内可能漂移）` })
    }
  }

  // 7. 主题颜色一致性
  {
    const stray = []
    let fromChart = false
    for (const el of els) {
      // 图表**显式**配色（2026-09-14）：此前 fillColorsOf/这里都不看 chart，
      // 导致"成品带主题外颜色"既无门禁也无提示。语义边界（刻意）：
      //   · 不写 colors → 用内置调色板（既有行为，不打扰、不新增噪声）；
      //   · 写了非主题色 → 作者主动选择，值得一条 [·] 建议。
      // 仍是**建议级**：把图表配色门禁化会给既有工程/模板凭空新增错误（= 让老用户变差），不做。
      // 注意：必须放在下面的 `continue` 之前——chart 没有 fill，会先被 continue 掉。
      if (el.kind === 'chart' && Array.isArray(el.colors)) {
        for (const cc of el.colors) {
          if (typeof cc !== 'string' || isNeutral(cc) || !themeColors || themeColors.size === 0) continue
          if (!themeColors.has(cc)) {
            fromChart = true
            if (!stray.includes(cc)) stray.push(cc)
          }
        }
      }
      const c = el.kind === 'text' ? el.style?.color : el.fill
      if (!c || typeof c !== 'string' || isNeutral(c)) continue
      if (themeColors && themeColors.size > 0 && !themeColors.has(c) && !stray.includes(c)) stray.push(c)
    }
    if (stray.length > 0) {
      out.push({ severity: 'suggestion', code: 'aesthetic-theme', id: 'color', message: `颜色 ${stray.join(' ')} 不在 theme.colors 中，建议改为主题色（风格统一）${fromChart ? '——含图表显式配色（chart.colors），可用 $ref 引用主题色' : ''}` })
    }
  }

  // 8. 文本信息密度 / 长句
  {
    for (const el of els) {
      if (el.kind !== 'text' || !el.text?.length) continue
      const text = el.text ?? ''
      if (text.length > 90) out.push({ severity: 'suggestion', code: 'aesthetic-text', id: el.id, message: `文本块 "${el.id}" 达 ${text.length} 字，建议拆点/精简（每块 ≤60 字更易读）` })
      const longest = text.split(/[。；！？\n]/).reduce((a, b) => (a.length >= b.length ? a : b), '')
      if (longest.length > 45) out.push({ severity: 'suggestion', code: 'aesthetic-text', id: el.id, message: `出现 ${longest.length} 字长句（"${longest.slice(0, 24)}…"），建议断句/分点表达` })
      const lineLong = text.split(/\n/).some((l) => l.replace(/\s/g, '').length > 34)
      if (lineLong) out.push({ severity: 'suggestion', code: 'aesthetic-text', id: el.id, message: `文本 "${el.id}" 存在单行超 34 字的长行，建议显式断行` })
    }
  }

  // 9. 孤独字/破句（D7 反馈）：自动换行 ≥2 行且末行估算宽 < 1.5×fontSize → 提示显式断行
  {
    const fs = (el) => el.style?.fontSize ?? 18
    for (const el of els) {
      if (el.kind !== 'text') continue
      const text = el.text ?? ''
      const m = el.metrics ?? {}
      const lines = m.lineWidths ?? []
      if (text.includes('\n') || lines.length < 2 || m.overflowY > 0) continue
      const last = lines[lines.length - 1]
      if (last < fs(el) * 1.5) {
        out.push({ severity: 'suggestion', code: 'aesthetic-text', id: el.id, message: `文本 "${el.id}" 自动换行后末行仅余 ${Math.round(last)}px（约 ${Math.round(last / fs(el))} 字），建议在语义断点显式断行避免孤字` })
      }
    }
  }

  // 10. 前景/背景对比度（D6 反馈，P1-1 修正）：文字 vs **最上层（z-order）承载色块**/页面实底
  {
    const contrastExempt = new Set(page.contrastExempt ?? []) // P1-1：已确认承载层深色，豁免对比度建议
    const bgColor = typeof page.background?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(page.background?.color)
      ? page.background.color : null
    for (const el of els) {
      if (el.kind !== 'text' || !el.text?.length) continue
      if (contrastExempt.has(el.id)) continue // P1-1：已确认承载层深色，豁免
      // 1.3.0：未显式写 color 的文本在预览/导出中按 #000000 落色；对比度建议同样按实际默认前景算，
      // 否则深底上的默认黑字永远不会被提示（仍是 suggestion，不进 ERROR）。
      const explicitFg = el.style?.color
      const fg = (typeof explicitFg === 'string' && /^#[0-9a-fA-F]{6}$/.test(explicitFg)) ? explicitFg : '#000000'
      const cx = el.bounds.x + el.bounds.w / 2
      const cy = el.bounds.y + el.bounds.h / 2
      // A8 修复（反馈二）：载体不再只认"字符串实色 + kind=shape"——渐变/alpha 对象与
      // 任意承载元素（非 text/line）都计入；渐变取最接近中心的 stop 做对比色，alpha<0.85 视为不承载
      let holder = null
      for (let k = els.length - 1; k >= 0; k--) {
        const other = els[k]
        if (other.kind === 'text' || other.kind === 'line') continue
        if (!contains(effectiveBoundsOf(other), { x: cx, y: cy, w: 1, h: 1 })) continue
        const c = carrierColorOf(other)
        if (c) { holder = c; break }
      }
      const base = holder ?? bgColor
      if (!base) continue
      const ratio = contrastRatio(fg, base)
      if (ratio !== null && ratio < 3) {
        const tone = ratio < 1.8 ? '极低（接近不可读）' : '偏低'
        out.push({ severity: 'suggestion', code: 'aesthetic-contrast', id: el.id, message: `文本 "${el.id}" 颜色 ${fg} 与${holder ? '承载形状（最上层实底）' : '页面背景'} ${base} 对比度 ${ratio.toFixed(2)}（${tone}），建议深字浅底或浅字深底（若已确认承载层深色，可加入本页 contrastExempt 豁免）` })
      }
    }
  }

  // 11. 自定义模板背景未配置安全区（D5 反馈）：背景图为模板（含 logo/页眉页脚带）时提示
  {
    if (page.background?.type === 'image' && !theme?.safeArea && !page.safeArea) {
      out.push({ severity: 'suggestion', code: 'aesthetic-safearea', id: 'safeArea', message: '页面使用图片背景（可能是带 logo/页眉页脚带的模板）：建议在 theme.safeArea（或本页 safeArea）配置非内容区边距，verify 会把安全区外的元素判为出界' })
    }
  }

  // 12. 相邻贴边清单（P2-4 反馈）：非重叠但间隙 < 4px（"安全相切"与"真重叠"分开提示）
  {
    const isContent = (e) => ['text', 'table', 'chart'].includes(e.kind)
    let n = 0
    for (let i = 0; i < els.length && n < 15; i++) {
      for (let j = i + 1; j < els.length && n < 15; j++) {
        const a = effectiveBoundsOf(els[i])
        const b = effectiveBoundsOf(els[j])
        if (els[i].kind === 'line' || els[j].kind === 'line') continue
        if (!isContent(els[i]) && !isContent(els[j])) continue // 纯形状贴边（芯片网格缝隙）常见合法，不报
        const vOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        const hOverlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const hGap = Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w)
        const vGap = Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h)
        if (vOverlap > TOL && hGap > TOL && hGap <= 4) {
          out.push({ severity: 'suggestion', code: 'aesthetic-spacing', id: `${els[i].id} × ${els[j].id}`, message: `相邻贴边："${els[i].id}" 与 "${els[j].id}" 水平间隙仅 ${Math.round(hGap)}px（建议 ≥8px 呼吸空间或确认有意）` })
          n++
        } else if (hOverlap > TOL && vGap > TOL && vGap <= 4) {
          out.push({ severity: 'suggestion', code: 'aesthetic-spacing', id: `${els[i].id} × ${els[j].id}`, message: `相邻贴边："${els[i].id}" 与 "${els[j].id}" 垂直间隙仅 ${Math.round(vGap)}px（建议 ≥8px 呼吸空间或确认有意）` })
          n++
        }
      }
    }
  }

  return out
}

export function analyzePage(page, size) {
  const findings = []
  const els = page.elements ?? []
  const pw = size.width
  const ph = size.height
  const sa = page.safeArea ?? null // {top,bottom,left,right}；安全区外视为出界
  const minX = sa?.left ?? 0
  const minY = sa?.top ?? 0
  const maxX = pw - (sa?.right ?? 0)
  const maxY = ph - (sa?.bottom ?? 0)
  const declaredBase = declaredClosure(page) // P0-2：声明闭包（嵌套承载相邻层声明 → 隔层自动通过）
  // ── 阶段 A（docs/08 §5）：结构关系 = 推导 + 几何反验证 ──
  // ① **有效**关系的豁免注入声明集（推导结果**不落盘**，每次现算）；
  // ② 声明不成立 ⇒ 点名错误；③ 已失效的声明降级为可见警告（"声明复核"段）；
  // ④ 图专属机械检查。以上**仅在"本页用了结构声明"时启用** ⇒ 没用新特性的页面行为与从前完全一致。
  const usedStructure = usesStructure(page)
  const rel = usedStructure ? deriveRelations(page, { tolerance: page.relationTolerance }) : { relations: [], exempt: [], invalid: [], errors: [], warnings: [], stats: { groups: 0, contains: 0, attach: 0, badge: 0, overlapDecl: 0, exempt: 0 } }
  const declared = new Set([...declaredBase, ...(usedStructure ? rel.exempt : [])])
  if (usedStructure) {
    for (const e of rel.errors) findings.push({ severity: 'error', code: e.code, message: e.detail })
    for (const w of rel.warnings ?? []) findings.push({ severity: 'warning', code: w.code, message: w.detail })
    for (const iv of rel.invalid) {
      if (iv.type !== 'overlapDecl') continue // 不成立的 contains/attach/badge 已进 rel.errors
      findings.push({ severity: 'warning', code: 'declared-stale', message: `预期重叠声明已失效：${iv.from} × ${iv.to}（两端当前并不相交，建议移除）` })
    }
    const dg = checkDiagram(page, { tolerance: page.relationTolerance })
    for (const e of dg.errors) {
      // 1.3.0：text-over-text 已由主重叠循环按 kind 独立判 error（即使 role 覆盖也不豁免）；
      // 这里跳过避免同一对重复计数。自证脚本仍直接断言 checkDiagram 本身。
      if (e.code === 'text-over-text') continue
      findings.push({ severity: 'error', code: e.code, message: e.detail })
    }
    for (const w of dg.warnings) findings.push({ severity: 'warning', code: w.code, message: w.detail })
    // attach 改写过手写坐标 ⇒ 必须可见（"attach 优先"可以，静默覆盖不行）
    for (const el of els) for (const n of (el.attachNotes ?? [])) findings.push({ severity: 'warning', code: 'attach-override', message: `${el.id}: ${n}` })
    // 结构关系豁免的对数（供报告"结构关系"行使用）
    findings.structureStats = { ...rel.stats, usedStructure: true }
  }
  // 折线绘制规则（阶段 A1，泛用性优先）：对**所有**页面生效（含手写自由发挥）——只警告，不改判定
  for (const w of checkLineRules(els)) findings.push({ severity: 'warning', code: w.code, message: w.message })
  const outOfSafe = new Set(page.expectedOutOfSafeArea ?? []) // 出界分级声明制（C3 修订）
  const lenient = page.overlapMode === 'lenient'
  const pairKey = (a, b) => [a, b].sort().join(' × ')
  // 1.3.0：缺 reason 的已声明对不再只藏在“设计声明复核”统计里——逐对发 warning（不进 error 门禁）。
  for (const d of (Array.isArray(page.expectedOverlaps) ? page.expectedOverlaps : [])) {
    if (!d || !Array.isArray(d.pair) || d.pair.length !== 2) continue
    if (typeof d.reason !== 'string' || d.reason.trim() === '') {
      const [a, b] = d.pair
      findings.push({
        severity: 'warning', code: 'declared-missing-reason', id: pairKey(a, b),
        message: `预期重叠声明缺 reason：${a} × ${b}——请补一句明确设计意图（如 色块衬底/图上标注/箭头跨越）；缺少说明的声明无法复核是否确为有意设计`,
      })
    }
  }

  for (const el of els) {
    // 1.3.0：出界/安全区用旋转后外接框（rotation=0 与原 bounds 完全相同，旧稿行为不变）。
    const b = effectiveBoundsOf(el)
    // 出界分级：超页面边界 = 永远 ERROR（不可声明）；超安全区（仍在页面内）= 声明制
    const outOfPage = b.x < -TOL || b.y < -TOL || b.x + b.w > pw + TOL || b.y + b.h > ph + TOL
    const outOfSafeArea = !outOfPage && sa && (b.x < minX - TOL || b.y < minY - TOL || b.x + b.w > maxX + TOL || b.y + b.h > maxY + TOL)
    if (outOfPage) {
      findings.push({
        severity: 'error', code: 'out-of-page', id: el.id,
        message: `元素 "${el.id}" 超出页面边界：${fmtRect(b)}（页面 ${pw}×${ph}）—— 超页面边界不可声明，请修正`,
        area: b,
      })
    } else if (outOfSafeArea) {
      if (outOfSafe.has(el.id)) {
        // 设计声明确认：有意落在模板页眉页脚带（✓ 预期出界）
        findings.push({
          severity: 'confirmed', code: 'expected-out-of-safe', id: el.id,
          message: `预期出界（安全区外，设计声明确认）："${el.id}"（安全区 ${fmtSa(sa)}）`,
          area: b,
        })
      } else {
        // 【2026-09-18 修】安全区出界有**自己的** code。此前它与"超页面边界"共用 `out-of-page`，
        // 于是"分级"这个设计概念在 code 维度上丢失：消费方（templates 的清理统计、按 code 的诊断/统计）
        // 无法区分"必须改布局、不可声明"与"补个 expectedOutOfSafeArea 声明就行"这两种完全不同的处置。
        //（两者 severity 都是 error，所以这是**诊断精度**问题，不是门禁强度问题——改动对既有工程零影响。）
        findings.push({
          severity: 'error', code: 'out-of-safe-area', id: el.id,
          message: `元素 "${el.id}" 超出页面安全区：${fmtRect(b)}（页面 ${pw}×${ph}，安全区 ${fmtSa(sa)}）—— 如属有意设计（logo/角标等），请将 "${el.id}" 加入本页 expectedOutOfSafeArea 后重验\n    P7 建议坐标：${safeAdvice(b, sa, pw, ph)}`,
          area: b,
        })
      }
    }
    // 溢出判定（wrap=true 只判垂直；wrap=false 判水平）
    // 【2026-09-18】表格并入此处：表格是 role:content 的内容元素，其单元格文字溢出此前**完全不受门禁**——
    //   快照里只有 cols/rows 的**长度**，而本判定只认 kind==='text' ⇒ "该严的地方没严"。
    //   现在 layout.js 按列宽换行给出表格的 overflowY（与正文同一保守度量），这里用**独立错误码**
    //   `table-overflow`（与 ⑥ 同一条理由：处置不同就该分码——表格的杠杆是行高/列宽/文案，不是文本框）。
    //   影响面已实测：仓库全部夹具 2 张表、0 张被判溢出（见 docs/03 本轮记录），故对既有工程零影响。
    if (el.kind === 'text' || el.kind === 'table') {
      const m = el.metrics ?? {}
      const isTable = el.kind === 'table'
      const wrap = isTable ? true : el.style?.wrap !== false
      const ox = m.overflowX ?? 0
      const oy = m.overflowY ?? 0
      if (wrap && oy > TOL) {
        if (isTable) {
          // 独立分支而非三元：错误码提取器（smoke §37.2/§37.7）是**文本启发式**，只认 `code: '字面量'`——
          // 写成 `code: a ? 'x' : 'y'` 会让两个码同时从守卫视野里消失（本轮实际踩到）。
          findings.push({
            severity: 'error', code: 'table-overflow', id: el.id,
            message: `表格 "${el.id}" 内容溢出 ${oy}px（按列宽估算内容高 ${Math.round(m.textH ?? 0)}px / 表格高 ${b.h}px，共 ${m.lines ?? 0} 行）——扩大表格高度或精简单元格文案`,
            area: b,
          })
        } else {
          findings.push({
            severity: 'error', code: 'text-overflow', id: el.id,
            message: `文本 "${el.id}" 垂直溢出 ${oy}px（估算高 ${Math.round(m.textH ?? 0)}px / 容器高 ${b.h}px）`,
            area: b,
          })
        }
      } else if (!wrap && (ox > TOL || oy > TOL)) {
        // 1.3.0：wrap=false 同时判水平与垂直（显式换行/多段文本可垂直溢出，旧实现只判水平 ⇒ 假绿）。
        const parts = []
        if (ox > TOL) parts.push(`水平溢出 ${ox}px（估算宽 ${Math.round(m.textW ?? 0)}px / 容器宽 ${b.w}px）`)
        if (oy > TOL) parts.push(`垂直溢出 ${oy}px（估算高 ${Math.round(m.textH ?? 0)}px / 容器高 ${b.h}px，共 ${m.lines ?? 1} 行）`)
        findings.push({
          severity: 'error', code: 'text-overflow', id: el.id,
          message: `文本 "${el.id}" ${parts.join('；')}（wrap=false）`,
          area: b,
        })
      }
    }
  }

  // overlap（层叠意图语义模型；按 z-order：数组序 = 绘制序，后者在上层）
  // - 内容面×内容面（text/table/chart 互压）→ ERROR（"元素区块冲突"真正要防的）
  // - 内容面×承载面（shape/image 作底板/图片上标注/图表内注释）→ warning（合法设计）
  // - 承载面×承载面（装饰叠加）→ warning
  // - line 参与（引线/箭头跨越图案）→ warning
  // - 显式 role（background/content/decoration）覆盖推断，且可完全豁免
  for (let i = 0; i < els.length; i++) {
    for (let j = i + 1; j < els.length; j++) {
      // 1.3.0：旋转 shape 用旋转后 AABB 做预筛/面积显示、用 OBB SAT 做真实重叠判定。
      // 两者 rotation=0 时与旧 AABB 完全等价（旧页零变化）。
      const a = effectiveBoundsOf(els[i])
      const b = effectiveBoundsOf(els[j])
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (ox > TOL && oy > TOL) {
        const rotI = elementRotation(els[i])
        const rotJ = elementRotation(els[j])
        if (!obbIntersects({ ...rectObj(els[i].bounds), rotation: rotI }, { ...rectObj(els[j].bounds), rotation: rotJ }, TOL)) continue
        // P6 修复（测试反馈 ★）：线元素按真实几何判定——AABB 相交 ≠ 线段相交
        // （手绘矢量战图/箭头的 AABB 假阳性曾产生约 30 对"模糊意图"声明）
        if (!realOverlapGeom(els[i], els[j])) continue
        const ki = els[i].kind
        const kj = els[j].kind
        const ri = roleOf(els[i])
        const rj = roleOf(els[j])
        const bothText = ki === 'text' && kj === 'text'
        // 1.3.0：text×text 互压永远 error（不可声明、不因显式 role 覆盖而豁免）；
        // 旧实现只靠 content×content 推断，显式 role: decoration/background 会漏检。
        if (!bothText && (ri === 'decoration' || rj === 'decoration')) continue // 显式声明装饰层：完全豁免（记录在元素 role 中）
        let severity = 'error'
        let code = 'overlap'
        let note = ''
        // 保持旧输出码兼容：普通 text×text 仍报 content-collision（既有 smoke/下游按此码计数）；
        // 仅当显式 role 覆盖使 content×content 不成立时，才由 text-over-text 接管（此前被无条件丢弃）。
        if (bothText && !(ri === 'content' && rj === 'content')) {
          severity = 'error'
          code = 'text-over-text'
          note = '—— 文本互压（内容互压不可声明豁免，请调整布局）'
        } else if (ki === 'line' || kj === 'line') {
          // R12：折线的**整体外接框**不是它的绘制区域——绕开盒子的路线，AABB 必然罩住那个盒子 ⇒ 误报
          //（实测：密集状态机里"上方绕行"的退货线 AABB 正好罩住 s3，报出 58.5×54 = 整框面积）。
          // 改为**逐段真实相交**：只有某一段确实穿过对方矩形**内部**才算重叠（贴边不算、绕行不算、穿过才算）。
          const lnEl = ki === 'line' ? els[i] : els[j]
          const otherEl = ki === 'line' ? els[j] : els[i]
          const unt = effectiveBoundsOf(otherEl)
          const rOther = unt && (Array.isArray(unt) ? { x: unt[0], y: unt[1], w: unt[2], h: unt[3] } : unt)
          const segHitsRect = (pts, r) => {
            if (!r || !Array.isArray(pts)) return true
            for (let k = 0; k + 1 < pts.length; k++) {
              const [ax1, ay1] = pts[k]
              const [ax2, ay2] = pts[k + 1]
              const x0 = Math.min(ax1, ax2); const x1 = Math.max(ax1, ax2)
              const y0 = Math.min(ay1, ay2); const y1 = Math.max(ay1, ay2)
              if (x1 > r.x + 0.5 && x0 < r.x + r.w - 0.5 && y1 > r.y + 0.5 && y0 < r.y + r.h - 0.5) return true
            }
            return false
          }
          if (!segHitsRect(lnEl.points, rOther)) continue
          severity = 'warning'
          note = '—— 连线/箭头跨越，视为引导或标注线'
        } else if (ri === 'content' && rj === 'content') {
          severity = 'error'
          code = 'content-collision'
          note = '—— 内容互压（文字/表格/图表相互遮挡），不可声明豁免，请调整布局'
        } else {
          severity = 'warning'
          note = '—— 层叠承载/装饰模式（底色块、图片标注等）'
        }
        // 设计意图对照：warning 类重叠逐对与 expectedOverlaps 比对
        if (severity === 'warning') {
          const key = pairKey(els[i].id, els[j].id)
          if (declared.has(key)) {
            findings.push({ severity: 'confirmed', code: 'expected-overlap', id: key, message: `预期重叠（设计声明确认）：${key}`, area: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), w: ox, h: oy } })
            continue
          }
          if (!lenient) {
            severity = 'error'
            code = 'unexpected-overlap'
            note = '—— 设计预期外重叠：请修正布局，或若该重叠是有意设计请将元素对加入页面 expectedOverlaps 后重验'
          } else {
            note += '（lenient 模式：未声明重叠仅提示，建议补声明或修正）'
          }
        }
        findings.push({
          severity, code, id: `${els[i].id} × ${els[j].id}`,
          message: `元素 "${els[i].id}" 与 "${els[j].id}" 重叠（交叠 ${ox}×${oy}px）${note}`,
          area: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), w: ox, h: oy },
        })
      }
    }
  }

  // near-align：左缘/右缘/中线两两差 ∈ (1,6]px（P1-2 修正：同区块才比 + 线元素豁免）
  for (const mode of ['x', 'xr', 'cx']) {
    const keys = els.map((el) => ({
      el, v: (() => { const eb = effectiveBoundsOf(el); return mode === 'x' ? eb.x : mode === 'xr' ? eb.x + eb.w : eb.x + eb.w / 2 })(),
    }))
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        if (keys[i].el.kind === 'line' || keys[j].el.kind === 'line') continue // 引线/箭头天然不对齐
        const a = effectiveBoundsOf(keys[i].el)
        const b = effectiveBoundsOf(keys[j].el)
        const vOverlap = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        // 同区块：垂直方向实质相邻（同排）；跨区块（不同行/上下分离）不比
        if (vOverlap < Math.min(12, Math.min(a.h, b.h) * 0.5)) continue
        const d = Math.abs(keys[i].v - keys[j].v)
        if (d > TOL && d <= 6) {
          // C3 降噪（反馈二）：文字在形体内（内边距 ≤6px）属设计常态——包含关系成对即视为有意内边距，不判"疑似未对齐"
          if (contains(a, b) || contains(b, a)) continue
          findings.push({
            severity: 'warning', code: 'near-align', id: `${keys[i].el.id} × ${keys[j].el.id}`,
            message: `疑似未对齐： "${keys[i].el.id}" 与 "${keys[j].el.id}" 的${mode === 'x' ? '左缘' : mode === 'xr' ? '右缘' : '中线'}差 ${Math.round(d * 10) / 10}px`,
            area: union(effectiveBoundsOf(keys[i].el), effectiveBoundsOf(keys[j].el)),
          })
        }
      }
    }
  }

  // hotspot：6×4 网格元素密度
  const COLS = 6
  const ROWS = 4
  const grid = new Map()
  for (const el of els) {
      const eb = effectiveBoundsOf(el)
      const cx = Math.min(COLS - 1, Math.floor((eb.x + eb.w / 2) / (pw / COLS)))
      const cy = Math.min(ROWS - 1, Math.floor((eb.y + eb.h / 2) / (ph / ROWS)))
    const k = `${cx},${cy}`
    grid.set(k, (grid.get(k) ?? 0) + 1)
  }
  for (const [k, count] of grid) {
    if (count >= 5) {
      const [cx, cy] = k.split(',').map(Number)
      const gx = cx * (pw / COLS)
      const gy = cy * (ph / ROWS)
      findings.push({
        severity: 'warning', code: 'hotspot', id: 'density',
        message: `密集区（${count} 个元素）位于网格 (${k})，建议重点审阅（线框/架构页常见，可按元素类型比例判断）`,
        area: { x: Math.round(gx), y: Math.round(gy), w: Math.round(pw / COLS), h: Math.round(ph / ROWS) },
      })
    }
  }
  // P2-5：density 分层——按内容元素（text/table/chart）计数，线框图/纯图形页不再误报
  const contentCount = els.filter((e) => ['text', 'table', 'chart'].includes(e.kind)).length
  if (contentCount >= 12) {
    findings.push({ severity: 'warning', code: 'density', id: 'page', message: `页面含 ${contentCount} 个内容元素（文本/表格/图表），信息密度可能过高`, area: { x: 0, y: 0, w: pw, h: ph } })
  }

  return findings
}

export function verifyDeck(layout) {
  const out = []
  const size = layout.size ?? { width: 960, height: 540 }
  const theme = layout.theme ?? null
  let total = 0
  // 结构化 findings（2026-09-26 新增，**纯增量**）：消费方（tools.js 的门禁计数、templates.js 的收纳报告）
  // 此前靠 `text.split('\n').filter(l => l.includes('[✗]'))` 与正则 `\[✗\] (\w+)` 反解文本 —— 后者会把
  // `out-of-page` 截成 `out`（`\w` 不含连字符），报告里的错误码直方图全是错的。这里把本就算出来的
  // errors/warns/suggestions 直接带出去，文本格式保持原样（`text` 对用户与旧断言零变化）。
  const allErrors = []
  const allWarns = []
  const allSuggestions = []
  for (const page of layout.pages ?? []) {
    const findings = analyzePage(page, size)
    const suggestions = theme ? aestheticSuggestions(page, size, theme) : []
    // 主题一致性（需求 4：统一模板生成基础样式保持的机器保证）——strict=颜色门禁 + 字号建议
    const conf = theme ? themeConformance(page, theme) : []
    findings.push(...conf)
    const confirmed = findings.filter((f) => f.severity === 'confirmed')
    const errors = findings.filter((f) => f.severity === 'error')
    const warns = findings.filter((f) => f.severity === 'warning')
    const at = { page: page.index + 1, pageName: page.name }
    allErrors.push(...errors.map((f) => ({ ...f, ...at })))
    allWarns.push(...warns.map((f) => ({ ...f, ...at })))
    allSuggestions.push(...suggestions.map((s) => ({ ...s, ...at })))
    total += findings.length + suggestions.length
    const confOverlap = confirmed.filter((f) => f.code === 'expected-overlap').length
    const confOut = confirmed.filter((f) => f.code === 'expected-out-of-safe').length
    const confirmNote = [confOverlap ? `${confOverlap} 预期重叠✓` : '', confOut ? `${confOut} 预期出界✓` : ''].filter(Boolean).join(' / ')
    out.push(`## 第 ${page.index + 1} 页（${page.name}） ｜ ${errors.length} 错误 / ${warns.length} 警告 / ${suggestions.length} 建议${confirmNote}`)
    if (findings.length === 0) out.push('  ✓ 核心断言无问题')
    if (Array.isArray(page.blocksExpanded) && page.blocksExpanded.length) {
      out.push(`  · 块展开：${page.blocksExpanded.map((b) => `${b.name}@(${(b.at ?? [0, 0]).join(',')}) 元素 ${b.elements ?? 0} / 组 ${b.groups ?? 0}`).join('；')}`)
    }
    for (const f of findings) {
      if (f.severity === 'confirmed') continue
      out.push(`  - [${f.severity === 'error' ? '✗' : '~'}] ${f.code}｜${f.message}`)
    }
    // ── 阶段 A 报告形态（docs/08 §5）：结构关系只计数；**声明复核段固定存在**（豁免必须可见）──
    if (findings.structureStats !== undefined) {
      const rel = deriveRelations(page, { tolerance: page.relationTolerance })
      out.push(`  · ${summaryLine(rel)}`)
      const decls = Array.isArray(page.expectedOverlaps) ? page.expectedOverlaps : []
      const noReason = decls.filter((d) => !d || typeof d.reason !== 'string' || d.reason.trim() === '').length
      const stale = rel.invalid.filter((iv) => iv.type === 'overlapDecl').length
      // "是否覆盖"必须按**推断**角色判（roleOf 返回的是生效角色，显式优先 ⇒ 直接比会永远相等）
      const inferred = (el) => (['text', 'table', 'chart'].includes(el.type ?? el.kind) ? 'content' : ((el.type === 'line' || el.kind === 'line') ? 'line' : 'background'))
      const overrides = (page.elements ?? []).filter((el) => el.role !== undefined && el.role !== inferred(el))
      const overNoReason = overrides.filter((el) => typeof el.roleReason !== 'string' || el.roleReason.trim() === '')
      const parts = []
      parts.push(decls.length ? `预期重叠声明 ${decls.length} 处${stale ? `（${stale} 处已失效）` : ''}${noReason ? `（${noReason} 处缺 reason）` : ''}` : '预期重叠声明 0 处')
      parts.push(overrides.length ? `role 覆盖 ${overrides.length} 处${overNoReason.length ? `（${overNoReason.length} 处缺 roleReason）` : ''}` : 'role 覆盖 0 处')
      parts.push(`自证：关系全部通过几何反验证${rel.invalid.filter((iv) => iv.type !== 'overlapDecl').length ? `（${rel.invalid.filter((iv) => iv.type !== 'overlapDecl').length} 处不成立已按冲突报）` : ''}`)
      out.push(`  · 设计声明复核：${parts.join('｜')}`)
    }
    // 1.3.0：缺 reason 的声明逐条列出（即使页面未使用其他结构声明也输出）。
    const declsAll = Array.isArray(page.expectedOverlaps) ? page.expectedOverlaps : []
    const missingReason = declsAll.filter((d) => d && Array.isArray(d.pair) && d.pair.length === 2 && (typeof d.reason !== 'string' || d.reason.trim() === ''))
    if (missingReason.length) {
      out.push(`  · 设计声明复核（缺 reason 明细）：${missingReason.map((d) => `${d.pair[0]} × ${d.pair[1]}`).join('；')}`)
    }
    for (const s of suggestions) {
      out.push(`  - [·] ${s.code}｜${s.message}`)
    }
  }
  return { text: out.join('\n'), total, size, errors: allErrors, warns: allWarns, suggestions: allSuggestions }
}

/**
 * 主题一致性断言（需求 4「统一模板生成基础样式保持」的机器保证；v0.5.0）：
 * - 元素颜色（text color / shape fill / line color）必须是 theme.colors 成员或中性灰阶；
 *   strict 模式 => ERROR（门禁）；suggest 模式 => warning；off => 跳过。
 * - 字号不在 theme.textStyles => [·] 建议（3-4 级字号阶梯的软约束）。
 * theme.themeConformance: 'strict' | 'suggest' | 'off'（缺省 strict；无 theme.colors 自动跳过）。
 */
/**
 * M2 文本实测档交叉（D3：实测=终审、估算=预检）。
 * @param layout 估算档（layout.json：pages[].pageNo 1 基 + elements[].metrics）
 * @param measured 实测档（preview/measured.json：pages[].pageNo 1 基 + elements[]）
 * **两档按 1 基 `pageNo` 配对**（`index` 只是各自文件的内部数组下标，两侧都是 0 基）——
 *   这是 2026-09-18 明文化的契约：此前按 `index` 配对，而两侧底基不同（0 基 vs 1 基）⇒ 永不配对。
 * 语义：实测报错（估算没报）= M2 核心捕获（error，估算漏报）；实测复现（估算也报）= warning 佐证；
 *       估算报错但实测通过 = warning（字体差异，人工确认）；行数差异 = suggestion（断行差异目检）。
 * 契约破坏（缺 pageNo / 找不到对应页）= error `measured-unpaired`，响亮报错而非静默跳过。
 */
export function measuredCrossCheck(layout, measured, opts = {}) {
  const out = []
  if (!measured) return out
  const unpaired = (page, message, id) => out.push({ severity: 'error', code: 'measured-unpaired', page: page ?? null, ...(id ? { id } : {}), message })
  // 1.3.0：新鲜度绑定——measured.json 必须带与当前 layout 相同的 inputsHash（layout.json 由 renderDeck 生成）。
  // 旧文件无 inputsHash / 改过 deck 后再测的旧结果都应重跑 ppt_measure；不再静默按 pageNo 交叉。
  const layoutHash = layout?.inputsHash
  const measuredHash = measured.inputsHash
  if (!layoutHash || !measuredHash || layoutHash !== measuredHash) {
    const why = !measuredHash
      ? 'measured.json 缺少 inputsHash（旧版产物）'
      : !layoutHash
        ? 'layout.json 缺少 inputsHash（旧版布局快照）'
        : `inputsHash 不一致（measured=${String(measuredHash).slice(0, 12)}… / layout=${String(layoutHash).slice(0, 12)}…）`
    unpaired(null, `实测档与 layout.json 未绑定同一 inputsHash：${why}——请重新运行 ppt_measure（必要时先 ppt_render）后再用 measured=true 复核`)
  }
  // 可选：只核对选中的页（pages= 局部审阅由调用方传入 1 基页号集合，未选中页的 measured 条目不误报）。
  const selRaw = opts.pageNos ?? opts.pages ?? null
  let sel = null
  if (selRaw) {
    if (typeof selRaw === 'string') {
      sel = new Set()
      for (const part of selRaw.split(',')) {
        const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim())
        if (!m) continue
        const a = Number(m[1]), b = Number(m[2] ?? m[1])
        for (let n = Math.min(a, b); n <= Math.max(a, b); n++) sel.add(n)
      }
    } else {
      sel = new Set(Array.from(selRaw).map(Number).filter(Number.isFinite))
    }
  }
  const allLayoutPages = (layout?.pages ?? []).map((p, i) => ({ ...p, pageNo: Number(p.pageNo ?? (p.index ?? i) + 1) }))
  const layoutPages = sel ? allLayoutPages.filter((p) => sel.has(Number(p.pageNo))) : allLayoutPages
  const layoutByNo = new Map(layoutPages.map((p) => [Number(p.pageNo), p]))
  const pagesBroken = !Array.isArray(measured.pages)
  if (pagesBroken) unpaired(null, 'measured.json 缺少 pages 数组（文件损坏或非实测产物）——请重新运行 ppt_measure')
  const mPages = pagesBroken ? [] : measured.pages
  const measuredByNo = new Map()
  let sawMissingPageNo = false
  for (const mp of mPages) {
    if (mp == null || typeof mp !== 'object') continue
    if (mp.pageNo == null) {
      sawMissingPageNo = true
      unpaired(mp.index != null ? Number(mp.index) + 1 : null,
        `实测档第 ${(mp.index ?? 0) + 1} 个条目缺 pageNo：preview/measured.json 是旧版产物，与 layout.json 的页号契约不一致——请重新运行 ppt_measure 后再用 measured=true 复核`)
      continue
    }
    const no = Number(mp.pageNo)
    if (sel && !sel.has(no)) continue
    if (measuredByNo.has(no)) {
      unpaired(no, `实测档 pageNo=${no} 出现重复条目（两档页号契约不一致）——请重新运行 ppt_measure 后复核`)
      continue
    }
    measuredByNo.set(no, mp)
  }
  // 双向页契约：选中 layout 页缺测 = error；measured 有页而 layout 没有 = error（旧版/增删页）。
  // 若 measured 自身已缺 pageNo（整份契约已坏）则不再对每页叠加缺测报错，避免同一根因刷屏。
  for (const lp of layoutPages) {
    if (sawMissingPageNo || pagesBroken) break
    const no = Number(lp.pageNo)
    if (!measuredByNo.has(no)) {
      unpaired(no, `布局第 ${no} 页${lp.name ? `（${lp.name}）` : ''}在 measured.json 中缺测（页面测量失败或未被采集）——请重新运行 ppt_measure 后复核`)
    }
  }
  for (const [no, mp] of measuredByNo) {
    if (!layoutByNo.has(no)) {
      unpaired(no, `实测档 pageNo=${no} 在 layout.json 里找不到对应页（两档页号契约不一致）——常见于 ppt_measure 之后又增删过页面；请重新运行 ppt_render 与 ppt_measure 后复核`)
    }
  }
  // 元素级配对 + 既有三态/几何对照；所有 finding 带 page（1 基）。
  for (const lp of layoutPages) {
    const no = Number(lp.pageNo)
    const mp = measuredByNo.get(no)
    if (!mp) continue
    const est = new Map((lp.elements ?? []).map((e) => [e.id, e]))
    const mea = new Map((mp.elements ?? []).map((e) => [e.id, e]))
    for (const id of est.keys()) {
      if (!mea.has(id)) unpaired(no, `布局元素 "${id}"（第 ${no} 页）在 measured.json 中没有实测记录（旧版实测/元素漏测/页面已改）——请重新运行 ppt_measure 后复核`, id)
    }
    for (const id of mea.keys()) {
      if (!est.has(id)) unpaired(no, `实测元素 "${id}"（第 ${no} 页）在 layout.json 中不存在（两档元素契约不一致）——请重新运行 ppt_render 与 ppt_measure 后复核`, id)
    }
    for (const el of mp.elements ?? []) {
      const snap = est.get(el.id)
      if (!snap) continue
      if (snap.kind === 'text') {
        const estOv = Number(snap.metrics?.overflowY ?? 0)
        const meaOv = Number(el.overflowY ?? 0)
        if (meaOv > 1 && estOv <= 1) {
          out.push({ severity: 'error', code: 'measured-overflow', page: no, id: el.id,
            message: `文本 "${el.id}" 实测溢出（实测 ${meaOv.toFixed(1)}px / 估算 ${estOv.toFixed(1)}px——估算漏报，M2 捕获）：扩大容器或精简文案` })
        } else if (meaOv > 1 && estOv > 1) {
          out.push({ severity: 'warning', code: 'measured-overflow', page: no, id: el.id,
            message: `文本 "${el.id}" 实测复现溢出（实测 ${meaOv.toFixed(1)}px / 估算 ${estOv.toFixed(1)}px）：按上方 error 修正` })
        } else if (estOv > 1 && meaOv <= 1) {
          out.push({ severity: 'warning', code: 'measured-relief', page: no, id: el.id,
            message: `文本 "${el.id}" 估算报溢出但实测通过（${estOv.toFixed(1)}px / ${meaOv.toFixed(1)}px）——字体渲染差异，人工确认后可忽略估算提示` })
        }
        const estLines = Number(snap.metrics?.lines ?? 0)
        const meaLines = Number(el.lines ?? 0)
        if (estLines > 0 && meaLines > estLines + 1) {
          out.push({ severity: 'suggestion', code: 'measured-lines', page: no, id: el.id,
            message: `文本 "${el.id}" 实测 ${meaLines} 行 vs 估算 ${estLines} 行（差 ${meaLines - estLines} 行）——断行差异，重点目检` })
        }
      } else {
        // 非文本几何对照（建议级）；rotation 元素跳过（旋转后 AABB 位移是真实物理，非漂移）
        if (snap.rotation) continue
        const sx = Number(snap.bounds?.x ?? 0)
        const sy = Number(snap.bounds?.y ?? 0)
        const d = Math.hypot(sx - Number(el.x), sy - Number(el.y))
        if (d > 2) {
          out.push({ severity: 'suggestion', code: 'measured-geometry', page: no, id: el.id,
            message: `元素 "${el.id}" 实测位置 (${Math.round(el.x)},${Math.round(el.y)}) vs 声明 (${Math.round(sx)},${Math.round(sy)})——漂移 ${Math.round(d)}px` })
        }
      }
    }
  }
  return out
}

export function themeConformance(page, theme) {
  const out = []
  const colors = new Set(Object.values(theme?.colors ?? {}).filter((c) => typeof c === 'string').map((c) => c.toUpperCase()))
  if (!colors.size) return out
  const mode = theme.themeConformance ?? 'strict'
  if (mode === 'off') return out
  const fsSet = new Set(Object.values(theme?.textStyles ?? {}).map((s) => s?.fontSize).filter(Boolean))
  const strayFont = new Map() // fontSize -> [ids]（v0.14.6 降噪：逐元素建议在 >3 处时聚合）
  for (const el of page.elements ?? []) {
    // v0.9.1：fill 为渐变对象时逐个 stop 颜色校验（不再逃过主题色门禁）
    const cs = fillColorsOf(el)
    for (const c of cs) {
      if (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) && !colors.has(c.toUpperCase()) && !isNeutral(c)) {
        out.push({
          severity: mode === 'strict' ? 'error' : 'warning',
          code: 'theme-conformance', id: el.id,
          message: `元素 "${el.id}" 颜色 ${c} 不在主题色板（theme.colors）中，请改用主题色或中性色（模板一致性）`,
        })
      }
    }
    if (el.kind === 'text' && el.style?.fontSize && fsSet.size && !fsSet.has(el.style.fontSize)) {
      if (!strayFont.has(el.style.fontSize)) strayFont.set(el.style.fontSize, [])
      strayFont.get(el.style.fontSize).push(el.id)
    }
  }
  if (strayFont.size) {
    const total = [...strayFont.values()].reduce((n, ids) => n + ids.length, 0)
    const sizes = [...strayFont.keys()].sort((a, b) => a - b)
    if (total > 3) {
      // 降噪（反馈 F）：字号建议 >3 处 → 聚合为一条（列出档位与处数），避免淹没门禁级条目
      out.push({ severity: 'suggestion', code: 'aesthetic-theme', id: 'fontStyle',
        message: `字号 ${sizes.join('/')}pt 不在 theme.textStyles 中（本页 ${total} 处文本），建议将已用档位纳入主题样式（页面内可能漂移）` })
    } else {
      for (const [fs, ids] of strayFont) {
        out.push({ severity: 'suggestion', code: 'aesthetic-theme', id: ids[0], message: `字号 ${fs}pt 不在 theme.textStyles 中，建议纳入主题样式（页面内可能漂移）` })
      }
    }
  }
  return out
}

/** 颜色集合（v0.9.1/0.11）：文本色 / 形状 fill（渐变 → stops 颜色；{color, alpha} → color / line 色）。 */
function fillColorsOf(el) {
  if (el.kind === 'text') return [el.style?.color].filter(Boolean)
  if (el.kind === 'shape') {
    const f = el.fill
    if (typeof f === 'string') return [f]
    if (f && Array.isArray(f.stops)) return f.stops.map((s) => s.color).filter(Boolean)
    if (f && f.color) return [f.color]
    return []
  }
  if (el.kind === 'line') return [el.line?.color].filter(Boolean)
  return []
}

/**
 * A8 修复（反馈二）：承载面颜色提取——统一三种 fill 形态：
 * 字符串 hex → 本身；{color, alpha} → alpha≥0.85 才算承载（半透明回退背景）；渐变 → 取最接近中心的 stop。
 * 返回 hex 字符串或 null（不承载）。
 */
function carrierColorOf(el) {
  const f = el.fill
  if (typeof f === 'string' && /^#[0-9a-fA-F]{6}$/.test(f)) return f
  if (f && typeof f === 'object') {
    if (typeof f.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(f.color) && (f.alpha ?? 1) >= 0.85) return f.color
    if (f.type === 'gradient' && Array.isArray(f.stops) && f.stops.length) {
      const poss = f.stops.map((s) => Number(s.pos ?? 0))
      const mid = Math.max(...poss) > 1 ? 50 : 0.5 // 渐变 pos：百分比（0-100）或 0-1
      let best = null
      let bestD = Infinity
      for (const s of f.stops) {
        const d = Math.abs(Number(s.pos ?? 0) - mid)
        if (d < bestD) { bestD = d; best = s }
      }
      if (best && typeof best.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(best.color) && (best.alpha ?? 1) >= 0.85) return best.color
    }
  }
  return null
}

function fmtRect(b) { return `[${Math.round(b.x)}, ${Math.round(b.y)}, ${Math.round(b.w)}, ${Math.round(b.h)}]` }

function fmtSa(sa) {
  return `上${sa.top ?? 0} 下${sa.bottom ?? 0} 左${sa.left ?? 0} 右${sa.right ?? 0}`
}

/** P7（测试反馈）：给出"一步到位"的合格区间建议，省一圈试错。 */
function safeAdvice(b, sa, pw, ph) {
  const sx0 = sa.left ?? 0, sx1 = pw - (sa.right ?? 0)
  const sy0 = sa.top ?? 0, sy1 = ph - (sa.bottom ?? 0)
  const xs = []
  const ys = []
  if (b.x < sx0) xs.push(`x ≥ ${Math.floor(sx0)}`)
  if (b.x + b.w > sx1) xs.push(`x ≤ ${Math.floor(sx1 - b.w)}`)
  if (b.y < sy0) ys.push(`y ≥ ${Math.floor(sy0)}`)
  if (b.y + b.h > sy1) ys.push(`y ≤ ${Math.floor(sy1 - b.h)}`)
  const parts = []
  if (xs.length) parts.push('x：' + xs.join(' 且 '))
  if (ys.length) parts.push('y：' + ys.join(' 且 '))
  return parts.length ? parts.join('；') + `（当前尺寸 ${Math.round(b.w)}×${Math.round(b.h)}pt 不变）` : '（边界内）'
}

/**
 * 一键声明数据源（反馈 D2 ★★）：收集页面上所有"警告级未声明重叠对"——
 * 承载/装饰模式（shape×text、image×text、line×任意），不含内容互压（content-collision
 * 不可声明）、不含 decoration（已豁免）、不含已声明对。返回 [[idA, idB], ...]。
 */
export function collectDeclarable(page, size) {
  const out = []
  const els = page.elements ?? []
  const declared = declaredClosure(page) // P0-2：闭包后已覆盖的隔层对不再建议
  for (let i = 0; i < els.length; i++) {
    for (let j = i + 1; j < els.length; j++) {
      const a = effectiveBoundsOf(els[i])
      const b = effectiveBoundsOf(els[j])
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (ox <= TOL || oy <= TOL) continue
      if (!obbIntersects({ ...rectObj(els[i].bounds), rotation: elementRotation(els[i]) }, { ...rectObj(els[j].bounds), rotation: elementRotation(els[j]) }, TOL)) continue
      if (!realOverlapGeom(els[i], els[j])) continue // P6：线元素 AABB 假阳性不进声明
      const ri = roleOf(els[i])
      const rj = roleOf(els[j])
      if (els[i].kind === 'text' && els[j].kind === 'text') continue // text×text 永远 error，不可声明
      if (ri === 'decoration' || rj === 'decoration') continue // 已完全豁免，无需声明
      if (ri === 'content' && rj === 'content') continue // 内容互压：不可声明豁免
      const key = pairKeyOf(els[i].id, els[j].id)
      if (declared.has(key)) continue
      out.push([els[i].id, els[j].id])
    }
  }
  return out
}

function pairKeyOf(a, b) { return [a, b].sort().join(' × ') }

/** WCAG 相对亮度（支持 #rrggbb；其余返回 null）。 */
function relLum(hex) {
  const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex ?? ''))
  if (!m) return null
  const v = parseInt(m[1], 16)
  const conv = (c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * conv((v >> 16) & 0xff) + 0.7152 * conv((v >> 8) & 0xff) + 0.0722 * conv(v & 0xff)
}

function contrastRatio(a, b) {
  const la = relLum(a)
  const lb = relLum(b)
  if (la === null || lb === null) return null
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return (hi + 0.05) / (lo + 0.05)
}

function contains(outer, inner) {
  const T = 1
  return inner.x >= outer.x - T && inner.y >= outer.y - T
    && inner.x + inner.w <= outer.x + outer.w + T && inner.y + inner.h <= outer.y + outer.h + T
}

/** 线段 vs 矩形真实相交（Liang-Barsky 裁剪，pad = 线宽/2 + 容差）。 */
function segRectHit(p1, p2, rect, pad = 1) {
  const x0 = rect.x - pad, y0 = rect.y - pad, x1 = rect.x + rect.w + pad, y1 = rect.y + rect.h + pad
  const dx = p2[0] - p1[0], dy = p2[1] - p1[1]
  let t0 = 0, t1 = 1
  const p = [-dx, dx, -dy, dy]
  const q = [p1[0] - x0, x1 - p1[0], p1[1] - y0, y1 - p1[1]]
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return false }
    else {
      const t = q[i] / p[i]
      if (p[i] < 0) { if (t > t1) return false; if (t > t0) t0 = t }
      else { if (t < t0) return false; if (t < t1) t1 = t }
    }
  }
  return true
}

/** 线段互交（跨立测试：异号 = 相交）。 */
function segsHit(a1, a2, b1, b2) {
  const cross = (ox, oy, px, py) => ox * py - oy * px
  const d1 = cross(b2[0] - b1[0], b2[1] - b1[1], a1[0] - b1[0], a1[1] - b1[1])
  const d2 = cross(b2[0] - b1[0], b2[1] - b1[1], a2[0] - b1[0], a2[1] - b1[1])
  const d3 = cross(a2[0] - a1[0], a2[1] - a1[1], b1[0] - a1[0], b1[1] - a1[1])
  const d4 = cross(a2[0] - a1[0], a2[1] - a1[1], b2[0] - a1[0], b2[1] - a1[1])
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))
}

/**
 * P6 修复（测试反馈 ★）：元素对真实重叠判定——线元素用线段真实几何（线段×矩形 / 线段×线段），
 * 非线元素沿用 AABB。返回 false = AABB 假阳性（不报重叠、不进声明、不进 collectDeclarable）。
 */
function realOverlapGeom(a, b) {
  const isLine = (e) => e.kind === 'line' && Array.isArray(e.points) && e.points.length >= 2
  if (isLine(a) && isLine(b)) return segsHit(a.points[0], a.points[1], b.points[0], b.points[1])
  if (isLine(a)) return segRectHit(a.points[0], a.points[1], effectiveBoundsOf(b), (a.line?.width ?? 1) / 2 + 1)
  if (isLine(b)) return segRectHit(b.points[0], b.points[1], effectiveBoundsOf(a), (b.line?.width ?? 1) / 2 + 1)
  return true
}

/** 设计声明集合：expectedOverlaps: [{pair: [idA, idB]}] → Set("A × B" 排序键)。 */
function buildDeclaredSet(list) {
  const set = new Set()
  for (const po of list ?? []) {
    if (po && Array.isArray(po.pair) && po.pair.length === 2) {
      set.add([po.pair[0], po.pair[1]].sort().join(' × '))
    }
  }
  return set
}

/**
 * 声明闭包（P0-2 反馈 ★★）：嵌套承载只需声明**相邻层**（如 card×inBox、inBox×inText），
 * 隔层组合（card×inText）由"包含关系传递"自动通过——声明 (a,b)（b 在 a 内）且 c 在 b 内
 * ⇒ (a,c) 视为已声明（迭代至不动点）。语义：承载沿嵌套链传递，避免声明清单膨胀 1/3 的传递对。
 */
function declaredClosure(page) {
  const els = page.elements ?? []
  const decl = buildDeclaredSet(page.expectedOverlaps ?? [])
  const T = 1
  const byId = new Map(els.map((e) => [e.id, e]))
  const inside = (innerBounds, outerBounds) => innerBounds.x >= outerBounds.x - T && innerBounds.y >= outerBounds.y - T
    && innerBounds.x + innerBounds.w <= outerBounds.x + outerBounds.w + T
    && innerBounds.y + innerBounds.h <= outerBounds.y + outerBounds.h + T
  const within = (outerId) => {
    const o = byId.get(outerId)
    if (!o) return []
    return els.filter((e) => e.id !== outerId && inside(effectiveBoundsOf(e), effectiveBoundsOf(o)))
  }
  let changed = true
  let guard = 0
  while (changed && guard++ < 24) {
    changed = false
    for (const key of [...decl]) {
      let [a, b] = key.split(' × ')
      // 定向：pairKey 排序丢失"容器"信息——若 b 包含 a，则交换使 a 为容器、b 为被承载
      const A = byId.get(a)
      const B = byId.get(b)
      if (A && B && inside(effectiveBoundsOf(A), effectiveBoundsOf(B))) { const t = a; a = b; b = t }
      for (const c of within(b)) {
        const k = [a, c.id].sort().join(' × ')
        if (!decl.has(k)) { decl.add(k); changed = true }
      }
    }
  }
  return decl
}

/** 层叠角色：显式 role（background/content/decoration）覆盖推断；
 *  默认推断：text/table/chart=content；shape/image=background；line=line（任意参与告警）。
 *  decoration = 完全豁免（声明为纯装饰层，不参与重叠报告）。 */
function roleOf(el) {
  const r = el.role
  if (r === 'background' || r === 'content' || r === 'decoration') return r
  if (el.kind === 'line') return 'line'
  if (el.kind === 'text' || el.kind === 'table' || el.kind === 'chart') return 'content'
  return 'background' // shape/image
}

function union(a, b) {
  return {
    x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    w: Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x),
    h: Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y),
  }
}
