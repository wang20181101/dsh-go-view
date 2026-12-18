import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPhoneGateway } from '../lib/phone-gateway.js'
import { dialGateway, parseLink } from '../lib/gateway/gateway.js'
import { generateKey } from '../lib/gateway/noise.js'

test('实验性手机网关：生成可直接配对的 dshgo://pair 链接并完成 Noise 握手', async () => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'dshgo-view-gateway-poc-'))
  const gateway = createPhoneGateway({
    upstreamPort: 9,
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
