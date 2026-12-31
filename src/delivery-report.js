/**
 * 交付报告 helpers（1.3.0 A1）：只把机器可证事实与明确未验证项写进 <out>.delivery.md；
 * 并生成 present 交付卡指引（仅可交付产物）。无新运行时依赖。
 */
import { writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

/** 交付报告与产物同目录、同 stem：out.pptx → out.delivery.md。 */
export function deliveryReportPath(pptxPath) {
  const dir = dirname(pptxPath)
  const raw = basename(pptxPath)
  const ext = extname(raw)
  const stem = ext ? raw.slice(0, -ext.length) : raw
  return join(dir, `${stem || 'out'}.delivery.md`)
}

/** 收集显式字体（theme.textStyles + 文本元素的 content.fontFamily）；不推断、不联网。 */
export function collectFonts(ctx) {
  const fonts = new Set()
  const add = (v) => { if (typeof v === 'string' && v.trim()) fonts.add(v.trim()) }
  const styles = ctx?.deck?.theme?.textStyles ?? {}
  if (styles && typeof styles === 'object') {
    for (const s of Object.values(styles)) add(s?.fontFamily)
  }
  for (const p of ctx?.pages ?? []) {
    const pg = p?.page ?? p
    for (const el of pg?.elements ?? []) {
      if (el?.elementType === 'text') add(el?.content?.fontFamily)
    }
  }
  return [...fonts].sort()
}

export const DEFAULT_EXPORT_FONTS = ['Calibri', 'Microsoft YaHei']

function paritySummary(p) {
  if (!p) return '未记录（该引擎未提供 parity 回读）'
  if (p.ok === false) {
    return `不一致（表 ${p.tablesExp}/${p.tablesOut}，图 ${p.imagesExp}/${p.imagesOut}，媒体 ${p.mediaExp ?? '?'}/${p.mediaOut ?? '?'}，线方向错 ${p.linesWrong ?? 0}，文本缺 ${(p.textMissing ?? []).length}）`
  }
  return `通过（表 ${p.tablesExp}/${p.tablesOut}，图 ${p.imagesExp}/${p.imagesOut}，媒体 ${p.mediaExp ?? '?'}/${p.mediaOut ?? '?'}，备注 ${p.notesExp ?? 0}/${p.notesOut ?? 0}）`
}

/** 生成 Markdown 交付说明。info 字段见 tools.js 的 ppt_export；所有结论来自实际产物/检查。 */
export function buildDeliveryReport(info) {
  const i = info ?? {}
  const status = i.status === 'deliverable'
    ? '✓ 可交付（通过本次导出前置门禁与后置校验）'
    : i.status === 'forced'
      ? '⚠ 强制导出/调试稿（force=true；未通过全部交付检查，不应交付）'
      : '✗ 未生成最终交付文件（后置校验未通过；以下调试稿不应交付）'
  const gate = i.gate ?? { ok: false, errors: [], missing: [] }
  const gateText = gate.ok
    ? '通过（verify 0 错误、缺失媒体 0）'
    : `未通过（错误 ${gate.errors?.length ?? 0} 个 / 缺失媒体 ${gate.missing?.length ?? 0} 个）`
  const autoFit = Array.isArray(i.autoFit) ? i.autoFit : []
  const floorHits = autoFit.filter((a) => a?.floorHit).length
  const placeholders = Array.isArray(i.placeholders) ? i.placeholders : []
  const riskPages = Array.isArray(i.riskPages) ? i.riskPages : []
  let auditText = '未启用（仅 audit 质量档执行额外回读）'
  if (i.auditOk === true) auditText = '通过'
  else if (i.auditOk === false) auditText = '未通过（详见导出工具输出）'
  let officeText = '未执行（非 audit 档不自动渲染）'
  if (i.officeRender === 'ok') officeText = '已执行（PowerPoint COM；渲染图在 preview/office-render）'
  else if (i.officeRender === 'skipped') officeText = '未执行（本机无 PowerPoint COM；未用其他引擎冒充 Office）'
  else if (i.officeRender === 'failed') officeText = '失败（已降级为 HTML 预览+结构断言，详见导出工具输出）'
  const fonts = Array.isArray(i.fonts) ? i.fonts : []
  const lines = []
  lines.push('# 交付说明（自动生成）', '')
  lines.push(`> 状态：${status}`, '')
  lines.push('## 文件与摘要', '')
  lines.push(`- 生成时间：${i.generatedAt ?? new Date().toISOString()}`)
  lines.push(`- 产物：${i.file ?? '（未知）'}${i.status === 'unverified' ? '（调试稿；请求的最终路径未生成/未覆盖）' : ''}`)
  lines.push(`- 标题 / 页数 / 尺寸：${i.title || '（未命名）'} / ${i.pageCount ?? '?'} 页 / ${i.size?.width ?? '?'}×${i.size?.height ?? '?'}`)
  lines.push(`- 引擎：${i.engine ?? '未知'}`)
  lines.push(`- 质量档：${i.quality ?? 'standard'}${i.qualityDegraded ? `（已降级：${i.qualityReason ?? '状态读取异常'}）` : ''}`)
  lines.push(`- 导出前门禁（render + verify + 本地缺失媒体）：${gateText}`)
  lines.push(`- parity 回读：${paritySummary(i.parity)}`)
  lines.push(`- auto-fit 缩放：${autoFit.length} 处；达到缩字下限仍溢出：${floorHits} 处`)
  lines.push(`- 缺失媒体/URL 占位：${placeholders.length} 个${placeholders.length ? `（${placeholders.slice(0, 8).join('、')}${placeholders.length > 8 ? '…' : ''}）` : ''}`)
  lines.push(`- P8 真渲染抽查建议页：${riskPages.length ? riskPages.join('、') : '无（无 table/chart/image/custGeom 页）'}`)
  lines.push('')
  lines.push('## 证据与未验证项', '')
  lines.push(`- 数字门禁（render + verify，估算档）：${gate.ok ? '通过' : '未通过'}${i.status === 'forced' ? '（force=true 跳过拦截）' : ''}`)
  lines.push(`- 导出后置回读（parity）：${paritySummary(i.parity)}`)
  lines.push(`- audit 回读（页数/尺寸/最小字号≥minFontSize）：${auditText}`)
  lines.push(`- Office 真渲染：${officeText}`)
  lines.push('- 浏览器实测（ppt_measure）：未纳入本轮导出后置校验；如需实测请另行运行 `ppt_measure` 与 `ppt_verify measured=true`')
  lines.push('- 视觉审阅 / 内容审阅：由模型或人工负责；本报告不以机器名义声称“已人工审阅”或“内容已核对”')
  lines.push('- 素材版权 / 事实准确性 / 目标机字体替换：不在本插件自动验证范围；请按交付场景人工复核')
  lines.push(`- 显式字体：${fonts.length ? fonts.join('、') : '未在 theme.textStyles / 文本元素显式指定字体'}`)
  lines.push(`- 导出主题默认字体：${DEFAULT_EXPORT_FONTS.join(' / ')}（未显式指定时使用；换机/换渲染引擎可能替换字体并影响换行）`)
  if (i.forcedSummary) lines.push(`- 强制导出说明：${i.forcedSummary}`)
  lines.push('')
  lines.push('## 修改指引', '')
  lines.push('- 修改内容：改 `deck.yaml` / `pages/*.yaml`（或对应源）后依次运行 `ppt_render` → `ppt_verify` → `ppt_export`。')
  lines.push('- 只改既有 PPTX 的某几页并保持其余页逐字节不变：优先 `ppt_splice`（目标页经 DSL 重建，仍是近似；工作区新 notes 暂不会写入替换页，如有会告警）。')
  lines.push('- 贴模板保真：`ppt_patch`；单页独立版：`ppt_slice`。')
  lines.push('- 如果本报告列出未通过项：修复后重新导出；不要交付调试稿/未通过后置校验的产物。')
  lines.push('')
  return lines.join('\n')
}

/** 仅可交付产物输出 present 指引；调试/强制/未通过一律不输出。 */
export function presentHint({ deliverable, pptxPath, reportPath }) {
  if (!deliverable) return ''
  return [
    '',
    '交付下一步：最终交付时用 `present` 声明交付物（PTC 下 `tools.present`；文件已存在且普通文件）：',
    `  - ${pptxPath}`,
    `  - ${reportPath}`,
    '注意：present 只在回合结束后显示交付卡片；不要在 `ask_user_question` 等待前调用；若 present 不可用，回退用正文绝对路径链接。',
  ].join('\n')
}

export async function writeDeliveryReport(reportPath, text) {
  await writeFile(reportPath, text, 'utf8')
  return reportPath
}
