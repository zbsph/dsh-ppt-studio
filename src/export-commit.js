/**
 * 导出提交事务 helpers（1.3.0 A3）：临时文件 → 后置校验 → 成功才原子改名；失败进唯一调试路径。
 * 纯文件操作，无新运行时依赖；供 ppt_export 与单元测试共用。
 */
import { existsSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (e) {
      if (attempt < 10 && RETRY_CODES.has(e?.code)) {
        await sleep(25 * (attempt + 1))
        continue
      }
      throw e
    }
  }
}

/** 与 export-pptx.js 同语义：绝对路径原样，相对路径相对 deck 目录。 */
export function resolveExportPath(dir, out) {
  const s = typeof out === 'string' && out.trim() ? out : 'out.pptx'
  return isAbsolute(s) ? s : join(dir, s)
}

/** 唯一临时路径（同目录、隐藏、.pptx 结尾；不触碰最终路径）。 */
export function makeTempExportPath(finalPath) {
  const dir = dirname(finalPath)
  let base = basename(finalPath).replace(/\.pptx$/i, '') || 'out'
  base = base.replace(/[\\/:*?"<>|]/g, '_')
  for (;;) {
    const p = join(dir, `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp.pptx`)
    if (!existsSync(p)) return p
  }
}

function stampLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 失败/未通过时的调试路径：<stem>.UNVERIFIED-<timestamp>.pptx；不覆盖旧文件/旧好稿。 */
export function makeQuarantinePath(finalPath) {
  const dir = dirname(finalPath)
  const raw = basename(finalPath)
  const ext = extname(raw)
  let stem = ext ? raw.slice(0, -ext.length) : raw
  if (!stem) stem = 'out'
  const stamp = stampLocal()
  let n = 1
  for (;;) {
    const suffix = n === 1 ? '' : `-${n}`
    const candidate = join(dir, `${stem}.UNVERIFIED-${stamp}${suffix}.pptx`)
    if (!existsSync(candidate)) return candidate
    n++
  }
}

/** 成功：原子改名到请求的最终路径（替换旧的成功产物，与旧行为一致）。 */
export async function commitTempExport(tempPath, finalPath) {
  await renameWithRetry(tempPath, finalPath)
  return finalPath
}

/** 非 force 后置校验未通过：改名为唯一调试路径；finalPath（及旧好稿）保持不变。 */
export async function quarantineTemp(tempPath, finalPath) {
  const q = makeQuarantinePath(finalPath)
  await renameWithRetry(tempPath, q)
  return q
}

/** 清理临时产物（best effort）；不碰 final/debug。 */
export async function removeTempExport(tempPath) {
  if (!tempPath) return
  await rm(tempPath, { force: true }).catch(() => {})
}
