/**
 * 导出/手术类工具的统一交付门禁（2026-12-31，§7.5 修复）：
 * 旧实现只有 ppt_verify 报错，ppt_export / ppt_patch / ppt_splice 仍会写盘（"ERROR 必须清零"只是流程口号）。
 * 现在在写盘之前：
 *   1) 用最新 deck 重新 renderDeck（不读可能过期的 preview/layout.json）+ verifyDeck；
 *   2) 检查所有 image 元素与 image 背景引用的媒体文件是否存在（旧实现静默写 1×1 占位图）；
 *   3) 有 error 或缺失媒体时阻止写出；调用方传 force=true 才能带病导出（输出醒目标注未通过门禁）。
 * 只读/无副作用（除了 renderDeck 会刷新 preview/，与导出本身一致）。
 */
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderDeck } from './pptd/render-html.js'
import { verifyDeck } from './verify.js'

/** 列出 deck 引用但磁盘上不存在的图片（相对路径相对 deck 目录；绝对路径原样）。 */
export function collectMissingMedia(ctx, dir) {
  const missing = []
  const seen = new Set()
  const check = (pageNo, src) => {
    if (typeof src !== 'string' || !src.trim()) return
    // URL / data: 不是本地文件；导出器对远程图会写 1×1 占位并在报告里显式警告（既有支持边界），
    // 不能误报成“缺失媒体”而阻断导出（schema 明确允许背景/图片写 URL）。
    if (/^(https?:|data:)/i.test(src.trim())) return
    let file
    if (/^file:/i.test(src.trim())) {
      try { file = fileURLToPath(src.trim()) } catch { /* 非法 file URL 按缺失处理 */ }
    } else {
      file = isAbsolute(src) ? src : join(dir, src)
    }
    if (file && existsSync(file)) return
    const key = `${pageNo}:${src}`
    if (!seen.has(key)) { seen.add(key); missing.push({ page: pageNo, src, file: file ?? src }) }
  }
  for (const p of ctx.pages ?? []) {
    const pageNo = (p.index ?? 0) + 1
    const pg = p.page ?? p
    if (pg.background?.type === 'image' && pg.background.src) check(pageNo, pg.background.src)
    for (const el of pg.elements ?? []) {
      if (el?.elementType === 'image' && el.src) check(pageNo, el.src)
    }
  }
  return missing
}

/**
 * @param {object} ctx resolveDeck 结果
 * @param {string} dir deck 目录
 * @param {{pageFilter?: number[]|null}} [opts] pageFilter：只把这些问题算进门禁（1 基页号；供 splice/patch 按目标页判定）
 */
export async function runExportGate(ctx, dir, { pageFilter = null, checkMedia = true } = {}) {
  const r = await renderDeck(ctx, {})
  const v = verifyDeck(r.layout)
  // pageFilter: null=整册；数组（可为空）=只审这些页（空数组 → 不审任何 deck 页，如 patch 全部 kept）
  const set = Array.isArray(pageFilter) ? new Set(pageFilter.map(Number).filter(Number.isFinite)) : null
  const errors = set ? v.errors.filter((e) => set.has(e.page)) : v.errors
  const warns = set ? v.warns.filter((e) => set.has(e.page)) : v.warns
  const missingAll = checkMedia ? collectMissingMedia(ctx, dir) : []
  const missing = set ? missingAll.filter((m) => set.has(m.page)) : missingAll
  return { ok: errors.length === 0 && missing.length === 0, errors, warns, missing, missingAll, verify: v, layout: r.layout }
}

/** 人类可读的门禁失败说明（列出前若干条，避免把完整 verify 报告重复塞进导出输出）。 */
export function gateFailureText(gate, { action = '导出', forceHint = true, maxErrors = 8 } = {}) {
  const lines = []
  lines.push(`✗ ${action}被门禁拦截：存在 ${gate.errors.length} 个 [✗] 错误${gate.missing.length ? `、${gate.missing.length} 个缺失媒体` : ''}——修好后重试。`)
  if (gate.errors.length) {
    const shown = gate.errors.slice(0, maxErrors)
    for (const e of shown) lines.push(`  - 第 ${e.page} 页 [✗] ${e.code}｜${e.message}`)
    if (gate.errors.length > maxErrors) lines.push(`  - …另有 ${gate.errors.length - maxErrors} 个错误（运行 ppt_verify 看完整清单）`)
  }
  if (gate.missing.length) {
    for (const m of gate.missing.slice(0, maxErrors)) lines.push(`  - 第 ${m.page} 页缺失媒体：${m.src}`)
    if (gate.missing.length > maxErrors) lines.push(`  - …另有 ${gate.missing.length - maxErrors} 个缺失媒体`)
  }
  if (forceHint) lines.push('如确实需要带病输出中间稿/调试稿，显式传 force=true（输出会醒目标注"未通过门禁"，不应交付）。')
  return lines.join('\n')
}

/** 强制导出时的醒目注记。 */
export function forcedExportNote(gate) {
  const parts = []
  if (gate?.errors?.length) parts.push(`${gate.errors.length} 个门禁错误`)
  if (gate?.missing?.length) parts.push(`${gate.missing.length} 个缺失媒体`)
  return `\n⚠ 已强制导出（force=true）：跳过了门禁拦截（${parts.join('、') || '无'}）——产物仅供调试/中间稿，不应直接交付。`
}
