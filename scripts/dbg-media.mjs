import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { verifyDeck } from '../lib/verify.js'

// 开发调试脚本（随 scripts/ 发布，但不是运行时入口）；layout 路径经环境变量覆盖，缺省指向仓库内生成物
const layout = process.env.DBG_LAYOUT ?? fileURLToPath(new URL('../examples/overlap-smoke/preview/layout.json', import.meta.url))
const l = JSON.parse(await readFile(layout, 'utf8'))
console.log(JSON.stringify(l.pages[0].elements.map((e) => ({ id: e.id, kind: e.kind, role: e.role, b: e.bounds })), null, 1))
const v = verifyDeck(l)
console.log(v.text)
