import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = mkdtempSync(path.join(tmpdir(), 'dsh-go-view-qr-'))
const store = path.join(home, 'dsh-go')
mkdirSync(store, { recursive: true })
writeFileSync(path.join(store, 'phone-open.json'), JSON.stringify({ url: 'http://192.0.2.1:3081' }))
process.env.DSH_HOME = home

const { apply } = await import('../lib/phone-open.js')

let panel
apply({ inject: (_deps, callback) => callback({ dshGo: { panel: (_id, def) => { panel = def } } }) })

const link = 'dshgo://pair?v=1&k=test-public-key&s=test-secret&n=test-phone&a=192.0.2.1:14812'

test('pair shows a scannable QR image and saving another address clears it', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/__dshgo_phone_host__\/pair$/)
    return new Response(JSON.stringify({ ok: true, link, expires: Date.now() + 5 * 60_000 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const view = (locale = 'zh-CN') => panel.view(undefined, { locale })
    assert.equal(view().children.some((node) => node.type === 'image'), false)

    const result = await panel.actions.pair(undefined, { locale: 'zh-CN' }).result()
    assert.equal(result.copy, link)
    assert.equal(result.refresh, true)
    assert.match(result.toast, /二维码/)

    const withQr = view()
    const image = withQr.children.find((node) => node.type === 'image')
    assert.ok(image)
    assert.match(image.src, /^data:image\/gif;base64,/)
    assert.ok(image.src.length <= 8000, `QR data URL is ${image.src.length} chars`)
    assert.equal(image.aspect, 1)
    assert.ok(withQr.children.some((node) => node.type === 'text' && String(node.text).includes('扫描下方二维码')))

    await panel.actions.save(undefined, {
      locale: 'zh-CN',
      value: { 'data.form.url': 'http://192.0.2.2:3081' },
    })
    assert.equal(view().children.some((node) => node.type === 'image'), false)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(home, { recursive: true, force: true })
  }
})
