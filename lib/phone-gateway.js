// 实验性 PoC：在手机 DSH Go 的本机引擎进程内运行电脑版 Gateway 协议，
// 并补一个最小的“Agent Host 兼容 HTTP 外观”，让电脑 DSH Go 能配对手机并连上手机上的 DSH。
//
// 它复用 DSH Go 电脑版 runtime/agent-host/lib/gateway 的 Noise/帧/网关实现。
// 稳定版应由 DSH Go 上游原生提供；这里只覆盖电脑端自动握手所需的接口：
//   GET /dsh-go/v1/agent-host?ping=1 -> 主机存活与版本
//   GET /dsh-go/v1/dsh                -> 告诉电脑：手机 DSH 正在运行、回环端口与启动令牌
// 电脑随后通过网关的 dsh 流直连手机现有 DSH Web，因此可看到会话与工作区。
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, hostname } from 'node:os'
import path from 'node:path'
import { Gateway } from './gateway/gateway.js'

export const GATEWAY_POC_VERSION = '0.3.5-poc.1'

function readOrCreateToken(file) {
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (token) return token
  } catch {
    // 首次运行。
  }
  const token = randomBytes(32).toString('base64url')
  writeFileSync(file, token, { mode: 0o600 })
  return token
}

export function createPhoneGateway({
  upstreamPort,
  upstreamHost = '127.0.0.1',
  launchToken = () => '',
  dataRoot,
  name,
  firewall = async () => null,
  listen = { host: '0.0.0.0', port: 0, discoveryPort: null },
  logger = console,
} = {}) {
  if (!Number.isInteger(upstreamPort) || upstreamPort <= 0) throw new Error('upstreamPort is required')
  const base = dataRoot || path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'dsh-go', 'phone-gateway')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const token = readOrCreateToken(path.join(base, 'host-token'))
  let gateway
  const node = {
    id: '',
    // 蜂巢中继不在 PoC 范围：给电脑一个可读的节点身份，但不转发任何房间数据。
    link() {
      return { down() {}, receive() {} }
    },
  }
  gateway = new Gateway({
    dataRoot: base,
    version: GATEWAY_POC_VERSION,
    token: () => token,
    // PoC：agents 流先指向手机现有 DSH Web 回环端口；它还不是真正的独立 Agent Host，
    // 因而配对成功不等于电脑已能读取手机 Agent 会话。
    target: () => ({ host: upstreamHost, port: upstreamPort }),
    node: () => node,
    // DSH 服务流直接复用手机当前 DSH Web 的端口。
    dsh: { endpoint: async () => ({ port: upstreamPort }) },
    name: name || `DSH Go 手机 · ${hostname()}`,
    listen,
    firewall,
    logger: {
      info: (...args) => logger?.info?.(...args),
      warn: (...args) => logger?.warn?.(...args),
      error: (...args) => logger?.error?.(...args),
      debug: () => {},
    },
  })
  node.id = `phone-${gateway.id}`
  let facadePort = 0
  const sendJson = (res, status, value) => {
    const body = Buffer.from(JSON.stringify(value), 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    })
    res.end(body)
  }
  const hostInfo = () => ({
    v: 1,
    version: GATEWAY_POC_VERSION,
    build: GATEWAY_POC_VERSION,
    restarting: false,
    autostart: { supported: false, on: false, needsLogin: false },
  })
  const dshState = () => ({
    installed: true,
    version: 'phone-dsh',
    running: true,
    port: upstreamPort,
    token: String(launchToken() || ''),
  })
  // 仅监听手机回环；电脑只能经已通过 Noise 认证的 agents 流到达这里。
  const facade = createServer((req, res) => {
    let parsed
    try {
      parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      return sendJson(res, 400, { error: { code: 'bad-request', message: 'bad request' } })
    }
    if (parsed.pathname === '/dsh-go/v1/agent-host') {
      if (req.method === 'GET' || req.method === 'HEAD') return sendJson(res, 200, hostInfo())
      if (req.method === 'POST') {
        req.resume()
        return sendJson(res, 200, hostInfo())
      }
    }
    if (parsed.pathname === '/dsh-go/v1/dsh') {
      req.resume()
      return sendJson(res, 200, dshState())
    }
    if (parsed.pathname === '/dsh-go/v1/gateway') {
      req.resume()
      return sendJson(res, 200, gateway.state())
    }
    req.resume()
    return sendJson(res, 404, { error: { code: 'not-found', message: 'not part of the phone gateway PoC facade' } })
  })
  const facadeReady = new Promise(resolve => {
    facade.once('error', error => {
      logger?.warn?.(`[dshgo-phone-host] 手机兼容外观启动失败：${error?.message ?? error}`)
      resolve(0)
    })
    facade.listen(0, '127.0.0.1', () => {
      facadePort = facade.address().port
      resolve(facadePort)
    })
  })
  // 上面的 gateway 构造时 target 还未绑定；用闭包在真正有流时读取 facadePort。
  gateway.target = () => ({ host: '127.0.0.1', port: facadePort })
  return {
    gateway,
    state: () => gateway.state(),
    pair: async () => {
      await facadeReady
      const state = await gateway.pair()
      return state.pairing
    },
    cancel: () => gateway.cancel(),
    close: () => {
      gateway.close()
      try {
        facade.close()
      } catch {
        // 尚未监听时关闭会失败，忽略。
      }
    },
  }
}
