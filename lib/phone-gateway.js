// 实验性 PoC：在手机 DSH Go 的本机引擎进程内运行电脑版 Gateway 协议。
//
// 目的只有一个：让电脑 DSH Go 能通过 dshgo://pair 链接连上手机，验证配对链路。
// 它复用 DSH Go 电脑版 runtime/agent-host/lib/gateway 的 Noise/帧/网关实现；
// 手机桥接目前没有独立 Agent Host HTTP 面，本文件只提供最小 target/token/node 占位，
// 不代表已经能在电脑上正常使用手机的 Agent 会话。稳定版应由 DSH Go 上游原生提供。
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import path from 'node:path'
import { Gateway } from './gateway/gateway.js'

export const GATEWAY_POC_VERSION = '0.3.4-poc.1'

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
  return {
    gateway,
    state: () => gateway.state(),
    pair: async () => {
      const state = await gateway.pair()
      return state.pairing
    },
    cancel: () => gateway.cancel(),
    close: () => gateway.close(),
  }
}
