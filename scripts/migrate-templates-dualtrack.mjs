/**
 * v0.9.0 双轨迁移（幂等）：为外部模板补齐真相层——
 * ① 原始 pptx → templates/<id>/template.pptx（源目录：env PPT_TEMPLATE_LIBRARY 或 argv，缺省 ~/ppt-template-library）
 * ② 已渲染 COM 整页 PNG（~/.dsh/ppt-studio/fidelity/orig/<模板名>/NN.png）→ templates/<id>/previews/
 * ③ template.yaml 补 sourcePptx/previews 元数据
 * 用法：node scripts/migrate-templates-dualtrack.mjs
 *
 * 【2026-09-18 状态（1.0.4）】它服务的那 4 套导入模板已移出随包发行物、桌面源目录也已不存在 ⇒
 * 默认调用会找不到源。保留为**双轨真相层的迁移参考实现**（收纳自己的模板时仍可照此补齐
 * template.pptx + previews/；生成侧现在有 `ppt_template_add` 覆盖）。
 */
import { readFile, writeFile, copyFile, mkdir, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import YAML from 'yaml'

const TPL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'templates')
const DESK = process.env.PPT_TEMPLATE_LIBRARY ?? join(homedir(), 'ppt-template-library')
const ORIG = join(homedir(), '.dsh', 'ppt-studio', 'fidelity', 'orig')

// 源文件名（原名去掉 .pptx，中文+大小写差异）→ 模板 id；由 env JSON 提供，不写死历史模板名：
//   PPT_TEMPLATE_MAP='{"your-source":"your-template-id"}' node scripts/migrate-templates-dualtrack.mjs
const MAP = process.env.PPT_TEMPLATE_MAP ? JSON.parse(process.env.PPT_TEMPLATE_MAP) : {}

let done = 0
for (const [srcName, tplId] of Object.entries(MAP)) {
  const tplDir = join(TPL_DIR, tplId)
  if (!existsSync(tplDir)) { console.log(`SKIP（模板目录不存在）：${tplId}`); continue }
  // ① 原始 pptx
  const pptxSrc = join(DESK, srcName + '.pptx')
  const pptxDst = join(tplDir, 'template.pptx')
  if (existsSync(pptxSrc) && !existsSync(pptxDst)) {
    await copyFile(pptxSrc, pptxDst)
    console.log(`+ template.pptx ← ${basename(pptxSrc)}`)
  } else if (!existsSync(pptxSrc)) {
    console.log(`! 源 pptx 缺失（跳过真相层）：${pptxSrc}`)
  } else {
    console.log(`= template.pptx 已存在（保持）`)
  }
  // ② 整页 PNG
  const pvSrc = join(ORIG, srcName)
  const pvDst = join(tplDir, 'previews')
  if (existsSync(pvSrc) && !existsSync(pvDst)) {
    await mkdir(pvDst, { recursive: true })
    const files = (await readdir(pvSrc)).filter((f) => /\.png$/i.test(f)).sort()
    for (const f of files) await copyFile(join(pvSrc, f), join(pvDst, f))
    console.log(`+ previews/ ← ${files.length} 页（${srcName}）`)
  } else if (!existsSync(pvSrc)) {
    console.log(`! 已渲染 PNG 缺失：${pvSrc}`)
  } else {
    console.log(`= previews/ 已存在（保持）`)
  }
  // ③ 元数据
  const metaFile = join(tplDir, 'template.yaml')
  if (existsSync(metaFile)) {
    const doc = YAML.parseDocument(await readFile(metaFile, 'utf8'))
    let changed = false
    if (existsSync(pptxDst) && !doc.get('sourcePptx')) { doc.set('sourcePptx', 'template.pptx'); changed = true }
    if (existsSync(pvDst) && !doc.get('previews')) { doc.set('previews', 'previews'); changed = true }
    if (changed) { await writeFile(metaFile, String(doc)); console.log(`~ template.yaml 元数据补充`) }
    else console.log(`= template.yaml 已含双轨字段`)
  }
  done++
}
console.log(`\n完成：处理 ${done} 个模板`)
