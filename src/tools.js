/**
 * ppt-studio 模型工具面（首版）：
 * ppt_check / ppt_render / ppt_shot / ppt_verify / ppt_export / ppt_import
 * / ppt_status / ppt_media
 * 统一约定：deck 项目 = 目录（deck.yaml + pages/ + media/）；路径由模型显式传。
 */
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir, readdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import YAML from 'yaml'
import { resolveDeck, PptError } from './pptd/schema.js'
import { renderDeck, deckInputsHash, layoutStale } from './pptd/render-html.js'
import { exportPptx } from './pptd/export-pptx.js'
import { importPptx } from './pptd/import-pptx.js'
import { verifyDeck, measuredCrossCheck } from './verify.js'
import { SCHEMA_REF, scaffoldProject } from './scaffold.js'
import { applyAutoDeclare } from './autodeclare.js'
import { listTemplates, templateWorkspace, registerTemplate, materializeTemplate, removeTemplate, userTemplatesDir, TEMPLATES_DIR } from './templates.js'
import { surgicalPatch, slideOrderOf } from './surgical.js'
import { zipRead } from './zips.js'
import { spliceIntoSource, sliceSource } from './splice.js'
import { measureLayout } from './measurement.js'
import { crosscheckReport } from './crosscheck.js'
import { buildPreview } from './preview-server.js'
import { findPowerPoint, renderPptxToPng } from './msrender.js'
import { runPythonExport, findPython } from './pptxPy.js'
import { detectCapabilities, probeOfficeSkills } from './capabilities.js'
import { runLibreOfficeRender, runOfficeStructureCheck } from './office-qa.js'
import { imageInfo } from './imgmeta.js'
import { loadProjectDiag, loadSessionDiag } from './state.js'
import { runExportGate, gateFailureText, forcedExportNote } from './export-gate.js'
import { resolveExportPath, makeTempExportPath, commitTempExport, quarantineTemp, removeTempExport } from './export-commit.js'
import { deliveryReportPath, buildDeliveryReport, presentHint, writeDeliveryReport, collectFonts } from './delivery-report.js'

/**
 * 引擎解析（C1 决定，2026-09-04 用户拍板）：
 * - auto/缺省 = pptd（主引擎）优先；pptd 硬失败时**允许回退** python-pptx（报告醒目标注降级，绝不静默）。
 * - 显式 engine=pptd / python-pptx：尊重用户显式选择，不自动回退。
 */
export function resolveEngine(engine) {
  if (engine === 'python-pptx') return { engine: 'python-pptx', allowFallback: false }
  if (engine === 'pptd') return { engine: 'pptd', allowFallback: false }
  if (engine === undefined || engine === null || engine === '' || engine === 'auto') {
    return { engine: 'pptd', allowFallback: true }
  }
  // 未知取值**不得静默当成 auto**（明文红线：不静默切换引擎）。
  // 历史形状：`/ppt engine pptxgenjs` 被命令面接受并回执"已记录（待接入）"，而这里把它静默映射成 pptd——
  // 用户以为在用 pptxgenjs，实际跑的是 pptd，且报告里一个字都不提。现在带上 `unknown`，由调用方明说。
  return { engine: 'pptd', allowFallback: true, unknown: String(engine) }
}

/** audit 质量档（C2 决定）：禁用 autoDeclare，防一键声明掩盖真实问题。 */
export function blockedByAudit(quality) {
  return quality === 'audit'
}

/**
 * 预览 URL origin（发布友好，v0.6.3）：完全来自当前 dsh 实例的监听地址（webServer 契约 host/port），
 * 无任何硬编码。边界：监听 0.0.0.0/::（局域网部署）时回退 127.0.0.1（同机访问默认）；远程用户
 * 若经外部地址访问 GUI，以同源相对路径（或未来 client 面板从 location 构造 origin）为准。
 */
export function previewOrigin(ws) {
  if (!ws || typeof ws.port !== 'number') return ''
  let rawHost = typeof ws.host === 'string' && ws.host ? ws.host : '127.0.0.1'
  // 通配监听地址没有可点击的远端含义：维持旧行为回退本机回环地址。
  if (/^(0\.0\.0\.0|::|\[?\:\:\]?)$/.test(rawHost)) rawHost = '127.0.0.1'
  let host = rawHost
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const zoneAt = host.indexOf('%')
  const addr = zoneAt >= 0 ? host.slice(0, zoneAt) : host
  if (isIP(addr) === 6 || addr.includes(':')) {
    // IPv6 裸地址必须加方括号；zone id 的 % 在 URL 中编码为 %25。
    host = `[${zoneAt >= 0 ? `${addr}%25${host.slice(zoneAt + 1)}` : addr}]`
  }
  // 宿主 0.4.1 webServer 契约：protocol getter 返回 'http:' 或 'https:'（随 TLS 配置，不可由请求头改写）。
  // 兼容无 protocol 字段的旧桩/测试对象：仅在明确 https 时升级，其余保持 http。
  const rawProto = typeof ws.protocol === 'string' ? ws.protocol.toLowerCase() : ''
  const proto = rawProto === 'https:' || rawProto === 'https' || (rawProto === '' && ws.secure === true) ? 'https' : 'http'
  return `${proto}://${host}:${ws.port}`
}

/**
 * 页选择解析（v0.14.6 局部校验）：'2' / '4,10' / '1,3-5' → Set<页码>（1 起）；非法输入返回 null（= 全部）。
 * 语义：局部校验只影响本次报告范围，不写入/覆盖 layout.json（避免部分 layout 带来的静默漏检）。
 */
export function parsePagesArg(s, max) {
  if (s === undefined || s === null || String(s).trim() === '') return null
  const set = new Set()
  let any = false
  for (const part of String(s).split(',')) {
    const t = part.trim()
    if (!t) continue
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(t)
    if (!m) return null
    const a = Number(m[1])
    const b = m[2] ? Number(m[2]) : a
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) return null
    for (let i = a; i <= b; i++) set.add(i)
    any = true
  }
  if (!any) return null
  if (max) for (const p of [...set]) if (p > max) set.delete(p)
  return set.size ? set : null
}

/**
 * 当前质量档：项目级 state.json 优先，其次会话级（任一为 audit 即 audit）。
 * 会话 id 取自**工具执行的 agent**（DSH 的 `execute(args, exec)` 第二参数，exec.agent.session.id）。
 * 历史坑：曾用 `ctx.get('agent')`，但 DSH 只提供 `agents` 服务、从无 `agent` 服务——
 * 恒为 undefined，会话级质量档/模板等设置被静默忽略（0.1.5-rc.2 适配修正）。
 */
/** 质量档 + **诊断**（2026-09-18 修）：读取失败**必须可见**，绝不静默吞掉。
 *  原来的实现是 `catch { return { quality: 'standard' } }`——审计档一旦因状态文件损坏而回落，
 *  用户看到的是一个"正常"的 standard 轮次，而 audit 档的禁 autoDeclare / 强制视觉审阅 / 回读断言全部消失。
 *  返回 `degraded` + `reason`，由调用方写进工具输出（诚实边界优于静默降级）。 */
export async function qualityOfDiag(agent, dir) {
  const notes = []
  let session = null
  let proj = null
  try {
    const sid = agent?.session?.id ?? agent?.id
    if (sid) {
      const s = await loadSessionDiag(sid)
      session = s.state
      if (s.error) notes.push(s.error)
    }
  } catch (e) {
    notes.push(`会话状态读取异常：${String(e?.message ?? e)}`)
  }
  try {
    const p = await loadProjectDiag(dir)
    proj = p.state
    if (p.error) notes.push(p.error)
  } catch (e) {
    notes.push(`项目状态读取异常：${String(e?.message ?? e)}`)
  }
  const q = proj?.quality === 'audit' || session?.quality === 'audit' ? 'audit' : (proj?.quality ?? session?.quality ?? 'standard')
  // engine 一并带出：`/ppt engine X` 写的是会话/项目档位，导出侧缺省时必须采纳它（见 ppt_export 注释）。
  const engine = proj?.engine ?? session?.engine ?? 'auto'
  return { quality: q, engine, degraded: notes.length > 0, reason: notes.join('；') }
}

/** 内联 defineTool 最小实现（零运行时依赖，生态惯例：插件自包含）。 */
export function defineTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: toJsonSchema(definition.parameters),
    output: definition.output,
    execute: definition.execute,
  }
}

function toJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, meta] of Object.entries(spec || {})) {
    const prop = { type: meta.type }
    if (meta.description) prop.description = meta.description
    if (meta.enum) prop.enum = meta.enum
    if (meta.items) prop.items = meta.items
    properties[key] = prop
    if (meta.required) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

const dirSchema = { type: 'string', required: true, description: 'deck 项目目录（含 deck.yaml）' }

function markdownResult(text) {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }
}

async function loadCtx(dir) {
  return resolveDeck(dir)
}

/**
 * 第三方结构自证（一行；2026-09-26 第二轮 ②）：用官方 `check_office.py` 独立检查产物的 ZIP/XML/rels 完整性与页数。
 * 为什么值得每次跑：我们自己的 parity 是"自己写、自己查"，而这一条是**外部**检查——两者同时绿才算真绿。
 * 本部署没有官方资产时**如实说"未执行"**（web/headless 就是这种情况），不假装跑过。
 */
function officialQaNote(file, slides) {
  const qa = runOfficeStructureCheck(file, { count: slides ?? 0 })
  if (!qa.available) return `\nℹ 第三方结构自证：未执行（${qa.reason}）`
  if (qa.ok) {
    return `\n✅ 第三方结构自证（官方 check_office.py）：ZIP/XML/rels 完整`
      + `${qa.summary?.slides !== undefined ? `、${qa.summary.slides} 页` : ''}——独立于我们自己的 parity 回读`
  }
  return `\n✗ 第三方结构自证失败：${qa.reason}——**请勿交付**，并把本行反馈插件团队`
}

/**
 * 兜底路径的"环境说明"（2026-09-26，第二轮）：**用了哪个解释器** + 本部署有没有更强的替代通道。
 * 为什么写在这里而不是提示段：兜底是罕见路径，说明只该在真的降级时出现（能力自适应），
 * 且必须如实——官方 `office` 技能（0.3.0 起单技能）在我们这里只当"读取/补充"，不改变"pptd 才是主通道"。
 */
async function fallbackNote(ctx, r, agent) {
  const src = String(r?.interpreterSource ?? '')
  const where = src.startsWith('bundled')
    ? `捆绑 Python（${r?.interpreter}；自带 python-pptx/lxml/Pillow/XlsxWriter）`
    : `PATH 解释器（${r?.interpreter ?? '?'}）`
  const notes = [`\n解释器：${where}`]
  try {
    const skills = await probeOfficeSkills(ctx, { scope: agent })
    if (skills.available) {
      notes.push('本部署提供官方 `office` 技能（同一套捆绑 Python + LibreOffice kit 渲染 + `document_render`/`document_convert`/`document_recalculate` 工具）：'
        + '需要更细的读取/修改或渲染核对时**加载它**。注意它不改变引擎优先级——pptd 才是主通道，本产物是降级结果。')
    }
  } catch { /* 探测失败不影响导出 */ }
  return notes.join('\n')
}

export function registerTools(ctx) {
  const reg = (tool) => ctx.effect(() => ctx.tools.register(defineTool(tool)), `ppt-studio: ${tool.name}`)

  reg({
    name: 'ppt_check',
    description: '校验 deck 项目结构（deck.yaml/pages schema），返回错误清单；错误需修复后才能渲染/导出。line 元素可省略 bounds（由 points 自动推导）',
    parameters: { dir: dirSchema },
    output: markdownResult(),
    async execute({ dir }) {
      try {
        const ctx0 = await loadCtx(dir)
        const counts = { pages: ctx0.pages.length, elements: ctx0.pages.reduce((n, p) => n + (p.page.elements?.length ?? 0), 0) }
        return `✓ PPTD 校验通过：${counts.pages} 页 / ${counts.elements} 元素（${join(dir, 'deck.yaml')}）`
      } catch (error) {
        return `✗ 校验失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_schema',
    description: 'PPTD DSL 语法速查（deck.yaml / 页面元素 / 主题 token / safeArea / 重叠声明 / 审阅约定）。不熟悉中间层语法时先调这个，避免盲写',
    parameters: {},
    output: markdownResult(),
    async execute() {
      return SCHEMA_REF
    },
  })

  reg({
    name: 'ppt_new',
    description: '一键生成可跑通全链路的样例 deck 工程（deck.yaml + 4 个页面，含主题 token / 色块衬底 / expectedOverlaps / safeArea 示例）。已存在 deck.yaml 时拒绝覆盖。可用 template=<id> 复制模板工作区；未传时自动采用会话默认模板（/ppt template；template=none 忽略）。',
    parameters: {
      dir: { type: 'string', required: true, description: '新工程目录（必须为空或不存在 deck.yaml）' },
      name: { type: 'string', description: '工程标题，缺省 my-deck' },
      template: { type: 'string', description: '模板 id（如 business-blue 等；缺省=会话默认模板或示例工程；none=忽略会话模板）' },
    },
    output: markdownResult(),
    async execute({ dir, name, template }, exec) {
      let chosen = typeof template === 'string' ? template.trim() : template
      let sessionSourced = false
      try {
        let sessionNote = ''
        if (typeof chosen === 'string' && chosen.toLowerCase() === 'none') chosen = undefined
        if (chosen === '') chosen = undefined
        if (chosen === undefined && template === undefined) {
          const sid = exec?.agent?.session?.id ?? exec?.agent?.id
          if (sid) {
            try {
              const s = await loadSessionDiag(sid)
              if (s.error) sessionNote = `\n⚠ 会话状态读取异常（未采用默认模板）：${s.error}`
              else if (s.state?.template) {
                chosen = s.state.template
                sessionSourced = true
                sessionNote = `\nℹ 采用会话默认模板：${chosen}（/ppt template 设定；显式 template=<id> 可覆盖，template=none 可忽略）`
              }
            } catch { /* 状态服务不可用：按无默认模板处理 */ }
          }
        }
        if (chosen) {
          // v0.7.0：母版页 = 参考素材（不进门禁）；正式页 = 模板首母版副本（accept 门禁，先 autoDeclare）
          const w = await materializeTemplate(dir, chosen, { name })
          const cleanup = w.cleanup ? `\n⚠ 模板自带清理说明：${w.cleanup}` : ''
          const refLine = w.reference?.files?.length
            ? `\n  - 参考层（双轨真相，创作前先看：read_image 看 reference/previews/*.png + 读 reference/audit.yaml——与参考用户给的 ppt 制作完全等价）：${w.reference.files.join('、')}\n`
            : ''
          return `✓ 已从模板「${w.meta.name ?? chosen}」生成工作区：${dir}${sessionNote}\n`
            + `  - deck.yaml（模板 theme 已就位；themeConformance=strict 模板一致性门禁；顶部 referenceTemplate 记录参考层）\n`
            + `  - 正式页：${w.formal}（注册进门禁；非 audit 档可选用 ppt_verify autoDeclare=true 声明模板固有叠层；audit 档禁用 autoDeclare，须逐对人工声明/修布局；剩余错误为模板原文案残留 → 替换内容后自然干净）\n`
            + `  - 参考母版页（_ 前缀，不注册不进门禁）：${w.refs.length ? w.refs.join('、') : '（无）'}\n`
            + `  - 媒体：${w.mediaCount} 个（已复制）${refLine}${cleanup}\n`
            + `下一步：读参考层 → ppt_render → ppt_verify（非 audit 可 autoDeclare=true；audit 档人工声明）→ 替换正式页文案 → 逐页制作 → ppt_export`
        }
        const r = await scaffoldProject(dir, { name })
        return `✓ 已生成样例工程：${r.dir}（未指定模板）${sessionNote}\n${r.files.map((f) => `  - ${f}`).join('\n')}\n下一步：ppt_check → ppt_render → ppt_verify（应 0 错误）`
      } catch (error) {
        if (sessionSourced) return `✗ 会话默认模板「${chosen}」已失效或不存在：${error?.message ?? String(error)}\n请用 /ppt template <id> 重新设定、/ppt template（无参数）清除，或显式传 template=<id> / template=none 重新生成。`
        return `✗ 生成失败：${error?.message ?? String(error)}`
      }
    },
  })

  reg({
    name: 'ppt_preview',
    description: '生成 PPT 对话内预览（需求 A）：渲染 deck → 静态服务 → 返回在线预览链接（绝对地址，点击即查看本页 + 整览），不用打开本地文件。做完一版/几页后调用，附在交付信息里',
    parameters: {
      dir: { type: 'string', required: true, description: 'deck 项目目录（含 deck.yaml）' },
    },
    output: markdownResult(),
    async execute(args) {
      const dir = args.dir
      try {
        const p = await buildPreview(dir)
        // 绝对 URL：webServer 暴露 host/port（契约，动态适配任意部署）——不同用户的机器/端口各异，
        // 但都来自"当前 dsh 实例"的监听地址，无任何硬编码路径/端口。
        const ws = ctx.get('webServer')
        const origin = previewOrigin(ws)
        const href = (u) => origin + u
        const note = origin
          ? ''
          : '（预览服务未获得监听地址，改提供相对路径；在 GUI 同源访问）'
        return [
          `✓ 在线预览已生成（点击链接直接查看，无需打开本地文件）${note}：`,
          '',
          `本页预览：${href(p.url)}`,
          `整览（全部页面）：${href(p.overviewUrl)}`,
          '',
          `共 ${p.pages} 页；预览根：${p.previewRoot}`,
        ].join('\n')
      } catch (error) {
        return `✗ 预览失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_visual',
    description: 'Office 真渲染通道（v0.8.0；2026-09-26 起带 LibreOffice 降级）：优先用本机 PowerPoint COM 把 .pptx 逐页渲染成 PNG（1920×1080）——① 理解用户原稿（参考任务先看后做）② 成品视觉审核（导出后对 pptx 审核真实观感）。pages="15" / "15,18" 只渲染指定页（保持原页号命名；A5 反馈二）——看一页不再等整册。**本机无 Office 时自动降级到捆绑 LibreOffice kit**（桌面端有；报告里会标注引擎与缺字诊断，且明说"不能当逐像素等于 PowerPoint 的判据"）——两条都没有时明确报告不可用。渲染后请逐页 read_image 查看；视觉理解写入设计摘要/交付说明',
    parameters: {
      pptx: { type: 'string', required: true, description: '源/成品 .pptx 绝对路径（用户原稿或 out.pptx）' },
      out: { type: 'string', description: '输出目录（相对当前目录或绝对；缺省 <pptx 同目录>/..-rendered）' },
      pages: { type: 'string', description: '仅渲染指定页（如 "15" / "15,18" / "1,3-5"；缺省全部；页号 = 幻灯原页号）' },
    },
    output: markdownResult(),
    async execute(args) {
      try {
        const pagesSel = typeof args.pages === 'string' ? parsePagesArg(args.pages) : null
        const outDir = args.out ?? join(dirname(args.pptx), 'rendered')
        if (findPowerPoint()) {
          const r = await renderPptxToPng(args.pptx, outDir, { pages: pagesSel ? [...pagesSel] : undefined })
          if (!r.pages) throw new Error('渲染结果为空（请检查 pptx 是否可打开）')
          return [
            `✓ Office 真渲染完成（引擎：PowerPoint COM，${r.pages} 页${pagesSel ? `，页码 [${[...pagesSel].sort((a, b) => a - b).join(', ')}]` : ''} → ${outDir}）：`,
            '',
            ...r.files.map((f) => `  - ${f}`),
            '',
            '下一步：逐页 read_image 查看（理解原稿/审核成品观感）。',
          ].join('\n')
        }
        // 无 Office ⇒ 试**捆绑 LibreOffice kit**（2026-09-26 第二轮 ②）：不依赖 Office/COM 的真渲染。
        // 用途：没有 Office 的机器（CI、纯 web 部署）也能做视觉抽检；但**引擎不同**，
        // 排版/字体与 PowerPoint 不是一套 ⇒ 绝不能当"逐像素等于 PowerPoint"的判据（交付说明要标注）。
        const lo = runLibreOfficeRender(args.pptx, outDir, { pages: pagesSel ? [...pagesSel].sort((a, b) => a - b).join(',') : '', dpi: 144 })
        if (lo.available && lo.ok) {
          return [
            `✓ LibreOffice 真渲染完成（本机无 Office → 降级到捆绑 LibreOffice kit；${lo.files.length} 张 → ${outDir}）：`,
            '',
            ...(lo.images.length
              ? lo.images.map((i) => `  - 原第 ${i.page} 页 → ${i.path}（${i.width}×${i.height}）`)
              : lo.files.map((f) => `  - ${f}`)),
            '',
            '⚠ 引擎差异：LibreOffice 的排版/字体与 PowerPoint 不是同一套引擎，此结果**不能**当"逐像素等于 PowerPoint"的判据——请在交付说明里标注"视觉审阅基于 LibreOffice 渲染"。',
            ...(lo.missingFonts.length ? [`⚠ 缺字诊断 ${lo.missingFonts.length} 项：${JSON.stringify(lo.missingFonts).slice(0, 240)}`] : []),
            '',
            '下一步：逐页 read_image 查看。',
          ].join('\n')
        }
        if (!lo.available) {
          return `⚠ 真渲染通道不可用：本机无 Microsoft Office，且本部署没有 LibreOffice kit（${lo.reason}）。`
            + '可继续使用 HTML 预览（ppt_preview）+ 结构断言；本步骤不影响其他工作流。'
        }
        return `✗ 真渲染都失败了：无 Office；LibreOffice kit 也失败：${lo.reason}\n（可降级：ppt_preview HTML 预览 + ppt_verify 结构断言）`
      } catch (error) {
        return `✗ Office 真渲染失败：${error?.message ?? String(error)}\n（可降级：ppt_preview HTML 预览 + ppt_verify 结构断言）`
      }
    },
  })

  reg({
    name: 'ppt_templates',
    description: '模板库列表（id/名称/风格/适用场景/预览图路径）。分两层：**用户自建**（`<dshHome>/ppt-studio/templates`，可删、升级不丢）+ **随包**（只读，不能删）。**只在用户明确要求用内置模板、或用户问"有哪些模板"时才展示**——用户没提模板时应按题材自己设计风格（见工作流 6b）；选定后用 ppt_new dir=... template=<id> 或 /ppt template <id> 生成工作区',
    parameters: {},
    output: markdownResult(),
    async execute() {
      const list = await listTemplates()
      if (!list.length) return '（模板库为空）'
      const bundled = list.filter((t) => t.source === 'bundled')
      const mine = list.filter((t) => t.source === 'user')
      const body = (arr) => arr.map((t) => `## ${t.id} — ${t.name}${t.shadowsBundled ? '（**覆盖了同名随包模板**）' : ''}\n风格：${t.style}\n适用：${t.scene}\n关键词：${t.words}\n色板：${t.colors.join('  ')}\n预览图：${t.preview ?? '（未生成）'}\n`).join('\n---\n')
      const head = `模板库（${list.length} 套：随包 ${bundled.length} + 你自己的 ${mine.length}）\n\n`
      const mineBlock = mine.length ? `# 你自己的模板（可删：ppt_template_remove id=<id>）\n\n${body(mine)}\n\n---\n\n` : '# 你自己的模板：暂无（让模型把你给的 .pptx 加进来：ppt_template_add pptx=<路径>）\n\n---\n\n'
      const bundledBlock = bundled.length ? `# 随包模板（随插件分发，**不能删**）\n\n${body(bundled)}` : '# 随包模板：无'
      return head + mineBlock + bundledBlock + `\n使用：ppt_new dir=<新目录> template=<id>（复制模板工作区；模板一致性断言 themeConformance=strict 默认开启）\n你的模板库目录：${userTemplatesDir()}（在插件包之外，升级不会丢）`
    },
  })

  reg({
    name: 'ppt_template_styleaudit',
    description: '模板风格审计（双轨真相层 v0.9.0，设计时声明）：对已收纳模板写入/查看 styleAudit——视觉审计产物（配色/字体/版式规则/装饰清单/审阅页）。写法：先用 read_image 逐页/抽样看该模板整页参考（previews/*.png，Office 真渲染），把视觉理解写成 YAML 传 auditYaml；此后每次"按模板做"直接读审计缓存，不必重看。不传 auditYaml = 仅查看素材/审计现状',
    parameters: {
      id: { type: 'string', required: true, description: '模板 id（ppt_templates 可查）' },
      auditYaml: { type: 'string', description: '视觉审计 YAML（可选）：{palette:[hex],fonts:{title,body},layout:"…",decorations:[…],pagesReviewed:[…],notes:"…"}' },
    },
    output: markdownResult(),
    async execute({ id, auditYaml }) {
      try {
        const t = await templateWorkspace(id)
        if (!auditYaml) {
          const pvDir = join(t.dir, 'previews')
          const pvs = existsSync(pvDir) ? (await readdir(pvDir)).filter((f) => /\.png$/i.test(f)).sort() : []
          return [
            `模板「${t.meta.name ?? id}」参考素材：`,
            ...(existsSync(join(t.dir, 'template.pptx')) ? [`  - 真相层：${join(t.dir, 'template.pptx')}`] : ['  - 真相层：无（内置模板无原始 pptx——YAML 即真相）']),
            ...(pvs.length ? ['  - 整页参考（Office 真渲染）：', ...pvs.map((f) => `    ${join(pvDir, f)}`)] : ['  - 整页参考：无（无 Office 收纳/渲染失败——可用 ppt_visual 对源 pptx 补渲染）']),
            '',
            '当前 styleAudit：',
            t.meta.styleAudit ? YAML.stringify(t.meta.styleAudit) : '（无——尚未审计）',
            '',
            '写法：read_image 看整页参考 → 视觉理解写入 auditYaml（palette/fonts/layout/decorations/pagesReviewed/notes）。',
          ].join('\n')
        }
        const bundledRoot = resolve(TEMPLATES_DIR)
        const targetRoot = resolve(t.dir)
        if (targetRoot === bundledRoot || targetRoot.startsWith(bundledRoot + sep)) {
          return '✗ 随包模板只读：不能写入 styleAudit（会把改动写进插件包，升级即丢）。请先 ppt_template_add 收纳为你自己的模板再审计。'
        }
        const a = YAML.parse(auditYaml)
        if (!a || typeof a !== 'object' || Array.isArray(a)) return '✗ styleAudit 必须是 YAML 对象（palette/fonts/layout/decorations/…）'
        const metaFile = join(t.dir, 'template.yaml')
        const doc = YAML.parseDocument(await readFile(metaFile, 'utf8'))
        doc.set('styleAudit', doc.createNode(a))
        await writeFile(metaFile, String(doc))
        return `✓ styleAudit 已写入模板「${t.meta.name ?? id}」→ ${metaFile}\n  字段：${Object.keys(a).join(', ')}\n下次 materialize 会复制为工作区 reference/audit.yaml——"按模板做"时先读它 + 看 reference/previews（与参考用户 ppt 制作完全等价）`
      } catch (error) {
        return `✗ 风格审计失败：${error?.message ?? String(error)}`
      }
    },
  })

  reg({
    name: 'ppt_template_add',
    description: '把用户的模板/成品 PPT 加进**他自己的本地模板库**（写入 `<dshHome>/ppt-studio/templates`，在插件包之外 ⇒ **升级不丢**）：直接给 .pptx 即可（内部先 import：保留原始 pptx 作真相层 + 有 Office 时整页真渲染），也接受已导入的 deck 工程目录。模板库分两层：用户层（可删）+ 随包层（只读，拒写）',
    parameters: {
      pptx: { type: 'string', description: '源 .pptx 绝对路径（推荐，一步到位；内部自动 import 成工程再收纳）' },
      dir: { type: 'string', description: '已导入的 deck 工程目录（含 deck.yaml）——与 pptx 二选一' },
      id: { type: 'string', description: '模板 id（缺省按标题 slug 化；冲突自动加后缀）' },
      name: { type: 'string', description: '模板名称（缺省取工程标题）' },
      style: { type: 'string', description: '风格标签（如 企业蓝/学术白）' },
      scene: { type: 'string', description: '适用场景' },
      sourcePptx: { type: 'string', description: '原始 .pptx 绝对路径（可选；缺省自动取工程内 source.pptx）' },
    },
    output: markdownResult(),
    async execute(args) {
      if (!args.pptx && !args.dir) return '✗ 需要 `pptx=<.pptx 绝对路径>` 或 `dir=<deck 工程目录>`'
      let tmp = null
      try {
        let srcDir = args.dir
        if (args.pptx) {
          if (!existsSync(args.pptx)) return `✗ 找不到文件：${args.pptx}`
          tmp = await mkdtemp(join(tmpdir(), 'ppt-tpl-add-'))
          await importPptx(args.pptx, tmp)   // 导入即带 source.pptx（真相层）
          srcDir = tmp
        }
        const r = await registerTemplate(srcDir, {
          id: args.id, name: args.name, style: args.style, scene: args.scene, sourcePptx: args.sourcePptx,
        })
        const track = [
          r.sourcePptx ? `真相层：${r.sourcePptx}（原始 pptx，零失真）` : null,
          r.previews ? `整页参考：${r.previews}（Office 真渲染 ${await countPng(r.previews)} 页）` : null,
          `层级：${r.layer === 'user' ? `你的模板库（升级不丢）` : '自定义目录'}｜目录：${r.dir}`,
        ].filter(Boolean)
        return `✓ 已加入模板库：「${r.meta.name}」（id=${r.id}，${r.pages} 张母版页）\n${track.map((t) => `  - ${t}`).join('\n')}\n  - 预览图：${r.preview ?? '（未生成：无浏览器或渲染失败，模板仍可用）'}\n用法：ppt_new dir=<工作区> template=${r.id}；要删：ppt_template_remove id=${r.id}\n（可选）ppt_template_styleaudit id=${r.id}：先用 read_image 看整页参考 → 写风格审计缓存`
      } catch (error) {
        return `✗ 收纳失败：${error?.message ?? String(error)}`
      } finally {
        if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {})
      }
    },
  })

  reg({
    name: 'ppt_template_remove',
    description: '从**用户自己的模板库**里删除模板（`<dshHome>/ppt-studio/templates/<id>`）。**随包模板拒删**（它随插件分发，升级会重新出现，删了只会让人困惑）；若被删的 id 与随包同名（覆盖关系），删完随包那份会重新可见',
    parameters: {
      id: { type: 'string', required: true, description: '要删的模板 id（`ppt_templates` 可查；只允许删 source=user 的）' },
    },
    output: markdownResult(),
    async execute({ id }) {
      try {
        const r = await removeTemplate(id)
        return `✓ 已从你的模板库移入回收站「${r.id}」\n  - 原目录：${r.dir}\n  - 回收站：${r.trashDir ?? '(未记录)'}\n  - 恢复：${r.recover ?? '把回收站目录移回原目录'} \n（若这个 id 原本覆盖了随包同名模板，随包那份现在重新可见）`
      } catch (error) {
        return `✗ 删除失败：${error?.message ?? String(error)}`
      }
    },
  })

  reg({
    name: 'ppt_render',
    description: '渲染 deck 项目 → preview/*.html 与 layout.json（数字审阅的数据源）。每页制作后运行',
    parameters: { dir: dirSchema, debug: { type: 'boolean', description: '文本框描边调试（默认 false）' }, group: { type: 'string', description: '只对某个**组合**出隔离裁剪图（组 id，见 layout.json 或页面 YAML 的 groups）：渲染到 <dir>/.group-render/isolated/preview。整页缩略图会掩盖"线落边/压字/留白"这类小尺寸缺陷，审阅组内细节时用它；省略则渲染整册' }, page: { type: 'number', description: '配合 group：组所在页码（1 起，缺省 1）' } },
    output: markdownResult(),
    async execute({ dir, debug, group, page }) {
      if (group) {
        // 组级裁剪渲染（C2）：与 CLI `npm run render:group` **共用同一套取景规则**（src/group-render.js）
        const { renderGroupIsolated } = await import('./group-render.js')
        try {
          const r = await renderGroupIsolated(dir, { page: page ?? 1, group })
          return [
            `✓ 组级隔离渲染完成：组 ${r.groupId}${r.label ? `（${r.label}）` : ''}｜取景 ${r.members.length} 个元素｜bbox ${Math.round(r.bbox.x)},${Math.round(r.bbox.y)} ${Math.round(r.bbox.w)}×${Math.round(r.bbox.h)}（含 pad）`,
            '',
            `**这是第 ${page ?? 1} 页某个组合的局部图，不是整页**（整页缩略图会掩盖线落边/压字/留白这类小尺寸缺陷）。`,
            '',
            ...r.htmlFiles.map((f) => `  - ${f}`),
            '',
            '下一步：read_image 导出的 PNG，或指向该隔离目录做截图复核组内细节。',
          ].join('\n')
        } catch (error) {
          return `✗ 组级隔离渲染失败：\n${errText(error)}`
        }
      }
      try {
        const ctx0 = await loadCtx(dir)
        const r = await renderDeck(ctx0, { debug: !!debug })
        const chartNote = r.chartWarnings?.length
          ? `\n\n⚠ 图表数据检查（${r.chartWarnings.length} 处）：\n${r.chartWarnings.map((w) => `   - ${w}`).join('\n')}`
          : ''
        return `✓ 渲染完成：${r.htmlFiles.length} 页 HTML + layout.json → ${r.outDir}\n${r.htmlFiles.map((f) => `  - ${f}`).join('\n')}${chartNote}`
      } catch (error) {
        return `✗ 渲染失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_shot',
    description: '用本机 Edge headless 截图 preview/*.html → PNG（视觉审阅输入；无浏览器时返回降级提示）。overview=true：截整览 deck.html（跨页节奏视觉审阅，M3）',
    parameters: { dir: dirSchema, index: { type: 'number', description: '仅截第 N 页（1 起）；缺省全部' }, overview: { type: 'boolean', description: 'true = 截整览 deck.html → shots/overview.png（N 页纵排；＞30 页自动截前 30，避免超高）' }, outDir: { type: 'string', description: '输出目录，缺省 preview/shots' } },
    output: markdownResult(),
    async execute({ dir, index, overview, outDir }) {
      const edge = findEdge()
      if (!edge) {
        return '⚠ 未检测到 Edge/Chrome：截图不可用。请在浏览器中打开 preview/*.html 人工查看，视觉评审降级为结构断言（ppt_verify）。'
      }
      try {
        const ctx0 = await loadCtx(dir)
        const files = await listPreviewFiles(dir)
        const shotsDir = join(dir, outDir ?? 'preview/shots')
        if (overview) {
          const deckHtml = join(dir, 'preview', 'deck.html')
          if (!existsSync(deckHtml)) return '✗ 未找到 preview/deck.html——请先 ppt_render'
          const n = Math.min(files.html.length, 30) // 超高截图受限；>30 页取前 30（跨页节奏抽样）
          const height = n * (ctx0.size.height + 46) + 40
          const out = join(shotsDir, 'overview.png')
          await shotOne(edge, deckHtml, out, { width: ctx0.size.width, height }, 1)
          return `✓ 整览截图：${out}（${n} 页${files.html.length > 30 ? ` / 共 ${files.html.length} 页（截前 ${n}）` : ''}——跨页节奏视觉审阅）`
        }
        if (index !== undefined && index >= 1 && index <= files.html.length) {
          const target = files.html[index - 1]
          const out = join(shotsDir, `${String(index).padStart(2, '0')}.png`)
          await shotOne(edge, target, out, ctx0.size, 1)
          return `✓ 已截图：${out}`
        }
        if (index !== undefined) return `✗ 页索引越界（共 ${files.html.length} 页）`
        await mkdir(shotsDir, { recursive: true })
        const results = []
        for (let i = 0; i < files.html.length; i++) {
          const out = join(shotsDir, `${String(i + 1).padStart(2, '0')}.png`)
          await shotOne(edge, files.html[i], out, ctx0.size, 1)
          results.push(out)
        }
        return `✓ 已截图 ${results.length} 页：${shotsDir}\n${results.map((r) => `  - ${r}`).join('\n')}`
      } catch (error) {
        return `✗ 截图失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_crosscheck',
    description: '内容审阅材料包（M3 重写 2026-09-18）：把全页正文（阅读顺序，含表格/图表数据/讲稿/作者自述出处）+ 工作区实扫的外部素材清单 + 审阅协议（判定四分类：一致/冲突/无来源支撑/无法核实）端上桌，供独立子代理或模型做"前后一致 / 数据不冲突 / 无编造曲解"审阅。**工具本身不做任何判定、不进门禁**（旧版跨页数字分组与 grounded/unmapped 已废除：数字必须放回整句语境才有含义，source 是作者自述而非证据）',
    parameters: { dir: dirSchema },
    output: markdownResult(),
    async execute({ dir }) {
      try {
        const ctx = await loadCtx(dir)
        return crosscheckReport(ctx)
      } catch (error) {
        return `✗ 核查失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_measure',
    description: 'M2 文本实测档：Edge/Chrome headless 加载预览页，采集每个元素真实排版几何（行盒/内容高/溢出/几何）→ preview/measured.json（"浏览器实测=终审"）。无浏览器自动降级（标注"未实测"，估算门禁不变）。用法：ppt_measure → ppt_verify measured=true（实测溢出且估算未报 → 新增错误；估算报但实测通过 → warning 供人工确认）',
    parameters: { dir: dirSchema },
    output: markdownResult(),
    async execute({ dir }) {
      try {
        const r = await measureLayout(dir)
        if (!r.measured) return r.notes.join('\n') || '⚠ 实测不可用'
        const textEls = (r.measured.pages ?? []).flatMap((p) => (p.elements ?? []).filter((e) => e.kind === 'text'))
        const overflows = textEls.filter((e) => (e.overflowY ?? 0) > 1)
        const unmatched = (r.measured.pages ?? []).filter((p) => !p.elements?.length).length
        return [
          `✓ 实测完成：${r.pages} 页 / ${textEls.length} 个文本元素 / ${(r.measured.pages ?? []).reduce((n, p) => n + (p.elements?.length ?? 0), 0)} 个总元素（${r.elapsedMs ?? 0}ms）`,
          `  - measured.json：${join(r.outDir, 'measured.json')}`,
          overflows.length ? `⚠ 实测溢出 ${overflows.length} 个：${overflows.slice(0, 5).map((e) => e.id).join(', ')}${overflows.length > 5 ? '…' : ''}` : '✓ 实测无文本溢出',
          ...(r.notes ?? []),
          '',
          '下一步：ppt_verify measured=true（D3：实测=终审、估算=预检；实测溢出且估算未报会被捕获为错误）',
        ].join('\n')
      } catch (error) {
        return `✗ 实测失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_verify',
    description: '数字审阅：基于 preview/layout.json（缺失时先渲染）断言 重叠/出界/文本溢出/对齐/密集区；[✗] 错误清零是页级门禁，[·] 为审美建议（非门禁）。出界分级：超页面边界=永远错误；超安全区=声明制（页面 expectedOutOfSafeArea 声明命中→✓预期出界）。含对比度/孤字等启发式建议。measured=true：交叉 M2 实测档（先跑 ppt_measure）——实测溢出（估算漏报）→ 新增 [✗] error（实测=终审）',
    parameters: {
      dir: dirSchema,
      autoDeclare: { type: 'boolean', description: 'true = 把未声明的警告级重叠（色块衬底/图片标注/箭头跨越等，不含内容互压）一键写入页面 expectedOverlaps 后重验（对应"设计意图声明制"的批量声明，仍会报告剩余不可声明错误）' },
      measured: { type: 'boolean', description: 'true = 交叉实测档（preview/measured.json，需先运行 ppt_measure）：实测溢出且估算未报 → 新增 error；估算报但实测通过 → warning（字体差异人工确认）' },
      pages: { type: 'string', description: '仅审阅指定页（如 "2" / "4,10" / "1,3-5"，1 起；缺省全部）。局部校验只影响本次报告，不改写 layout.json（防部分校验静默漏检其余页）' },
    },
    output: markdownResult(),
    async execute(args, exec) {
      const dir = args.dir
      const autoDeclare = !!args.autoDeclare
      const withMeasured = !!args.measured
      const pagesSel = typeof args.pages === 'string' ? parsePagesArg(args.pages) : null
      // 质量档 + 诊断（2026-09-18）：状态文件损坏导致的回落必须**可见**，不能悄悄按 standard 跑
      const qd = await qualityOfDiag(exec?.agent, dir)
      const degradeNote = qd.degraded
        ? `\n\n---\n⚠ **质量档降级**：${qd.reason}\n本轮按 ${qd.quality} 处理——audit 档的额外门禁（禁 autoDeclare / 强制视觉审阅 / 导出回读断言）**未生效**。修好状态文件，或重跑 /ppt quality <档>。`
        : ''
      try {
        if (autoDeclare) {
          if (blockedByAudit(qd.quality)) {
            return '✗ audit 质量档禁用 autoDeclare（防一键声明掩盖真实问题，C2 决定）：请切回 standard/quick 档，或逐对手工声明后重验。'
          }
          const ctx0 = await loadCtx(dir)
          const r0 = await renderDeck(ctx0, {})
          const added = await applyAutoDeclare(ctx0, r0.layout)
          // 声明已写入 → 重新加载项目（resolveDeck 是读时快照）并重验
          const ctx1 = await loadCtx(dir)
          const r = await renderDeck(ctx1, {})
          const v = verifyDeck(r.layout)
          const errors = v.errors.length
          const pairLines = []
          for (const a of added) {
            for (const p of a.pairs ?? []) {
              const tag = p.isNew ? '新增' : '既有'
              pairLines.push(`  - 第 ${a.page} 页 ${tag}：${p.pair[0]} × ${p.pair[1]} — ${p.reason ? p.reason : '（缺 reason，请补充意图说明）'}`)
            }
          }
          const addedNote = added.length
            ? `\n已写入声明：${added.map((a) => `第${a.page}页 +${a.added}对`).join('，')}`
              + (pairLines.length ? `\n声明清单（每对附意图）：\n${pairLines.join('\n')}` : '')
            : '\n未发现可自动声明的警告级重叠（全部已声明/内容互压/豁免）。'
          return `# 审阅（autoDeclare 后）${addedNote}\n${v.text}\n\n---\n门禁：${errors === 0 ? '✓ 通过' : `✗ ${errors} 个错误（若均为 content-collision，请手工调整布局；声明制不支持内容互压豁免）`}`
        }
        let layout = null
        let renderNote = ''
        const layoutFile = join(dir, 'preview', 'layout.json')
        if (existsSync(layoutFile)) layout = JSON.parse(await readFile(layoutFile, 'utf8'))
        // 2026-10-23 1.2.6：**快照新鲜度**。旧实现"存在即用"⇒ 手改 deck/pages 后只跑 verify
        // 会基于旧 layout.json 给出"✓ 通过"（假绿）。现在比对输入指纹：过期（或旧版无指纹）就
        // 自动重渲一次，并把原因写进报告（不静默）。
        if (layout) {
          const curHash = await deckInputsHash(dir)
          const why = layoutStale(layout, curHash)
          if (why) {
            const ctxFresh = await loadCtx(dir)
            layout = (await renderDeck(ctxFresh, {})).layout
            renderNote = `\n\n> 快照已过期：${why} ⇒ 已自动重渲（门禁按最新 deck/pages 判定；旧 preview/layout.json 不再使用）`
          }
        }
        // pptx 产物快照（引擎无关）：若项目里有导出产物，用 XML 几何交叉校验
        const pptxSnapshotText = await snapshotPptxShapes(dir)
        if (!layout) {
          const ctx0 = await loadCtx(dir)
          layout = (await renderDeck(ctx0, {})).layout
          renderNote = '\n\n> 未发现 preview/layout.json ⇒ 已自动渲染后再校验'
        }
        let localNote = ''
        let pageScope = null
        const fullLayout = layout
        if (pagesSel) {
          const before = (layout.pages ?? []).length
          layout = { ...layout, pages: (layout.pages ?? []).filter((p) => pagesSel.has(p.index + 1)) }
          pageScope = { sel: [...pagesSel].sort((a, b) => a - b), covered: pagesSel.size, total: before }
          localNote = `\n\n> 局部校验：仅审阅第 [${pageScope.sel.join(', ')}] 页（共 ${before} 页；其余页本次未检查）`
        }
        const v = verifyDeck(layout)
        const errors = v.errors.length
        // M2：实测交叉（D3：实测=终审、估算=预检）
        let measuredText = ''
        let measuredErrors = 0
        if (withMeasured) {
          const mFile = join(dir, 'preview', 'measured.json')
          if (existsSync(mFile)) {
            const measured = JSON.parse(await readFile(mFile, 'utf8'))
            // 实测交叉必须用**全量 layout** 配对（pages= 只是过滤“本次要看的页”，不能拿过滤后的 layout 去和全量 measured 比，
            // 否则未选中的实测页会被误报为 measured-unpaired）；过滤 finding 按页号在交叉之后做。
            let x = measuredCrossCheck(fullLayout, measured)
            if (pagesSel) x = x.filter((f) => f.page == null || pagesSel.has(Number(f.page)))
            const ev = x.filter((f) => ['error', 'warning'].includes(f.severity))
            measuredErrors = x.filter((f) => f.severity === 'error').length
            measuredText = ev.length
              ? `\n\n---\n**M2 实测交叉（D3：实测=终审/估算=预检）**\n${ev.map((f) => `[${f.severity === 'error' ? '✗' : '⚠'}] ${f.code}｜${f.message}`).join('\n')}\n${x.filter((f) => f.severity === 'suggestion').map((f) => `[·] ${f.code}｜${f.message}`).join('\n')}`
              : '\n\n---\n**M2 实测交叉**：无实测/估算分歧（✓ 全部一致或实测通过）'
          } else {
            measuredText = '\n\n---\n**M2 实测交叉**：未发现 preview/measured.json——请先运行 ppt_measure（或忽略，保持估算门禁）'
          }
        }
        const gate = errors + measuredErrors
        const head = v.text
        // 门禁行必须带**审阅范围**（2026-09-26 修复"局部审阅假绿"）：pages= 生效时，旧实现把
        // `layout.pages` 先过滤再计数，于是"只审 1 页且该页干净"会打印与整册通过**完全同形**的
        // `门禁：✓ 通过`——而本工具自述写着"不改写 layout.json（防部分校验静默漏检其余页）"
        // （tools.js 的 pages 参数说明 / docs/02 §174）⇒ 用户与模型会得出"整册通过"的错误结论。
        const gateText = gate === 0
          ? (pageScope
            ? `✓ 选中的 ${pageScope.covered} 页通过 —— 其余 ${Math.max(0, pageScope.total - pageScope.covered)} 页**本次未检查**（要整册结论请去掉 pages 重跑）`
            : '✓ 通过')
          : `✗ ${gate} 个错误（必须清零${measuredErrors ? `，含 M2 实测 ${measuredErrors} 个` : ''}）`
        return `# 数字审阅${localNote}${renderNote}\n${head}${measuredText}\n\n---\n门禁${pageScope ? '（局部）' : ''}：${gateText}\n${pptxSnapshotText}${degradeNote}`
      } catch (error) {
        return `✗ 验证失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_export',
    description: '导出 .pptx。**硬门禁**：导出前自动重渲并 verify，[✗]/缺失媒体拒绝写出；force=true 可带病输出（醒目标注，不应交付）。engine 缺省 auto（=pptd 自研主引擎；**图表默认原生可编辑**：`ppt/charts/*.xml` + 内嵌数据工作簿，`chart.render: vector` 可回到矢量拼绘；hard 失败时自动回退 python-pptx 并醒目标注降级）；python-pptx 仅显式指定（其图表同为原生可编辑图表 + 内嵌数据工作簿）。out 支持绝对路径（原样使用）或文件名（相对 deck 目录）。audit 质量档自动追加回读断言（页数/尺寸/最小字号），回读失败按未通过交付门禁报告。',
    parameters: {
      dir: dirSchema,
      engine: { type: 'string', enum: ['auto', 'pptd', 'python-pptx'], description: '缺省 auto（=pptd）；python-pptx 需 python 环境' },
      out: { type: 'string', description: '输出文件名（相对 deck 目录）或绝对路径，缺省 out.pptx' },
      force: { type: 'boolean', description: '缺省 false；true=跳过门禁（醒目标注未通过门禁，仅调试稿）' },
    },
    output: markdownResult(),
    async execute({ dir, engine, out, force }, exec) {
      let tempPath = null
      try {
        const ctx0 = await loadCtx(dir)
        const outName = out ?? 'out.pptx'
        const gate = await runExportGate(ctx0, dir)
        if (!gate.ok && force !== true) return gateFailureText(gate, { action: '导出' })
        const forcedNote = !gate.ok && force === true ? forcedExportNote(gate) : ''
        const qdE = await qualityOfDiag(exec?.agent, dir)
        const quality = qdE.quality
        const eff = resolveEngine(engine ?? (qdE.engine && qdE.engine !== 'auto' ? qdE.engine : undefined))
        const engineNote = eff.unknown
          ? `\n⚠ 引擎取值 "${eff.unknown}" 未被支持——已按 auto（pptd + 硬失败兜底）处理，**没有静默按你的选择跑**。可用：auto | pptd | python-pptx。`
          : ''
        const audit = blockedByAudit(quality)
        const hasPowerPoint = findPowerPoint()
        const finalPath = resolveExportPath(dir, outName)
        const newTemp = () => { tempPath = makeTempExportPath(finalPath); return tempPath }
        const riskyPages = (ctx0.pages ?? []).map((p, i) => {
          const es = p.page.elements ?? []
          return es.some((e) => ['table', 'chart', 'image'].includes(e.elementType) || e.kind === 'custGeom') ? i + 1 : null
        }).filter(Boolean)
        const renderNote = riskyPages.length
          ? `\nP8 真渲染抽查：建议优先覆盖含 table/chart/image/custGeom 的页 → 第 ${riskyPages.join('、')} 页（每类至少一页；${hasPowerPoint ? 'audit 档导出自动 PowerPoint COM 真渲染' : 'audit 档本机无 PowerPoint：自动真渲染未执行（报告会说明）'}）`
          : ''
        const withAudit = async (file, extra = '') => {
          let note = extra
          if (qdE.degraded) {
            note += `\n⚠ **质量档降级**：${qdE.reason}\n本轮按 ${qdE.quality} 处理——audit 档的额外门禁（禁 autoDeclare / 强制视觉审阅 / 导出回读断言）**未生效**。`
          }
          let officeRender = 'not-run'
          if (audit && hasPowerPoint) {
            try {
              const visDir = join(dir, 'preview', 'office-render')
              const r = await renderPptxToPng(file, visDir)
              note += `\nOffice 真渲染审核（audit 档自动，PowerPoint COM）：${r.pages} 页 → ${visDir}\n请逐页 read_image 复核成品观感。`
              officeRender = 'ok'
            } catch (e) {
              note += `\nOffice 真渲染审核失败（已降级为 HTML 预览+结构断言）：${e?.message ?? e}`
              officeRender = 'failed'
            }
          } else if (audit) {
            note += '\nOffice 真渲染审核：未执行（本机无 PowerPoint COM）。当前版本不会用其他引擎冒充 Office；audit 的视觉审阅请用可用的截图/预览通道，并在交付说明标注“未经 PowerPoint 真渲染复核”。'
            officeRender = 'skipped'
          }
          if (!audit) return { text: note, ok: true, officeRender }
          const au = await auditExportCheck(ctx0, file, ctx0.minFontSize)
          return { text: `${note}\n${au.text}`, ok: au.ok, officeRender }
        }
        const emitReport = async ({ artifactPath, status, deliverable, forced, slides, r, au, engineLabel }) => {
          const reportPath = deliveryReportPath(artifactPath)
          const info = {
            status, file: artifactPath, generatedAt: new Date().toISOString(), title: ctx0.deck?.title ?? '',
            pageCount: slides ?? ctx0.pages.length, size: ctx0.size, engine: engineLabel, quality,
            qualityDegraded: qdE.degraded, qualityReason: qdE.reason, gate, parity: r?.parity ?? null,
            autoFit: r?.autoFit ?? [], placeholders: r?.mediaPlaceholders ?? [], riskPages: riskyPages,
            auditOk: audit ? au.ok : null, officeRender: au.officeRender,
            fonts: collectFonts(ctx0), forcedSummary: forced ? (gate.ok ? '后置校验未通过' : 'force=true 跳过导出前门禁') : '',
          }
          try {
            await writeDeliveryReport(reportPath, buildDeliveryReport(info))
            return { path: reportPath, error: null }
          } catch (e) {
            return { path: reportPath, error: e?.message ?? String(e) }
          }
        }
        const finish = async ({ r, au, slides, engineLabel, leadNote = '', engineExtraNote = '', tailNote = '' }) => {
          const parityOk = r?.parity ? r.parity.ok !== false : true
          const floorHits = (r?.autoFit ?? []).filter((a) => a?.floorHit).length
          const deliverable = gate.ok && parityOk && floorHits === 0 && au.ok
          const commitFinal = deliverable || force === true
          let artifactPath = finalPath
          let debugPath = null
          if (commitFinal) {
            await commitTempExport(tempPath, finalPath)
            tempPath = null
            artifactPath = finalPath
          } else {
            debugPath = await quarantineTemp(tempPath, finalPath)
            tempPath = null
            artifactPath = debugPath
          }
          const status = deliverable ? 'deliverable' : (force === true ? 'forced' : 'unverified')
          const report = await emitReport({ artifactPath, status, deliverable, forced: status === 'forced', slides, r, au, engineLabel })
          const issues = [!parityOk ? '元素 parity 不一致' : '', floorHits ? `${floorHits} 处缩字到下限仍溢出` : '', !au.ok ? 'audit 回读失败' : ''].filter(Boolean)
          let prefix
          if (status === 'deliverable') prefix = '✓ 已导出'
          else if (status === 'forced') {
            const why = issues.length ? `后置校验未通过：${issues.join('、')}` : (gate.ok ? '强制模式' : `未通过门禁：${gate.errors.length} 个错误${gate.missing.length ? `、${gate.missing.length} 个缺失媒体` : ''}`)
            prefix = `⚠ 已强制导出（force=true；${why}）——仅供调试/中间稿，不应交付`
          } else {
            prefix = `✗ 未生成最终交付文件：后置校验未通过（${issues.join('、') || '未知'}）；调试稿在 ${debugPath}，不应交付；修复后重试`
          }
          const fitLines = (r?.autoFit ?? []).map((a) => `   - ${a.id}: ${a.from}pt → ${a.to}pt${a.floorHit ? '（已到字号下限仍溢出：请扩大容器或精简文案后再交付）' : ''}`)
          const fit = fitLines.length ? `\n\n⚠ auto-fit 缩放 ${fitLines.length} 处文本：\n${fitLines.join('\n')}` : ''
          const floorNote = floorHits ? `\n\n✗ ${floorHits} 处达到缩字下限仍溢出（下限 = 用户指令 theme.minFontSize；未设置时为 60% 原字号防荒谬保底）——建议修复后再交付：扩大容器或精简文案。\n  若这些溢出页是导入近似稿的存量问题（位置/换行与原件不一致）而任务只需改某页：考虑 ppt_splice（只替换目标页进原稿，其余页逐字节不动）而非整册重渲。` : ''
          const chartNote = r?.chartInfos?.length ? `\n\n⚠ 图表数据检查（${r.chartInfos.length} 处）：\n${r.chartInfos.map((w) => `   - ${w}`).join('\n')}` : ''
          const phNote = r?.mediaPlaceholders?.length ? `\n\n⚠ 缺失媒体 ${r.mediaPlaceholders.length} 个（${r.mediaPlaceholders.join('、')}）已用 1×1 白色占位导出——请替换真实图片或删除页面引用（可重新 ppt_import 提取或人工补图）` : ''
          const renamedNote = r?.mediaRenamed?.length ? `\n\nℹ 媒体部件改名 ${r.mediaRenamed.length} 个（原因：不同目录同名，或文件名含非 ASCII/空格；PPT 里的图片内容与位置不变，改的只是包内部件名）：\n${r.mediaRenamed.map((x) => `   - ${x}`).join('\n')}` : ''
          const parityNote = r?.parity
            ? (r.parity.ok
              ? `\n✅ 元素 parity 回读：表 ${r.parity.tablesExp}/${r.parity.tablesOut} · 图 ${r.parity.imagesExp}/${r.parity.imagesOut} · 媒体部件 ${r.parity.mediaExp ?? '?'}/${r.parity.mediaOut ?? '?'} · 线方向 ${r.parity.linesExp ?? 0}/${r.parity.linesOut ?? 0} · **文本内容 ${r.parity.textExp ?? 0}/${r.parity.textExp ?? 0}** · 图表图形 ${r.parity.chartShapesExp ?? 0}/${r.parity.chartShapesOut ?? 0}${r.parity.notesExp !== undefined ? ` · 备注 ${r.parity.notesExp}/${r.parity.notesOut}` : ''}`
              : `\n✗ 元素 parity 不一致：表 期望${r.parity.tablesExp}/实际${r.parity.tablesOut} · 图 期望${r.parity.imagesExp}/实际${r.parity.imagesOut} · 媒体 期望${r.parity.mediaExp ?? '?'}/实际${r.parity.mediaOut ?? '?'} · 线 期望${r.parity.linesExp ?? 0}/实际${r.parity.linesOut ?? 0}/方向错${r.parity.linesWrong ?? 0} · 文本缺 ${(r.parity.textMissing ?? []).slice(0, 3).join('、') || '0'} · 图表图形 ${r.parity.chartShapesExp ?? 0}/${r.parity.chartShapesOut ?? 0}`)
            : ''
          const reportNote = report.error ? `\n⚠ 交付说明写入失败（${report.path}）：${report.error}` : `\n交付说明（自动生成）：${report.path}`
          const hint = presentHint({ deliverable: deliverable && status === 'deliverable', pptxPath: artifactPath, reportPath: report.path })
          const head = `${leadNote}${prefix}（${engineLabel} 引擎，${slides} 页）：${artifactPath}`
          const parts = [head, engineExtraNote, fit, phNote, renamedNote, parityNote, renderNote, floorNote, chartNote, officialQaNote(artifactPath, slides), au.text, engineNote, reportNote, tailNote, (forcedNote && status === 'forced' ? forcedNote : ''), hint]
          return parts.filter((x) => x !== undefined && x !== null && x !== '').join('')
        }
        if (eff.engine === 'python-pptx' && !eff.allowFallback) {
          const py = findPython()
          if (!py.has) return `⚠ python-pptx 引擎不可用（未检测到带 python-pptx 的解释器）：${py.cmd ? '请给它 pip install python-pptx' : '未找到 python 解释器，也没探测到捆绑 Python'}。可改用默认 pptd 引擎。`
          const tp = newTemp()
          const r = await runPythonExport(ctx0, tp)
          const au = await withAudit(tp)
          return await finish({
            r, au, slides: ctx0.pages.length, engineLabel: 'python-pptx',
            engineExtraNote: '\n图表为**原生可编辑图表**（带内嵌数据工作簿；与 pptd 默认通路一致——只有 chart.render=vector 才是不可改数据的矢量拼绘）。',
            tailNote: await fallbackNote(ctx0, r, exec?.agent),
          })
        }
        let rPptd = null
        let tpPptd = null
        try {
          tpPptd = newTemp()
          rPptd = await exportPptx(ctx0, { out: tpPptd, engine: 'pptd' })
        } catch (error) {
          await removeTempExport(tempPath)
          tempPath = null
          if (eff.allowFallback) {
            const py = findPython()
            if (py.has) {
              const tp = newTemp()
              try {
                const r2 = await runPythonExport(ctx0, tp)
                const au2 = await withAudit(tp)
                const lead = `⚠ pptd 引擎失败，已自动降级 python-pptx（其图表为原生可编辑图表 + 内嵌数据工作簿）：${error?.message ?? error}\n`
                const out = await finish({
                  r: r2, au: au2, slides: ctx0.pages.length, engineLabel: 'python-pptx', leadNote: lead,
                  engineExtraNote: '\n图表为**原生可编辑图表**（带内嵌数据工作簿；与 pptd 默认通路一致——只有 chart.render=vector 才是不可改数据的矢量拼绘）。',
                  tailNote: await fallbackNote(ctx0, r2, exec?.agent),
                })
                return `${out}\n建议排查 pptd 失败原因（见上）或改用质量更高的模式。`
              } catch (e2) {
                await removeTempExport(tempPath)
                tempPath = null
                return `✗ pptd 失败（${error?.message ?? error}）且 python-pptx 兜底也失败：${e2?.message ?? e2}`
              }
            }
            return `✗ pptd 导出失败：${error?.message ?? error}\n（auto 模式：python-pptx 环境不可用，无兜底可选；可 /ppt engine python-pptx 或安装 python-pptx 后重试）`
          }
          throw error
        }
        const au = await withAudit(tpPptd)
        return await finish({ r: rPptd, au, slides: rPptd.slides, engineLabel: 'pptd' })
      } catch (error) {
        await removeTempExport(tempPath)
        tempPath = null
        return `✗ 导出失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_splice',
    description: '保真交付（v0.15.0，反馈二 A3/A9 ★★）：把工作区某一页**替换进源 .pptx**——保留源母版/布局（横幅/页脚原样）、保留该页备注关系；**其余页条目逐字节不变（SHA256 自动自证）**。该页引用的全部部件按 rels 搬运（图片/图表/内嵌工作簿），并在写出前做 OPC 关系闭包自检（含图表页不再产出打不开的文件，2026-10-23 P0 修复）。适用"编辑既有精美 PPT 的某一页"场景（整册近似重渲会伤其他页，A4）。输出 = 整册副本（仅目标页被替换）——与手工 zip 手术等价，一次命令。**硬门禁**：目标页 [✗]/缺失媒体拒绝写出；force=true 仅调试中间稿。',
    parameters: {
      dir: { type: 'string', required: true, description: '工作区目录（含 deck.yaml——被替换页的内容真相）' },
      source: { type: 'string', required: true, description: '源 .pptx 绝对路径（用户原稿）' },
      page: { type: 'number', required: true, description: 'deck 页号（1 基）——用工作区第几页替换' },
      sourcePage: { type: 'number', description: '源 .pptx 中要被替换的页号（缺省 = page）' },
      out: { type: 'string', description: '输出 .pptx：绝对路径原样；相对路径相对 dir（deck 工作区目录）；缺省 <源>-spliced.pptx' },
      force: { type: 'boolean', description: '缺省 false；true=跳过门禁（醒目标注未通过门禁，仅调试稿）' },
    },
    output: markdownResult(),
    async execute(args) {
      try {
        const pageNo = Number(args.page)
        const ctx0 = await loadCtx(args.dir)
        const gate = await runExportGate(ctx0, args.dir, { pageFilter: Number.isFinite(pageNo) ? [pageNo] : null })
        if (!gate.ok && args.force !== true) return gateFailureText(gate, { action: '单页替换' })
        const forced = !gate.ok && args.force === true ? forcedExportNote(gate) : ''
        const r = await spliceIntoSource({
          deckDir: args.dir, source: args.source,
          page: pageNo, sourcePage: args.sourcePage !== undefined ? Number(args.sourcePage) : pageNo,
          out: args.out,
        })
        const normNotes = (s) => String(s ?? '').replace(/\r\n/g, '\n').trim()
        const wsNotes = normNotes(ctx0.pages?.[pageNo - 1]?.page?.notes)
        const srcNotes = normNotes(r.sourceNotes)
        const notesWarn = wsNotes && wsNotes !== srcNotes
          ? `  - ⚠ 新讲稿未写入替换页：工作区本页有 notes（${wsNotes.length} 字），但 ppt_splice 保留源页备注（${srcNotes ? `源备注 ${srcNotes.length} 字` : '源页无备注'}）；暂不支持写入新备注，请用整册导出或等后续版本`
          : ''
        const renamed = r.mediaRenamed?.length
          ? `；同名不同字节改名避让 ${r.mediaRenamed.length} 个（${r.mediaRenamed.map((x) => `${x.from}→${x.to}`).join('、')}）`
          : ''
        return [
          forced ? `⚠ 已强制替换并写出（未通过门禁，不应交付）：${r.out}` : `✓ 已替换并写出：${r.out}`,
          `  - 目标页：源第 ${r.replaced.sourcePage} 页 ← deck 第 ${r.replaced.deckPage} 页（${r.replaced.slide}）`,
          `  - 其余条目：${r.unchangedCount} 个 SHA256 与源逐字节一致（${r.changed.length ? `变更：${r.changed.join('、')}` : '零非预期变更'}）`,
          `  - 媒体：新增 ${r.mediaAdded} / 同字节复用源同名 ${r.mediaReused}${renamed}；备注关系：${r.notesKept ? '保留' : '（源该页无备注）'}`,
          notesWarn,
          r.partsAdded > r.mediaAdded ? `  - 随页部件：${r.partsAdded - r.mediaAdded} 个（图表/内嵌工作簿等，按 rels 全量搬运）` : '',
          r.relsClosed === false ? '  - ✗ OPC 关系闭包自检未通过（不应发生，请反馈插件团队）' : '  - OPC 关系闭包：✓ 无悬空引用/部件',
          `  - 源母版/布局/主题：原样保留（横幅/页脚不动）；若需"单页独立版"→ 下一步 ppt_slice source=... page=...`,
          '下一步：ppt_visual pages=' + r.replaced.sourcePage + '（抽查该页真渲染观感）。',
        ].filter(Boolean).join('\n')
      } catch (error) {
        return `✗ 替换失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_slice',
    description: '保真交付（v0.15.0，反馈二 A3）：从 .pptx（建议先 ppt_splice 的产物或用户原稿）修剪出**单页 + 完整母版/布局/主题**的独立文件——sldIdLst 只留 1 条、其余页/备注/关系/Override 删除、布局母版全保留（顶部横幅/页脚随母版原样）',
    parameters: {
      source: { type: 'string', required: true, description: '源 .pptx 绝对路径' },
      page: { type: 'number', required: true, description: '保留的页号（1 基）' },
      out: { type: 'string', description: '输出 .pptx：绝对路径原样；相对路径相对源文件所在目录；缺省 <源>-single.pptx' },
    },
    output: markdownResult(),
    async execute(args) {
      try {
        const r = await sliceSource({ source: args.source, page: Number(args.page), out: args.out })
        return [
          `✓ 单页版已写出：${r.out}（保留第 ${r.page} 页）`,
          `  - 母版 ${r.masters} / 布局 ${r.layouts} / 主题：全部保留（横幅/页脚原样）`,
          `  - 条目总数（含母版体系）：${r.entries}`,
          '下一步：ppt_visual pages=1 抽查（单页版中该页 = 第 1 页）。',
        ].join('\n')
      } catch (error) {
        return `✗ 单页化失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_import',
    description: '导入已有 .pptx → deck 项目（内容保真、版式参考；补完/修改/总结任务的开端）',
    parameters: {
      pptx: { type: 'string', required: true, description: '源 .pptx 绝对路径' },
      outDir: { type: 'string', required: true, description: '输出项目目录（将写入 deck.yaml/pages/media）' },
    },
    output: markdownResult(),
    async execute({ pptx, outDir }) {
      try {
        const r = await importPptx(pptx, outDir)
        const refLine = r.reference?.previews?.length
          ? `\n参考层（参考双轨 v0.9.1——创作前先 read_image 看 reference/previews/*.png 真身再动手，与"按模板做"同一通道）：reference/source.pptx + ${r.reference.previews.length} 页真渲染`
          : `\n⚠ 无整页真渲染参考（无 Office/渲染失败）：可用 ppt_visual 对 source.pptx 补渲；骨架层仍可用`
        return `✓ 已导入：${r.outDir}（${r.pages} 页，${r.media.length} 个媒体；原始 pptx 已保留为 source.pptx —— 参考双轨真相层）${refLine}\n⚠ ${r.warnings.join('；')}${r.lossLine ? '\n' + r.lossLine : ''}`
      } catch (error) {
        return `✗ 导入失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_patch',
    description: '手术模式（v0.10.0，候选 B）：以模板 .pptx 为底版做"结构精确贴模板"——模板页的文本/表格槽被工作区内容替换（只改 <a:t>，rPr/几何/渐变/字体/图片全部原样保留），其余页内容逐字节不变（sha256 验证）。**适用**：按模板做的成品要"看起来就是模板原样"（双轨参考只解决风格，手术解决结构保真）。**限制（v1）**：只替换文本形状+表格；组合内文本/图片不动；deck 页数超过模板页数的多出页不注入（警告）；表格行数超出模板的警告。**硬门禁**：deck [✗]/缺失媒体拒绝写出；force=true 仅调试中间稿。与 ppt_export 互不影响——常规导出仍走 PPTD 渲染',
    parameters: {
      template: { type: 'string', required: true, description: '模板 .pptx 绝对路径（优先用工作区 reference/template.pptx——双轨真相层）' },
      dir: { type: 'string', required: true, description: '工作区目录（含 deck.yaml；页面内容为内容真相）' },
      out: { type: 'string', description: '输出 .pptx：绝对路径原样；相对路径相对 dir；缺省 <dir>/out-surgical.pptx' },
      map: { type: 'string', description: '页映射 JSON（可选）：{"1":3,"2":1} 模板页号(1-based)→deck 页号(1-based)；缺省=序号对齐' },
      force: { type: 'boolean', description: '缺省 false；true=跳过门禁（醒目标注未通过门禁，仅调试稿）' },
    },
    output: markdownResult(),
    async execute({ template, dir, out, map, force }) {
      try {
        let pageMap = {}
        if (map) {
          pageMap = JSON.parse(map)
          if (!pageMap || typeof pageMap !== 'object' || Array.isArray(pageMap)) return '✗ map 必须是 JSON 对象：{"模板页号": "deck 页号"}'
        }
        const ctx0 = await loadCtx(dir)
        // 只对**实际会写入模板的 deck 页**过门禁：与 surgicalPatch 同一套生效 map（参数优先，其次 deck.yaml.surgicalMap，否则序号对齐）；
        // deck 多出的页不会写入、模板多出的页原样保留；patch 也不嵌入 deck 媒体（不检查缺失媒体）。
        const tplZip = zipRead(await readFile(template))
        const tplOrder = slideOrderOf(tplZip)
        const effMap = Object.keys(pageMap).length ? pageMap : (ctx0.deck?.surgicalMap ?? {})
        const used = new Set()
        for (let ti = 0; ti < tplOrder.length; ti++) {
          const pn = effMap[ti + 1] !== undefined ? Number(effMap[ti + 1]) : (ti < ctx0.pages.length ? ti + 1 : null)
          if (Number.isFinite(pn) && pn >= 1 && pn <= ctx0.pages.length) used.add(pn)
        }
        const gate = await runExportGate(ctx0, dir, { pageFilter: [...used], checkMedia: false })
        if (!gate.ok && force !== true) return gateFailureText(gate, { action: '手术替换' })
        const forced = !gate.ok && force === true ? forcedExportNote(gate) : ''
        // out 的路径解析统一在库层（相对路径相对 deckDir；绝对路径原样）——2026-10-23 P1：
        // 旧实现把用户给的相对 out 直接丢给 writeFile，落点变成宿主进程 cwd（可能是 harness/profile 目录）。
        const r = await surgicalPatch({ template, deckDir: dir, out, map: pageMap })
        const lines = [
          forced ? `⚠ 已强制手术完成（未通过门禁，不应交付）：${r.out}（模板 ${r.templateSlides} 页 / deck ${r.deckPages} 页）` : `✓ 手术完成：${r.out}（模板 ${r.templateSlides} 页 / deck ${r.deckPages} 页）`,
          '',
          '页处理：',
          ...r.pages.map((p) => `  - 模板第 ${p.index} 页 [${p.action}]${p.fields ? ` 替换字段 ${p.fields}${p.cleared ? `（含清空 ${p.cleared}）` : ''}` : ''}${p.tableCells ? ` 表格 cell ${p.tableCells}` : ''}${p.note ? ` ${p.note}` : ''}`),
          `替换统计：文本字段 ${r.fields} / 表格 cell ${r.tableCells}`,
          `完整性验证（未手术条目解包内容 sha256 与模板一致性）：${r.verify.identical}/${r.verify.total} ✓${r.verify.mismatched ? ` ✗ 不一致：${r.verify.details.join(', ')}` : ''}`,
          ...((r.unmatchedSlots?.length || r.unmatchedItems?.length) ? [`未匹配：模板槽 ${r.unmatchedSlots?.length ?? 0} 个 / deck 元素 ${r.unmatchedItems?.length ?? 0} 个（不会写入模板，详见警告）`] : []),
          ...(r.warnings.length ? ['', '⚠ 警告：', ...r.warnings.map((w) => `  - ${w}`)] : []),
          '',
          '下一步（可选）：ppt_visual 对成品 Office 真渲染审核（确认视觉 = 模板原样 + 内容已换）。',
        ]
        if (forced) lines.splice(1, 0, forced.trim())
        return lines.join('\n')
      } catch (error) {
        return `✗ 手术失败：\n${errText(error)}`
      }
    },
  })

  reg({
    name: 'ppt_status',
    description: '查看工作流状态（任务类型/阶段/暂停点/页状态/引擎/质量模式）',
    parameters: { dir: { type: 'string', description: 'deck 项目目录（可选）' } },
    output: markdownResult(),
    async execute({ dir }) {
      if (!dir) return '未指定项目目录（--dir）。'
      const pr = await loadProjectDiag(dir)
      const proj = pr.state
      const lines = [
        `任务类型: ${proj.taskType ?? 'unknown'}`,
        `阶段: ${proj.stage ?? '未开始'}`,
        `质量模式: ${proj.quality}`,
        `引擎: ${proj.engine ?? '（未记录）'}`,
        `暂停点: ${proj.pauseAfter.length ? proj.pauseAfter.join(', ') : '无'}`,
        `页状态: ${Object.keys(proj.pages ?? {}).length ? JSON.stringify(proj.pages) : '无'}`,
      ]
      // 状态文件坏了必须说出来（否则"质量模式: standard"看起来是用户设的，其实是回落）
      if (pr.error) lines.push(`⚠ ${pr.error}——以上为默认值，不是你的设置`)
      return lines.join('\n')
    },
  })

  reg({
    name: 'ppt_media',
    description: '读取图片物理规格（宽高/格式，程序化，无需视觉模型）；用于布局计算与素材 manifest',
    parameters: { files: { type: 'array', items: { type: 'string' }, required: true, description: '图片绝对路径列表' } },
    output: markdownResult(),
    async execute({ files }) {
      const out = []
      for (const f of files ?? []) {
        try {
          const data = await readFile(f)
          const info = imageInfo(data)
          out.push(`${f} → ${info.format} ${info.width}×${info.height}px`)
        } catch (error) {
          out.push(`${f} → 读取失败：${error?.message ?? error}`)
        }
      }
      return out.join('\n')
    },
  })
}

async function listPreviewFiles(dir) {
  const files = await readdir(join(dir, 'preview'))
  const html = files.filter((f) => f.endsWith('.html') && f !== 'deck.html').sort().map((f) => join(dir, 'preview', f))
  return { html }
}

export async function shotOne(edge, htmlPath, outPng, size, scale) {
  await mkdir(dirname(outPng), { recursive: true })
  const url = pathToFileURL(htmlPath).href
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-ppt-shot-'))
  let child = null
  let timer = null
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      child = spawn(edge, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        // Edge 159+ 的 compat-layer 重启动会让父进程抢跑 exit 0（截图还没写完）；跳过它，等真正出图再退出
        '--edge-skip-compat-layer-relaunch',
        '--hide-scrollbars', '--force-device-scale-factor=' + scale,
        `--user-data-dir=${profileDir}`, '--disk-cache-size=1', '--disable-application-cache',
        `--window-size=${size.width},${size.height}`,
        `--screenshot=${outPng}`,
        url,
      ], { stdio: 'ignore', windowsHide: true })
      const finish = (fn, value) => {
        if (timer) { clearTimeout(timer); timer = null }
        fn(value)
      }
      child.on('exit', (code) => finish(code === 0 ? resolvePromise : rejectPromise, code === 0 ? undefined : new Error(`Edge 退出码 ${code}`)))
      child.on('error', (e) => finish(rejectPromise, e))
      timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 进程可能已退出 */ }
        finish(rejectPromise, new Error('Edge 截图超时'))
      }, 60000)
    })
  } finally {
    if (timer) { clearTimeout(timer); timer = null }
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* 进程可能已退出 */ }
    }
    await rm(profileDir, { recursive: true, force: true }).catch(() => {})
  }
}

function findEdge() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ]
  for (const c of candidates) if (existsSync(c)) return c
  return null
}

/** 数字审阅补充：从已导出的 pptx XML 读取精确几何（引擎无关快照的“产物档”）。 */
async function snapshotPptxShapes(dir) {
  const out = join(dir, 'out.pptx')
  if (!existsSync(out)) return ''
  try {
    const { zipRead } = await import('./zips.js')
    const { parseXml, first, allText } = await import('./xmljs.js')
    const buf = await readFile(out)
    const files = zipRead(buf)
    let n = 0
    for (let i = 1; files.has(`ppt/slides/slide${i}.xml`); i++) {
      const slide = parseXml(files.get(`ppt/slides/slide${i}.xml`).toString('utf8'))
      const spTree = first(first(slide, 'cSld'), 'spTree')
      n += (spTree?.children ?? []).filter((c) => ['sp', 'pic', 'graphicFrame', 'cxnSp'].includes(c.tag)).length
    }
    return `产物快照（pptx XML）：${n} 个顶层形状（参与导出几何与中间层一致性）`
  } catch {
    return ''
  }
}

/**
 * audit 档导出回读断言（D2 决定，v0.3.2）：页数 / 尺寸 / 最小字号 ≥ minFontSize。
 * 产物档（XML 权威坐标）与中间层一致性校验；audit 档自动追加到导出报告。
 */
async function auditExportCheck(ctx, file, minFontSize) {
  try {
    const { zipRead } = await import('./zips.js')
    const buf = await readFile(file)
    const parts = zipRead(buf)
    let slideCount = 0
    let minSz = Infinity
    for (let i = 1; parts.has(`ppt/slides/slide${i}.xml`); i++) {
      slideCount++
      const xml = parts.get(`ppt/slides/slide${i}.xml`).toString('utf8')
      for (const m of xml.matchAll(/sz="(\d+)"/g)) {
        const v = Number(m[1])
        if (v < minSz) minSz = v
      }
    }
    const pres = parts.get('ppt/presentation.xml')?.toString('utf8') ?? ''
    const cx = Number(pres.match(/cx="(\d+)"/)?.[1] ?? 0)
    const cy = Number(pres.match(/cy="(\d+)"/)?.[1] ?? 0)
    const sizeOk = cx === ctx.size.width * 12700 && cy === ctx.size.height * 12700
    const fontText = minFontSize == null ? '—' : `${minSz / 100}pt ≥ ${minFontSize}pt`
    const fontNote = minFontSize == null ? '（无强制下限——下限按用户指令）' : ''
    const fontOk = minFontSize == null ? true : minSz / 100 >= minFontSize
    const pagesOk = slideCount === ctx.pages.length
    const lines = [
      `audit 回读断言（产物 OOXML）：页数 ${slideCount}/${ctx.pages.length} ${pagesOk ? '✓' : '✗'}；尺寸 ${(cx / 12700).toFixed(0)}×${(cy / 12700).toFixed(0)}pt（期望 ${ctx.size.width}×${ctx.size.height}）${sizeOk ? '✓' : '✗'}；最小字号 ${fontText}（下限 ${minFontSize != null ? minFontSize + 'pt' : '未设置'}）${fontOk ? '✓' : '✗'}${fontNote}`,
    ]
    return { ok: pagesOk && sizeOk && fontOk, text: lines.join('\n') }
  } catch (e) {
    return { ok: false, text: `audit 回读断言失败（无法校验产物）：${e?.message ?? e}` }
  }
}

function errText(error) {
  if (error instanceof PptError) return error.messages.map((m) => `  - ${m}`).join('\n')
  return `  - ${error?.message ?? String(error)}`
}

/** 统计目录内 PNG 数（模板整页参考计数）。 */
async function countPng(dir) {
  try {
    return (await readdir(dir)).filter((f) => /\.png$/i.test(f)).length
  } catch {
    return 0
  }
}
