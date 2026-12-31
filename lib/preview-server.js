/**
 * PPT 预览服务（需求 A「对话内看 PPT」，v0.6.0）：
 * host 侧：webServer 注册 `/ppt-preview/` 前缀路由，静态服务于"预览根"。
 * - 预览根 = `<dshHome>/ppt-studio/preview/<token>/`：pages/（render 的 html）+ media/（deck 媒体）。
 *   render 输出的 html 引用 `../media/`（相对 deck 根）→ 预览根内 pages/../media/ 恰好解析。
 *   **路径每次调用求值**（认 `DSH_HOME`；见 src/home.js 的口径统一说明）。
 * - URL 为同源相对路径（/ppt-preview/<token>/pages/deck.html）：GUI 页面本身就在 host 上，
 *   点击/iframe 均同源，不依赖端口探测。
 *
 * 2026-12-31 安全加固：
 * - token 改为 128-bit random（不再由目录 md5 推导，不可预测）；旧 md5 链接不再服务；
 * - .meta.json 移出被服务根（previewRoot/<token>.meta.json），并拒绝所有点文件/点路径段访问；
 * - previewFileFor 增加 realpath 包含校验 + 拒绝 symlink；
 * - handler 只允许 GET/HEAD，统一加 nosniff / Referrer-Policy / CSP；
 * - buildPreview 按 deck 串行 + staging 目录完成后一次 rename 发布；tokens Map LRU 上限并清理旧根。
 */
import { mkdir, rm, copyFile, cp, readFile, stat, rename, writeFile } from 'node:fs/promises'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, dirname, extname, normalize, resolve, relative, sep, isAbsolute } from 'node:path'
import { randomBytes } from 'node:crypto'
import { pptStudioDir } from './home.js'
import { resolveDeck } from './pptd/schema.js'
import { renderDeck } from './pptd/render-html.js'

/** 预览根（调用时求值）。 */
export function previewRoot() { return join(pptStudioDir(), 'preview') }
const tokens = new Map() // token -> previewRoot（LRU）
export const PREVIEW_TOKEN_LIMIT = 24
const TOKEN_RE = /^[a-f0-9]{32}$/

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
}

function isPathInside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

const metaPathOf = (token) => join(previewRoot(), `${token}.meta.json`)

/** 只清理本插件预览根内、token 形状合法且非 symlink 的目录与其元数据。 */
async function removePreviewRoot(token) {
  if (!TOKEN_RE.test(token)) return
  const root = resolve(previewRoot(), token)
  if (!isPathInside(previewRoot(), root)) return
  try {
    const st = lstatSync(root)
    if (st.isDirectory() && !st.isSymbolicLink()) await rm(root, { recursive: true, force: true })
  } catch { /* 目录不存在 */ }
  await rm(metaPathOf(token), { force: true }).catch(() => {})
}

/** 记录 token（LRU）：超过上限淘汰最旧条目并删除其预览根/元数据。 */
async function rememberToken(token, root) {
  if (tokens.has(token)) tokens.delete(token)
  tokens.set(token, root)
  while (tokens.size > PREVIEW_TOKEN_LIMIT) {
    const oldest = tokens.keys().next().value
    tokens.delete(oldest)
    await removePreviewRoot(oldest)
  }
}

const buildLocks = new Map()
async function withBuildLock(key, fn) {
  const prev = buildLocks.get(key) ?? Promise.resolve()
  let unlock
  const gate = new Promise((resolveFn) => { unlock = resolveFn })
  const tail = prev.then(() => gate)
  buildLocks.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    unlock()
    if (buildLocks.get(key) === tail) buildLocks.delete(key)
  }
}

/**
 * 构建预览根并分配 token。返回 { token, url, pages, previewRoot }。
 * render 复用预览管道（preview/*.html + layout.json），再拷贝到隔离预览根。
 * 同一 deck 的并发构建串行；先写 staging，全部完成后 rename 发布，最后写元数据。
 */
export async function buildPreview(dir) {
  return withBuildLock(resolve(dir), async () => {
    const ctx = await resolveDeck(dir)
    const r = await renderDeck(ctx, {})
    const token = randomBytes(16).toString('hex')
    const root = join(previewRoot(), token)
    const staging = join(previewRoot(), `.staging-${token}-${randomBytes(4).toString('hex')}`)
    let published = false
    try {
      await mkdir(join(staging, 'pages'), { recursive: true })
      for (const f of r.htmlFiles) {
        await copyFile(join(dir, 'preview', f), join(staging, 'pages', f))
      }
      await copyFile(join(dir, 'preview', 'deck.html'), join(staging, 'pages', 'deck.html'))
      // media（含页面背景图与**子目录**；html 以 ../media/ 引用）
      // 2026-09-26 修复：旧实现只 readdir 顶层再逐个 copyFile —— 目录条目会被当文件拷（EISDIR）。
      // 安全：跳过 deck/media 里的符号链接，避免把根外文件内容拷进预览根。
      const mediaSrc = join(dir, 'media')
      if (existsSync(mediaSrc)) {
        await cp(mediaSrc, join(staging, 'media'), {
          recursive: true,
          filter: (src) => {
            try { return !lstatSync(src).isSymbolicLink() } catch { return false }
          },
        })
      }
      await rename(staging, root)
      published = true
      await writeFile(metaPathOf(token), JSON.stringify({ sourceDir: dir, token }))
      await rememberToken(token, root)
    } catch (e) {
      await rm(staging, { recursive: true, force: true }).catch(() => {})
      if (published) await rm(root, { recursive: true, force: true }).catch(() => {})
      await rm(metaPathOf(token), { force: true }).catch(() => {})
      throw e
    }
    return {
      token,
      url: `/ppt-preview/${token}/pages/${r.htmlFiles[0]}`,
      overviewUrl: `/ppt-preview/${token}/pages/deck.html`,
      pages: r.htmlFiles.length,
      previewRoot: root,
    }
  })
}

/** token → 预览根（内存 LRU 优先；miss 时从 previewRoot/<token>.meta.json 恢复并回填）。 */
async function resolveToken(token) {
  if (!TOKEN_RE.test(token)) return null
  const root = join(previewRoot(), token)
  if (tokens.has(token)) {
    const r = tokens.get(token)
    tokens.delete(token)
    tokens.set(token, r)
    return r
  }
  try {
    const meta = JSON.parse(await readFile(metaPathOf(token), 'utf8'))
    if (!meta?.sourceDir || meta?.token !== token || !existsSync(root)) return null
    await rememberToken(token, root)
    return root
  } catch { /* miss */ }
  return null
}

/**
 * 装配双源（注入器 registry 恢复 + agent preset 行挂载）可能同时挂载本插件——
 * 「duplicate /ppt-preview」崩溃的根因（时序竞态）。路由注册幂等化，**双重防线**：
 * ① **以 webServer 前缀表为皇帝位**——注册前先查表：已有 /ppt-preview（无论谁注册的、
 *    refcount 状态如何）→ 跳过注册（只计数）；防任何时序的双注册。
 * ② refcount 管理（globalThis，跨模块实例共享；双源经 junction/真实路径可能是两个
 *    ESM 实例，模块级变量不可靠）。
 * **v0.14.5 补**：卸载器 u() 是异步的（u() 返回 Promise，未 await 会导致"卸载未完成时
 * 新注册 → duplicate"——v0.14.4 取消路径实测复现）；卸载路径全部 await。
 */
const ROUTE_REG = globalThis.__pptRouteReg ?? { count: 0, unreg: null }
globalThis.__pptRouteReg = ROUTE_REG

/** 卸载决策：count 归零且有卸载器 → await 卸载（失败保留残留，由表判据挡住重复注册）。 */
async function releaseRouteWhenZero() {
  if (ROUTE_REG.count === 0 && ROUTE_REG.unreg) {
    const u = ROUTE_REG.unreg
    ROUTE_REG.unreg = null
    try { await u() } catch { /* 幂等；残留由注册前表判据兜底 */ }
  }
}

/**
 * 调用 `webServer.register` 并**归一化**它的返回值与异常。
 *
 * 真契约（2026-09-26 实测 DSH 0.1.7-rc.2，源码 `dsh-host-webserver/lib/index.js:177-184`）：
 * register 是**同步**方法 —— 成功返回 disposer **函数**，重复注册**同步抛错**（不是 Promise！）。
 * 这里吃三种返回形态：同步函数 / Promise<函数> / `{dispose()}` 对象；同步抛错归一成 `{ thrown }`
 * （不向外抛：预览只是附加能力，不该让插件整体装不上）。
 */
function attemptRegister(ws, makeRoute) {
  try {
    return { value: ws.register(makeRoute()) }
  } catch (error) {
    return { thrown: error }
  }
}

/** 注册预览路由（返回 disposer；无 webServer 环境返回 null）。 */
export function registerPreviewRoute(ctx) {
  const ws = ctx.get('webServer')
  if (!ws) return null
  const hasRoute = () => (ws.prefixes?.has?.('/ppt-preview') ?? false) === true
  if (hasRoute() || ROUTE_REG.count > 0) {
    // 幂等分支：表已注册（任何来源）或本组已发起注册 → 只计数，不重复注册
    ROUTE_REG.count++
    return ctx.effect(() => () => { ROUTE_REG.count--; void releaseRouteWhenZero() }, 'ppt-studio: preview route (ref)')
  }
  let cancelled = false
  const reg = attemptRegister(ws, () => ({
    kind: 'prefix',
    path: '/ppt-preview', // prefix 语义：path 不带尾斜杠（实测：带斜杠不命中）
    async handler(req, res) {
      try {
        const method = String(req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
          res.writeHead(405, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' })
          res.end('method not allowed')
          return
        }
        const u = new URL(req.url ?? '/', 'http://localhost') // 仅作为解析相对路径的基准，不用于输出
        const m = u.pathname.match(/^\/ppt-preview\/([a-zA-Z0-9-]+)\/(.*)$/)
        if (!m) return notFound(res)
        const root = await resolveToken(m[1])
        const file = root ? previewFileFor(root, m[2]) : null
        if (!file || !existsSync(file)) return notFound(res)
        const st = await stat(file)
        if (st.isDirectory()) return notFound(res)
        const buf = await readFile(file)
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        })
        if (method === 'HEAD') res.end()
        else res.end(buf)
      } catch {
        res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('preview error')
      }
    },
  }))
  if (reg.thrown) {
    // 重复注册（并发装配的另一路已抢先注册）⇒ 按上方表判据语义：只计数，不再注册。
    ROUTE_REG.count++
    return ctx.effect(() => () => { ROUTE_REG.count--; void releaseRouteWhenZero() }, 'ppt-studio: preview route (dup)')
  }
  const unregPromise = Promise.resolve(reg.value).then(async (u) => {
    const dispose = typeof u === 'function' ? u : (u && typeof u.dispose === 'function' ? () => u.dispose() : null)
    if (cancelled) { if (dispose) { try { await dispose() } catch { /* 幂等 */ } } ; return null }
    ROUTE_REG.unreg = dispose
    return dispose
  }).catch(() => null)
  ROUTE_REG.count++
  // 同上：cb 立即执行、返回值是 disposer —— 清理逻辑必须包在**返回的函数**里。
  return ctx.effect(() => () => {
    ROUTE_REG.count--
    if (cancelled) return
    if (ROUTE_REG.unreg) { void releaseRouteWhenZero(); return }
    cancelled = true
    unregPromise.then(() => releaseRouteWhenZero())
  }, 'ppt-studio: preview route')
}

/**
 * 把 `/ppt-preview/<token>/` 之后的**原始请求路径**解析成预览根内的文件；越界或畸形编码返回 null。
 * 抽成导出函数是为了可单测（smoke §54 直接断言，不必起 HTTP）。
 *
 * 2026-12-31 安全：
 * - 拒绝任何点路径段（含 .meta.json、.、..）与绝对路径/盘符；
 * - 已存在目标做 realpath 包含校验，拒绝指向预览根外的 symlink（也拒绝目标本身是 symlink）；
 * - 目标不存在时仍返回根内路径（调用方 existsSync 判 404），保持可单测的纯路径语义；
 * - 原 2026-09-26 修复保留：decodeURIComponent 一次 + 只拦真正的 .. 路径段，不误杀 a..b.png。
 */
export function previewFileFor(root, rawRel) {
  let decoded = String(rawRel ?? '')
  try { decoded = decodeURIComponent(decoded) } catch { return null }
  if (decoded.includes('\0')) return null
  const rawSegs = decoded.split(/[/\\]+/)
  if (rawSegs.some((seg) => seg.startsWith('.'))) return null
  if (rawSegs.some((seg) => seg === '..')) return null
  const norm = normalize(decoded).replace(/^([/\\])+/, '')
  if (!norm) return null
  if (isAbsolute(norm) || /^[a-zA-Z]:/.test(norm)) return null
  if (norm.split(/[/\\]+/).some((seg) => seg.startsWith('.'))) return null
  const candidate = join(root, norm)
  if (!isPathInside(root, candidate)) return null
  if (!existsSync(candidate)) return candidate
  try {
    if (lstatSync(candidate).isSymbolicLink()) return null
    const rootReal = realpathSync(root)
    const fileReal = realpathSync(candidate)
    if (!isPathInside(rootReal, fileReal)) return null
  } catch { return null }
  return candidate
}

function notFound(res) {
  res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('not found')
}
