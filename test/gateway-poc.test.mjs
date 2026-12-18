import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPhoneGateway } from '../lib/phone-gateway.js'
import { dialGateway, parseLink } from '../lib/gateway/gateway.js'
import { generateKey } from '../lib/gateway/noise.js'

function httpOverTunnel(stream, path) {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0)
    const timer = setTimeout(() => reject(new Error(`HTTP over tunnel timeout: ${path}`)), 3000)
    stream.on('error', reject)
    stream.on('data', chunk => {
      received = Buffer.concat([received, Buffer.from(chunk)])
      const split = received.indexOf('\r\n\r\n')
      if (split < 0) return
      const head = received.subarray(0, split).toString('latin1')
      const length = /content-length:\s*(\d+)/i.exec(head)
      const body = received.subarray(split + 4)
      if (!length || body.length < Number(length[1])) return
      clearTimeout(timer)
      resolve({ head, json: JSON.parse(body.subarray(0, Number(length[1])).toString('utf8')) })
    })
    stream.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
  })
}

test('实验性手机网关：生成可直接配对的 dshgo://pair 链接并完成 Noise 握手', async () => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'dshgo-view-gateway-poc-'))
  const gateway = createPhoneGateway({
    upstreamPort: 9,
    launchToken: () => 'demo-phone-dsh-token',
    dataRoot,
    name: '手机 PoC 自测',
    listen: { host: '127.0.0.1', port: 0, discoveryPort: null },
  })
  try {
    const pairing = await gateway.pair()
    assert.match(pairing.link, /^dshgo:\/\/pair\?v=1&k=/)
    assert.ok(pairing.expires > Date.now())
    const parsed = parseLink(pairing.link)
    assert.equal(parsed.name, '手机 PoC 自测')
    assert.ok(parsed.addresses.length > 0)

    const pc = generateKey()
    const { wire, reply } = await dialGateway({
      addresses: parsed.addresses,
      hostKey: Buffer.from(parsed.publicKey, 'base64url'),
      identity: pc,
      hello: { name: '电脑自测', platform: 'win32', pair: parsed.secret, kind: 'app' },
    })
    assert.equal(reply.name, '手机 PoC 自测')
    assert.equal(typeof reply.token, 'string')
    assert.ok(reply.token.length > 20)
    await new Promise(resolve => setTimeout(resolve, 50))
    const state = gateway.state()
    assert.equal(state.listening, true)
    assert.equal(state.devices.length, 1)
    assert.equal(state.devices[0].name, '电脑自测')
    assert.equal(state.devices[0].online, true)

    // 电脑配对后会先经 agents 流确认 Agent Host 存活，再询问手机 DSH 的回环端口与令牌。
    const ping = await httpOverTunnel(wire.open('agents'), '/dsh-go/v1/agent-host?ping=1')
    assert.match(ping.head, /^HTTP\/1\.1 200/)
    assert.equal(ping.json.v, 1)
    assert.equal(ping.json.version, '0.3.5-poc.1')
    const dsh = await httpOverTunnel(wire.open('agents'), '/dsh-go/v1/dsh')
    assert.deepEqual(dsh.json, { installed: true, version: 'phone-dsh', running: true, port: 9, token: 'demo-phone-dsh-token' })

    // 配对秘密是一次性的：已消费后另一台设备不能拿同一链接再次配对。
    const attacker = generateKey()
    await assert.rejects(
      dialGateway({
        addresses: parsed.addresses,
        hostKey: Buffer.from(parsed.publicKey, 'base64url'),
        identity: attacker,
        hello: { name: '重复使用', platform: 'win32', pair: parsed.secret, kind: 'app' },
      }),
      error => error?.code === 'expired',
    )
    wire.close('test done')
  } finally {
    gateway.cancel()
    gateway.close()
    await new Promise(resolve => setTimeout(resolve, 100))
    rmSync(dataRoot, { recursive: true, force: true })
  }
})
