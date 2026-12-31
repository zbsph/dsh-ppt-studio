/**
 * 一键声明（反馈 D2 ★★）：把警告级未声明重叠对写入页面 expectedOverlaps。
 * - 保留源文件注释（parseDocument + setIn，不重排全文件）。
 * - 内容互压（content-collision）不会出现在 collectDeclarable 中，必须手工修复。
 */
import { readFile, writeFile } from 'node:fs/promises'
import YAML from 'yaml'
import { collectDeclarable } from './verify.js'

/** 按参与元素类型生成可读的机器理由（无显式 reason 时使用）。 */
function defaultReasonForPair(aEl, bEl) {
  const els = [aEl, bEl].filter(Boolean)
  const kind = (e) => e?.kind ?? e?.type
  if (els.some((e) => kind(e) === 'line')) return '连线/箭头跨越（autoDeclare：线穿过或覆盖承载面）'
  if (els.some((e) => kind(e) === 'image')) return '图片标注（autoDeclare：文字/内容叠在图片上）'
  if (els.some((e) => kind(e) === 'shape')) return '色块/承载面衬底（autoDeclare：内容叠在形状/底板上）'
  return '层叠承载/装饰重叠（autoDeclare：设计意图待复核）'
}

/**
 * @param ctx    resolveDeck 结果（pages[].file 为页面 yaml 绝对路径）
 * @param layout renderDeck 的 layout（pages[] 含 elements/expectedOverlaps/size）
 * @param opts   {reason?: string | ((pair, elementsById) => string)} 写入新声明的 reason；缺省按元素类型生成
 * @returns [{ page, added }]
 */
export async function applyAutoDeclare(ctx, layout, opts = {}) {
  const added = []
  const fixedReason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : null
  const reasonFn = typeof opts.reason === 'function' ? opts.reason : null
  for (const pageL of layout.pages) {
    const pairs = collectDeclarable(pageL, layout.size)
    if (!pairs.length) continue
    const file = ctx.pages[pageL.index].file
    const text = await readFile(file, 'utf8')
    const doc = YAML.parseDocument(text)
    const data = doc.toJS() ?? {}
    const list = Array.isArray(data.expectedOverlaps) ? data.expectedOverlaps : []
    const pairKey = (a, b) => [String(a), String(b)].sort().join('×')
    // 兼容旧 pair 写法（数字/未字符串化）：只用于比较，不改写既有条目。
    const exSet = new Set(list.filter((p) => p && Array.isArray(p.pair) && p.pair.length === 2).map((p) => pairKey(p.pair[0], p.pair[1])))
    const elementsById = new Map((pageL.elements ?? []).map((e) => [String(e.id), e]))
    const newItems = []
    for (const [a, b] of pairs) {
      const k = pairKey(a, b)
      if (exSet.has(k)) continue
      exSet.add(k)
      const reason = reasonFn
        ? String(reasonFn([a, b], elementsById))
        : (fixedReason || defaultReasonForPair(elementsById.get(String(a)), elementsById.get(String(b))))
      newItems.push({ pair: [a, b], reason })
    }
    if (!newItems.length) continue
    // **保留既有声明对象全部字段（尤其 reason）与 YAML 注释**：不能把 list 重建成仅 {pair}，
    // 也不能用 setIn 整体替换序列（会丢掉旧条目上的注释/锚点/额外字段）。
    // 只在已有 YAMLSeq 上 push 新节点；仅当 expectedOverlaps 尚不存在时才 setIn 创建。
    const seqNode = doc.get('expectedOverlaps', true)
    if (YAML.isSeq(seqNode)) {
      for (const it of newItems) {
        const node = doc.createNode({ pair: it.pair, reason: it.reason })
        if (seqNode.flow) node.flow = true
        seqNode.items.push(node)
      }
    } else {
      doc.setIn(['expectedOverlaps'], doc.createNode([...list, ...newItems]))
    }
    await writeFile(file, String(doc))
    const pairsDetail = [
      ...list.filter((p) => p && Array.isArray(p.pair) && p.pair.length === 2).map((p) => ({
        pair: [String(p.pair[0]), String(p.pair[1])],
        reason: typeof p.reason === 'string' ? p.reason : '',
        isNew: false,
      })),
      ...newItems.map((it) => ({ pair: it.pair, reason: it.reason, isNew: true })),
    ]
    // 保留旧字段 page/added/file（added 仍为本次新增数量）；新增 pairs 明细供 tools 展示。
    added.push({ page: pageL.index + 1, added: newItems.length, file, pairs: pairsDetail })
  }
  return added
}
