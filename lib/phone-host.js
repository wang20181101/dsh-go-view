/**
 * 手机主机 · 让电脑访问手机上的 DSH
 *
 * 在手机的 DSH Go「本机引擎」里运行本插件后，它会把只监听手机回环地址的
 * DSH 网页版反向代理到局域网，让电脑浏览器打开 http://<手机IP>:3081 就能
 * 看到手机上的 DSH 对话、工作区和模型。
 *
 * 反向代理必须做对的三件事（思路参考了 MIT 许可的 @xiazhi88/dshgo）：
 *   1. 把入站 Host/Origin 改写成手机上的回环 authority：DSH 的 /api 有
 *      Host/Origin 栅栏，会话 cookie 也绑定 authority。
 *   2. 首次打开时自动补一次网页版的启动令牌：用户不用从手机上复制长期
 *      登录链接，浏览器正常打开地址就能换取自己的会话 cookie。
 *   3. 给 http://<手机IP> （非安全上下文）补 crypto.randomUUID /
 *      AbortSignal.any 两个 polyfill，否则网页版的 RPC 连接会失败。
 *
 * 安全提示：这会把一台可执行命令的 DSH 主机暴露给同一局域网。插件没有
 * 访问密码，只在可信 Wi-Fi 使用，不要把端口转发到公网。
 */
import { createServer, request as httpRequest } from 'node:http'
import fs from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import path from 'node:path'
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib'
import { createPhoneGateway } from './phone-gateway.js'

export const name = 'dshgo-phone-host'
export const inject = ['webServer']

const INFO_PATH = '/__dshgo_phone_host__/info'
const LOGIN_PATH = '/__dshgo_phone_host__/login'
const PAIR_PATH = '/__dshgo_phone_host__/pair'
const COOKIE_PREFIX = 'dsh-auth-'
const INJECT_MARK = 'dshgo-phone-host-polyfill'
const DEFAULT_PORT = 3081
const PORT_ATTEMPTS = 10
const MAX_HTML_BYTES = 8 * 1024 * 1024

// 实验性网关 PoC：仅在手机端插件进程内存在；桌面版不走这里。
let pairingGateway

/**
 * 页面级 polyfill。DSH 的连接层会用 crypto.randomUUID 生成 RPC id，
 * 旧 WebView 还缺 AbortSignal.any；这两个在 http://<IP> 里都需要补。
 * 只在缺失时定义，不覆盖浏览器原生实现。
 * 改编自 @xiazhi88/dshgo（MIT），见 LICENSES/dshgo-MIT.txt。
 */
export const POLYFILL = `<script ${INJECT_MARK}="1">(function(){
try{
  if(self.crypto&&!self.crypto.randomUUID){
    self.crypto.randomUUID=function(){
      var b=new Uint8Array(16);self.crypto.getRandomValues(b);
      b[6]=b[6]&15|64;b[8]=b[8]&63|128;
      var h='';for(var i=0;i<16;i++){var x=b[i].toString(16);h+=x.length<2?'0'+x:x;
        if(i===3||i===5||i===7||i===9)h+='-';}
      return h;
    };
  }
}catch(e){}
try{
  if(self.AbortSignal&&!self.AbortSignal.any){
    self.AbortSignal.any=function(signals){
      var ctrl=new AbortController(),list=Array.prototype.slice.call(signals||[]),done=false;
      function stop(s){if(done)return;done=true;try{ctrl.abort(s&&s.reason)}catch(e){ctrl.abort()}}
      for(var i=0;i<list.length;i++){
        if(list[i].aborted){stop(list[i]);break}
        list[i].addEventListener('abort',(function(s){return function(){stop(s)}})(list[i]),{once:true});
      }
      return ctrl.signal;
    };
  }
}catch(e){}
})();</script>`

/** 本机所有非回环 IPv4 地址，用来告诉电脑该打开哪个地址。 */
export function lanAddresses() {
  const out = []
  try {
    for (const list of Object.values(networkInterfaces() ?? {})) {
      for (const item of list ?? []) {
        if (item.family === 'IPv4' && !item.internal) out.push(item.address)
      }
    }
  } catch {
    // 取不到网卡地址不是致命错误。
  }
  return out
}

/** 查找经验库目录（ai-experience 仓库的本地克隆）。 */
export function resolveExperienceDir(customDir = '') {
  const candidates = [
    customDir,
    process.env.DSH_EXPERIENCE_DIR || '',
    path.join(process.cwd(), 'ai-experience'),
    path.join(homedir(), 'workspace', 'ai-experience'),
    '/root/workspace/ai-experience',
  ].filter(Boolean)
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'common')) || fs.existsSync(path.join(dir, '经验索引.md'))) return dir
    } catch {
      // 忽略不可读目录。
    }
  }
  return ''
}

function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  if (!m) return { fm: {}, body: text }
  const fm = {}
  for (const line of m[1].split('\n')) {
    const i = line.indexOf(':')
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim()
  }
  return { fm, body: m[2] }
}

function cleanValue(value) {
  return String(value ?? '').replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').trim()
}

/** 读取 格式规范.md 的分类规范表（英文主题词 → 中文含义）。 */
function loadCategoryLabels(dir) {
  const labels = new Map()
  try {
    const text = fs.readFileSync(path.join(dir, '格式规范.md'), 'utf8')
    const start = text.indexOf('## 分类规范')
    if (start < 0) return labels
    const rest = text.slice(start)
    const end = rest.indexOf('\n## ', 4)
    const section = end >= 0 ? rest.slice(0, end) : rest
    for (const line of section.split('\n')) {
      const m = /^\|\s*`([a-z0-9-]+)`\s*\|\s*([^|]+?)\s*\|/.exec(line)
      if (m) labels.set(m[1], m[2].trim())
    }
  } catch {
    // 没有格式规范时用英文主题词。
  }
  return labels
}

/** 扫描经验库全部条目（各 AI 目录下的 .md，按 frontmatter 的 category 分组）。 */
export function loadExperienceEntries(dir) {
  const labels = loadCategoryLabels(dir)
  const entries = []
  let subdirs = []
  try {
    subdirs = fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'scripts' && entry.name !== 'node_modules')
      .map((entry) => entry.name)
  } catch {
    return { labels, entries }
  }
  for (const sub of subdirs) {
    const folder = path.join(dir, sub)
    let files = []
    try {
      files = fs.readdirSync(folder).filter((f) => f.endsWith('.md') && f !== '说明.md' && f !== 'README.md')
    } catch {
      continue
    }
    for (const file of files) {
      const full = path.join(folder, file)
      let text = ''
      try {
        text = fs.readFileSync(full, 'utf8')
      } catch {
        continue
      }
      const { fm, body } = parseFrontmatter(text)
      const title = cleanValue(fm.title) || (/^#\s+(.+)$/m.exec(body) ?? [])[1]?.trim() || file.replace(/\.md$/, '')
      const category = cleanValue(fm.category) || 'general'
      entries.push({
        id: cleanValue(fm.id) || file.replace(/\.md$/, ''),
        title,
        category,
        label: labels.get(category) || category,
        dir: sub,
        file,
        full,
      })
    }
  }
  return { labels, entries }
}

function isHtml(contentType) {
  return String(contentType ?? '').toLowerCase().includes('text/html')
}

function acceptsHtml(accept) {
  return typeof accept === 'string' && accept.includes('text/html')
}

function decodeBody(buf, encoding) {
  switch (String(encoding ?? '').toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return gunzipSync(buf)
    case 'deflate':
      return inflateSync(buf)
    case 'br':
      return brotliDecompressSync(buf)
    default:
      return buf
  }
}

/** 把 polyfill 插到 <head> 后（页面自己的脚本之前）；没有 head 就放最前面。 */
export function injectPolyfill(html) {
  if (html.includes(INJECT_MARK)) return html
  const match = /<head[^>]*>/i.exec(html)
  if (match) {
    const at = match.index + match[0].length
    return html.slice(0, at) + POLYFILL + html.slice(at)
  }
  return POLYFILL + html
}

async function beginHostPairing() {
  // 手机 DSH Go 的 Agent Host 内嵌在桥接里，没有 host.json/独立网关。
  // PoC 直接在插件进程内复用电脑版 Gateway 协议生成真实可配对的 dshgo://pair 链接。
  if (pairingGateway) {
    try {
      const pairing = await pairingGateway.pair()
      if (!pairing?.link) return { ok: false, error: '手机主机网关没有生成配对链接' }
      return { ok: true, link: pairing.link, expires: pairing.expires ?? null, name: pairingGateway.state()?.name ?? '' }
    } catch (error) {
      return { ok: false, error: `手机主机网关启动失败：${error?.message ?? error}` }
    }
  }
  // 兼容电脑/独立 Agent Host：沿用 host.json + /dsh-go/v1/gateway。
  const hostFile = process.env.DSH_GO_AGENT_HOST_FILE || path.join(homedir(), '.dsh-go', 'agents', 'host.json')
  let host
  try {
    host = JSON.parse(await readFile(hostFile, 'utf8'))
  } catch {
    return { ok: false, error: '找不到手机本机的 Agent Host 配置（host.json）' }
  }
  if (typeof host?.url !== 'string' || typeof host?.token !== 'string' || !host.token) {
    return { ok: false, error: '手机本机 Agent Host 配置不完整' }
  }
  let response
  try {
    response = await fetch(`${host.url.replace(/\/$/, '')}/dsh-go/v1/gateway`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${host.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ action: 'pair' }),
      signal: AbortSignal.timeout(12000),
    })
  } catch (error) {
    return { ok: false, error: `连接手机本机 Agent Host 失败：${error?.message ?? error}` }
  }
  let state
  try {
    state = await response.json()
  } catch {
    state = null
  }
  if (!response.ok) {
    return { ok: false, error: `Agent Host 网关返回 HTTP ${response.status}${state?.error?.message ? `：${state.error.message}` : ''}` }
  }
  const pairing = state?.pairing
  if (typeof pairing?.link !== 'string' || !pairing.link.startsWith('dshgo://pair?')) {
    return { ok: false, error: 'Agent Host 没有返回配对链接' }
  }
  return { ok: true, link: pairing.link, expires: pairing.expires ?? null, name: state?.name ?? '' }
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 建立反向代理。可以不经过 DSH 直接创建，便于测试和单独使用。
 *
 * @param {object} options
 * @param {string} [options.upstreamHost] 上游 DSH 网页版地址，默认 127.0.0.1。
 * @param {number} options.upstreamPort 上游 DSH 网页版端口。
 * @param {string} [options.bind] 对外绑定地址，默认 0.0.0.0。
 * @param {number} [options.startPort] 从哪个端口开始试，默认 3081。
 * @param {number} [options.maxAttempts] 端口被占时最多往后试几个。
 * @param {() => string} [options.launchToken] 读取当前 DSH 启动令牌。
 * @param {(message: string) => void} [options.warn] 警告日志。
 */
export function createPhoneHostProxy({
  upstreamHost = '127.0.0.1',
  upstreamPort,
  bind = '0.0.0.0',
  startPort = DEFAULT_PORT,
  maxAttempts = PORT_ATTEMPTS,
  launchToken = () => '',
  warn = () => {},
} = {}) {
  if (!Number.isInteger(upstreamPort) || upstreamPort <= 0) {
    throw new Error('upstreamPort is required')
  }
  const authority = `${upstreamHost}:${upstreamPort}`
  const state = { port: null, listening: false }

  function safeToken() {
    try {
      return launchToken() || ''
    } catch {
      return ''
    }
  }

  function loopbackHeaders(rawHeaders) {
    const headers = { ...rawHeaders }
    headers.host = authority
    // /api 的 Host/Origin 栅栏要求同源；缺 Origin 时上游放行。
    if (headers.origin !== undefined) headers.origin = `http://${authority}`
    // 覆盖客户端自带的同名头，避免伪造。
    headers['x-dshgo-phone-host-proxied'] = '1'
    return headers
  }

  function postUpstreamRpc(req, method, args) {
    return new Promise((resolve) => {
      try {
        const body = Buffer.from(JSON.stringify({
          type: 'client-request',
          rpcId: `phone-host-${Date.now()}`,
          method,
          payload: { args },
        }), 'utf8')
        const headers = loopbackHeaders(req.headers)
        headers['content-type'] = 'application/json'
        headers['content-length'] = String(body.length)
        headers['accept'] = 'application/json'
        headers['accept-encoding'] = 'identity'
        delete headers['transfer-encoding']
        const call = httpRequest({
          host: upstreamHost,
          port: upstreamPort,
          method: 'POST',
          path: `/api/${method}`,
          headers,
          agent: false,
        }, (up) => {
          const chunks = []
          up.on('data', (chunk) => chunks.push(chunk))
          up.on('end', () => {
            try {
              const raw = decodeBody(Buffer.concat(chunks), up.headers['content-encoding'])
              resolve(JSON.parse(raw.toString('utf8')))
            } catch {
              resolve(null)
            }
          })
        })
        call.on('error', () => resolve(null))
        call.end(body)
      } catch {
        resolve(null)
      }
    })
  }

  async function archivedSessionIdSet(req) {
    // 用一个不存在的会话读完整归档集合：有效会话不会被解档，也不会改动数据。
    const reply = await postUpstreamRpc(req, 'workspace/unarchiveSession', {
      request: { sessionId: 'session-00000000-0000-0000-0000-000000000000' },
    })
    const ids = reply?.result?.ok === true ? reply.result.value?.archivedSessionIds : null
    return Array.isArray(ids) ? new Set(ids) : null
  }

  const server = createServer((req, res) => {
    let parsed
    try {
      parsed = new URL(req.url ?? '/', `http://${authority}`)
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('bad request')
      return
    }

    // 自描述端点：电脑可用来发现地址；只含地址与端口，不含令牌。
    if (parsed.pathname === INFO_PATH) {
      sendJson(res, 200, {
        name: 'dshgo-phone-host',
        listening: state.listening,
        port: state.port,
        upstreamPort,
        addresses: state.listening
          ? lanAddresses().map((address) => `http://${address}:${state.port}`)
          : [],
        loginAvailable: Boolean(safeToken()),
      })
      return
    }

    // 手动重新登录：用当前启动令牌换一个新的浏览器会话 cookie。
    if (parsed.pathname === LOGIN_PATH) {
      const token = safeToken()
      if (!token) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end('DSH 的启动令牌暂时不可用，请确认网页版已启动后再试。')
        return
      }
      res.writeHead(302, {
        location: `/?token=${encodeURIComponent(token)}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      res.end()
      return
    }

    // 电脑端 go-view 用：请求手机本机 Agent Host 开始一次主机配对，并返回 dshgo://pair 链接。
    if (parsed.pathname === PAIR_PATH) {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'POST only' }))
        return
      }
      beginHostPairing()
        .then((result) => {
          if (!res.writableEnded) sendJson(res, result.ok ? 200 : 502, result)
        })
        .catch((error) => {
          if (!res.writableEnded) sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
        })
      return
    }

    const isRootNavigation =
      req.method === 'GET' &&
      parsed.pathname === '/' &&
      acceptsHtml(req.headers.accept)
    const isSessionList = req.method === 'POST' && parsed.pathname === '/api/session/list'
    const hasCookie = String(req.headers.cookie ?? '').includes(COOKIE_PREFIX)
    let path = req.url ?? '/'
    if (isRootNavigation && !hasCookie) {
      const token = safeToken()
      if (token) {
        parsed.searchParams.set('token', token)
        path = parsed.pathname + parsed.search
      }
    }

    const proxyReq = httpRequest(
      {
        host: upstreamHost,
        port: upstreamPort,
        method: req.method,
        path,
        headers: loopbackHeaders(req.headers),
        agent: false,
      },
      (upRes) => {
        const headers = { ...upRes.headers }
        if (!isHtml(headers['content-type']) && !isSessionList) {
          res.writeHead(upRes.statusCode ?? 502, headers)
          upRes.pipe(res)
          return
        }

        const chunks = []
        let size = 0
        upRes.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_HTML_BYTES) {
            // HTML 不应这么大；放弃注入，避免把内存吃光。
            res.writeHead(upRes.statusCode ?? 502, headers)
            res.end(Buffer.concat(chunks))
            upRes.destroy()
            return
          }
          chunks.push(chunk)
        })
        upRes.on('end', async () => {
          if (isSessionList) {
            try {
              const raw = decodeBody(Buffer.concat(chunks), headers['content-encoding'])
              const reply = JSON.parse(raw.toString('utf8'))
              const items = reply?.result?.ok === true ? reply.result.value?.items : null
              if (Array.isArray(items)) {
                const archived = await archivedSessionIdSet(req)
                reply.result.value.items = items.filter((item) => {
                  if (!item || typeof item !== 'object') return false
                  if (item.parentSessionId) return false // 手机 App 不显示子代理会话
                  if (item.blank === true) return false
                  if (archived?.has(item.sessionId)) return false // 与手机 App 一样隐藏已归档分支
                  return true
                })
                const body = Buffer.from(JSON.stringify(reply), 'utf8')
                delete headers['content-encoding']
                delete headers['content-length']
                delete headers['transfer-encoding']
                headers['content-length'] = String(body.length)
                headers['cache-control'] = 'no-store'
                res.writeHead(upRes.statusCode ?? 502, headers)
                res.end(body)
                return
              }
            } catch (error) {
              warn(`[dshgo-phone-host] 会话列表过滤失败，按原样返回：${error?.message ?? error}`)
            }
            res.writeHead(upRes.statusCode ?? 502, headers)
            res.end(Buffer.concat(chunks))
            return
          }
          try {
            const raw = decodeBody(Buffer.concat(chunks), headers['content-encoding'])
            const body = Buffer.from(injectPolyfill(raw.toString('utf8')), 'utf8')
            // 注入后长度、压缩、分块传输都变了，必须清掉旧头。
            delete headers['content-encoding']
            delete headers['content-length']
            delete headers['transfer-encoding']
            headers['content-length'] = String(body.length)
            headers['cache-control'] = 'no-store'
            res.writeHead(upRes.statusCode ?? 502, headers)
            res.end(body)
          } catch (error) {
            warn(`[dshgo-phone-host] HTML 注入失败，按原样返回：${error?.message ?? error}`)
            res.writeHead(upRes.statusCode ?? 502, headers)
            res.end(Buffer.concat(chunks))
          }
        })
        upRes.on('error', () => {
          try {
            res.destroy()
          } catch {
            // 已关闭。
          }
        })
      },
    )

    proxyReq.on('error', (error) => {
      warn(`[dshgo-phone-host] 转发失败 ${req.method} ${req.url}：${error?.message ?? error}`)
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      }
      if (!res.writableEnded) res.end('手机主机：转发到手机 DSH 网页版失败。')
    })

    req.on('error', () => {
      try {
        proxyReq.destroy()
      } catch {
        // 已关闭。
      }
    })
    req.pipe(proxyReq)
  })

  // WebSocket 事件流（/api/remote.mux）走 upgrade，原样穿透。
  server.on('upgrade', (req, socket, head) => {
    const proxyReq = httpRequest({
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: req.url ?? '/',
      headers: loopbackHeaders(req.headers),
      agent: false,
    })

    proxyReq.on('upgrade', (upRes, upSocket, upHead) => {
      const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}`]
      const raw = upRes.rawHeaders
      for (let i = 0; i < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (upHead?.length) socket.write(upHead)
      upSocket.pipe(socket)
      socket.pipe(upSocket)
      const bye = () => {
        try {
          socket.destroy()
        } catch {
          // 已关闭。
        }
        try {
          upSocket.destroy()
        } catch {
          // 已关闭。
        }
      }
      upSocket.on('error', bye)
      socket.on('error', bye)
      socket.on('close', () => {
        try {
          upSocket.destroy()
        } catch {
          // 已关闭。
        }
      })
    })

    proxyReq.on('response', (upRes) => {
      // 上游没同意升级（401/403 等）：把完整响应回给客户端。
      const lines = [`HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage}`]
      const raw = upRes.rawHeaders
      for (let i = 0; i < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`)
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      upRes.pipe(socket)
      upRes.on('end', () => {
        try {
          socket.end()
        } catch {
          // 已关闭。
        }
      })
      upRes.on('error', () => {
        try {
          socket.destroy()
        } catch {
          // 已关闭。
        }
      })
    })

    proxyReq.on('error', (error) => {
      warn(`[dshgo-phone-host] WebSocket 转发失败 ${req.url}：${error?.message ?? error}`)
      try {
        const body = 'dshgo-phone-host: upstream unreachable'
        socket.end(
          'HTTP/1.1 502 Bad Gateway\r\n' +
            'Connection: close\r\n' +
            'Content-Type: text/plain; charset=utf-8\r\n' +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
            body,
        )
      } catch {
        // 已关闭。
      }
    })

    if (head?.length) proxyReq.write(head)
    proxyReq.end()
  })

  server.on('clientError', (_error, socket) => {
    try {
      socket.destroy()
    } catch {
      // 已关闭。
    }
  })

  function listenOnce(port) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, bind)
    })
  }

  /** 从 startPort 开始监听；端口被占时自动往后试。 */
  async function listen() {
    let lastError
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const port = startPort + attempt
      try {
        await listenOnce(port)
        const address = server.address()
        state.port = typeof address === 'object' && address ? address.port : port
        state.listening = true
        return state.port
      } catch (error) {
        lastError = error
        if (error && error.code === 'EADDRINUSE') continue
        throw error
      }
    }
    throw lastError ?? new Error('no free port')
  }

  async function close() {
    state.listening = false
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
        return
      }
      try {
        server.closeAllConnections?.()
      } catch {
        // 旧版本 Node 没有这个方法。
      }
    })
  }

  return { state, server, listen, close }
}

/** 读取 DSH 网页版当前进程的启动令牌。令牌每次 DSH 启动都会变化，不能缓存。 */
function makeLaunchTokenReader(ctx, warn) {
  return () => {
    try {
      const entries = []
      const base = ctx.webServer.getOrigin()
      // Token 插件在 webserver/entry-url 事件里把带 ?token= 的登录地址放进 entries。
      ctx.emit(ctx.webServer, 'webserver/entry-url', base, entries)
      for (const entry of entries) {
        if (!entry || typeof entry.url !== 'string') continue
        try {
          const token = new URL(entry.url).searchParams.get('token')
          if (token) return token
        } catch {
          // 忽略不合法的地址。
        }
      }
      return ''
    } catch (error) {
      warn(`[dshgo-phone-host] 读取 DSH 启动令牌失败：${error?.message ?? error}`)
      return ''
    }
  }
}

export function apply(ctx, config = {}) {
  const warn = (message) => {
    try {
      console.warn(message)
    } catch {
      // 日志失败不能影响代理。
    }
  }

  let upstream
  try {
    const url = new URL(ctx.webServer.getOrigin())
    upstream = {
      host: url.hostname,
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
    }
  } catch (error) {
    warn(`[dshgo-phone-host] 拿不到 DSH 网页版地址，未启动：${error?.message ?? error}`)
    return
  }

  const startPort = Number.isInteger(Number(config.port)) && Number(config.port) > 0 ? Number(config.port) : DEFAULT_PORT
  const bind = typeof config.bind === 'string' && config.bind ? config.bind : '0.0.0.0'
  const readLaunchToken = makeLaunchTokenReader(ctx, warn)
  const proxy = createPhoneHostProxy({
    upstreamHost: upstream.host,
    upstreamPort: upstream.port,
    bind,
    startPort,
    launchToken: readLaunchToken,
    warn,
  })
  const proxyState = { phase: 'stopped', port: 0, urls: [], error: '' }

  // PoC：随手机主机插件一起启动实验性网关。它只在 pair()/已有设备时才监听端口。
  let pocGateway
  try {
    pocGateway = createPhoneGateway({ upstreamPort: upstream.port, upstreamHost: upstream.host, launchToken: readLaunchToken, logger: console })
    pairingGateway = pocGateway
    console.log('[dshgo-phone-host] 实验性主机网关已加载；点「连接手机主机」时生成配对链接')
    ctx.effect(() => () => {
      if (pairingGateway === pocGateway) pairingGateway = undefined
      try {
        pocGateway.cancel()
        pocGateway.close()
      } catch (error) {
        warn(`[dshgo-phone-host] 关闭实验性主机网关失败：${error?.message ?? error}`)
      }
    }, 'dshgo-phone-host: experimental gateway PoC')
  } catch (error) {
    warn(`[dshgo-phone-host] 实验性主机网关未启动：${error?.message ?? error}`)
  }

  // 默认停用：不自动监听局域网，用户在「手机 DSH」面板里打开开关后才启用。
  let disposed = false
  let notifyPanel = () => {}
  let operation = Promise.resolve()

  function enqueue(task) {
    operation = operation.then(task, task)
    return operation
  }

  async function startProxy() {
    if (disposed || proxyState.phase === 'ready' || proxyState.phase === 'starting') return
    proxyState.phase = 'starting'
    proxyState.error = ''
    notifyPanel()
    try {
      const port = await proxy.listen()
      if (disposed) {
        await proxy.close()
        return
      }
      const urls = lanAddresses().map((address) => `http://${address}:${port}`)
      proxyState.phase = 'ready'
      proxyState.port = port
      proxyState.urls = urls
      proxyState.error = ''
      console.log(
        `[dshgo-phone-host] 手机上的 DSH 网页版已开放给电脑浏览器：${urls.join('  ') || `http://<手机IP>:${port}`}`,
      )
    } catch (error) {
      warn(`[dshgo-phone-host] 局域网入口没能启动：${error?.message ?? error}`)
      proxyState.phase = 'error'
      proxyState.error = String(error?.message ?? error)
    }
    notifyPanel()
  }

  async function stopProxy() {
    if (proxyState.phase === 'stopped') return
    try {
      await proxy.close()
    } catch {
      // 已关闭。
    }
    proxyState.phase = 'stopped'
    proxyState.port = 0
    proxyState.urls = []
    proxyState.error = ''
    notifyPanel()
  }

  ctx.effect(() => () => {
    disposed = true
    void proxy.close()
  }, 'dshgo-phone-host: LAN reverse proxy')

  ctx.inject(['dshGo'], (dshCtx) => {
    const english = (locale) => String(locale ?? '').startsWith('en')
    const t = (locale, zh, en) => (english(locale) ? en : zh)
    const panelSubs = new Set()
    const experienceSubs = new Set()
    const experience = { level: 'none', topic: '', entries: [], current: null }
    const experienceDir = resolveExperienceDir(typeof config.experienceDir === 'string' ? config.experienceDir : '')

    const experienceView = (locale) => {
      if (experience.level === 'none') return { title: '', list: [], body: '' }
      if (!experienceDir) {
        return {
          title: t(locale, '没有找到经验库（ai-experience）', 'Experience library (ai-experience) not found'),
          list: [],
          body: '',
        }
      }
      if (experience.level === 'categories') {
        const groups = new Map()
        for (const entry of experience.entries) {
          if (!groups.has(entry.category)) groups.set(entry.category, { label: entry.label, items: [] })
          groups.get(entry.category).items.push(entry)
        }
        const list = [...groups.entries()]
          .sort((a, b) => b[1].items.length - a[1].items.length || a[0].localeCompare(b[0]))
          .map(([key, group]) => ({
            title: `${group.label}（${group.items.length}）`,
            subtitle: key,
            icon: 'folder',
            action: { id: 'experiencePick', args: { kind: 'topic', key } },
          }))
        if (list.length === 0) list.push({ title: t(locale, '经验库是空的', 'The experience library is empty'), icon: 'info', tone: 'muted' })
        return {
          title: t(locale, `经验分类（共 ${experience.entries.length} 条）`, `Experience categories (${experience.entries.length})`),
          list,
          body: '',
        }
      }
      if (experience.level === 'topic') {
        const items = experience.entries.filter((entry) => entry.category === experience.topic)
        const label = items[0]?.label || experience.topic
        const list = [
          { title: t(locale, '↩ 返回分类', '← Categories'), icon: 'list', action: { id: 'experiencePick', args: { kind: 'back' } } },
          ...items.map((entry) => ({
            title: entry.title.slice(0, 60),
            subtitle: entry.dir,
            icon: 'note',
            action: { id: 'experiencePick', args: { kind: 'item', key: entry.id } },
          })),
        ]
        return { title: t(locale, `经验 · ${label}（${items.length} 条）`, `Experience · ${label} (${items.length})`), list, body: '' }
      }
      if (experience.level === 'detail' && experience.current) {
        const item = experience.current
        let body = ''
        try {
          body = parseFrontmatter(fs.readFileSync(item.full, 'utf8')).body.trim()
        } catch {
          body = t(locale, '读取这条经验失败', 'Could not read this experience')
        }
        if (body.length > 3000) body = `${body.slice(0, 3000)}…`
        return {
          title: item.title,
          list: [{ title: t(locale, '↩ 返回列表', '← Back'), icon: 'list', action: { id: 'experiencePick', args: { kind: 'back' } } }],
          body,
        }
      }
      return { title: '', list: [], body: '' }
    }

    const buildView = (caps) => {
      const locale = caps?.locale
      return {
        v: 2,
        type: 'stack',
        title: t(locale, '手机主机', 'Phone host'),
        children: [
          { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
          {
            type: 'toggle',
            label: t(locale, '启用手机主机', 'Enable phone host'),
            bind: 'data.enabled',
            onChange: 'toggle',
          },
          {
            type: 'actions',
            items: [
              { label: t(locale, '本机经验', 'Local experience'), action: 'openExperience', icon: 'book' },
            ],
          },
          { type: 'text', text: { $: 'data.addressText' } },
          {
            type: 'text',
            tone: 'muted',
            text: t(
              locale,
              '打开开关后，让电脑和手机连同一个 Wi-Fi。把显示的地址复制到电脑浏览器打开，也可以填进「手机 DSH」入口保存。',
              'Turn the switch on with the computer on the same Wi-Fi. Copy the address shown into the computer browser or save it in the Phone DSH panel.',
            ),
          },
          {
            type: 'actions',
            items: [
              { label: t(locale, '复制地址', 'Copy address'), action: 'copy', icon: 'document', style: 'primary' },
              { label: t(locale, '刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
            ],
          },
        ],
      }
    }

    const buildData = (locale) => {
      const ready = proxyState.phase === 'ready'
      const starting = proxyState.phase === 'starting'
      const failed = proxyState.phase === 'error'
      const urls = proxyState.urls
      return {
        enabled: starting || ready,
        statusText: ready
          ? t(locale, '手机主机正在运行', 'Phone host is running')
          : starting
            ? t(locale, '手机主机正在启动…', 'Phone host is starting…')
            : failed
              ? t(locale, `手机主机启动失败：${proxyState.error}`, `Phone host failed: ${proxyState.error}`)
              : t(locale, '手机主机已停用', 'Phone host is disabled'),
        statusTone: ready ? 'good' : failed ? 'bad' : 'info',
        addressText: ready
          ? (urls.length ? urls.join('\n') : `http://<phone-ip>:${proxyState.port}`)
          : '',
      }
    }

    notifyPanel = () => {
      for (const sub of [...panelSubs]) {
        if (sub.closed) continue
        try {
          sub.emit(buildData(sub.locale))
        } catch {
          // 面板已关闭。
        }
      }
    }

    dshCtx.dshGo.panel('phone-view', {
      view: (_scope, caps) => buildView(caps),
      data: (_scope, emit, caps) => {
        const sub = { emit, locale: caps?.locale ?? 'zh-CN', closed: false }
        panelSubs.add(sub)
        try {
          emit(buildData(sub.locale))
        } catch {
          // 面板已关闭。
        }
        return () => {
          sub.closed = true
          panelSubs.delete(sub)
        }
      },
      actions: {
        toggle: (_scope, event) => {
          const raw = event?.value?.value ?? event?.value
          const on = raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on'
          if (on) {
            void enqueue(startProxy)
            return { toast: t(event?.locale, '正在启用手机主机', 'Enabling the phone host') }
          }
          void enqueue(stopProxy)
          return { toast: t(event?.locale, '已停用手机主机', 'Phone host disabled') }
        },
        copy: (_scope, event) => {
          const url = proxyState.urls[0] || ''
          if (!url) return { toast: t(event?.locale, '地址还没准备好', 'The address is not ready yet') }
          return {
            copy: url,
            toast: t(event?.locale, '已复制手机主机地址', 'Phone host address copied'),
          }
        },
        refresh: (_scope, event) => ({
          toast: t(event?.locale, '已刷新手机主机状态', 'Phone host status refreshed'),
          refresh: true,
        }),

        openExperience: () => ({ open: 'panel:phone-experience' }),
      },
    })

    // 本机经验：独立面板页（打开新页面查看经验库，不挤占手机主机面板）
    const buildExperienceView = (caps) => {
      const locale = caps?.locale
      return {
        v: 2,
        type: 'stack',
        title: t(locale, '本机经验', 'Local experience'),
        children: [
          { type: 'text', text: { $: 'data.experienceTitle' }, tone: 'muted' },
          { type: 'list', items: { $: 'data.experienceList' } },
          { type: 'text', text: { $: 'data.experienceBody' } },
        ],
      }
    }

    const buildExperienceData = (locale) => {
      if (experience.level === 'none') {
        experience.entries = experienceDir ? loadExperienceEntries(experienceDir).entries : []
        experience.level = 'categories'
      }
      const exp = experienceView(locale)
      return { experienceTitle: exp.title, experienceList: exp.list, experienceBody: exp.body }
    }

    const notifyExperience = () => {
      for (const sub of [...experienceSubs]) {
        if (sub.closed) continue
        try {
          sub.emit(buildExperienceData(sub.locale))
        } catch {
          // 面板已关闭。
        }
      }
    }

    dshCtx.dshGo.panel('phone-experience', {
      view: (_scope, caps) => buildExperienceView(caps),
      data: (_scope, emit, caps) => {
        const sub = { emit, locale: caps?.locale ?? 'zh-CN', closed: false }
        experienceSubs.add(sub)
        try {
          emit(buildExperienceData(sub.locale))
        } catch {
          // 面板已关闭。
        }
        return () => {
          sub.closed = true
          experienceSubs.delete(sub)
        }
      },
      actions: {
        experiencePick: (_scope, event) => {
          const args = event?.value && typeof event.value === 'object' ? event.value : {}
          const kind = String(args.kind || '')
          if (kind === 'topic') {
            experience.level = 'topic'
            experience.topic = String(args.key || '')
            experience.current = null
          } else if (kind === 'item') {
            const item = experience.entries.find((entry) => entry.id === args.key)
            if (!item) return { toast: t(event?.locale, '没找到这条经验', 'Experience not found') }
            experience.level = 'detail'
            experience.current = item
          } else if (kind === 'back') {
            if (experience.level === 'detail') experience.level = 'topic'
            else if (experience.level === 'topic') experience.level = 'categories'
          }
          notifyExperience()
          return undefined
        },
      },
    })
  })
}
