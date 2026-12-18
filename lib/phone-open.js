// 手机 DSH：DSH Go 原生插件的「＋」入口。保存手机主机的局域网地址，
// 点「打开手机 DSH」时把地址复制到剪贴板（DSH Go 的 link 效果只接受 https）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dshgo-phone-open'

const STORE_FILE = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'dsh-go', 'phone-open.json')

function readSavedUrl() {
  try {
    const data = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
    return typeof data?.url === 'string' ? data.url : ''
  } catch {
    return ''
  }
}

function writeSavedUrl(url) {
  fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true })
  fs.writeFileSync(STORE_FILE, JSON.stringify({ url }), 'utf8')
}

function normalizeAddress(input) {
  let text = String(input ?? '').trim()
  if (!text) return { error: 'empty' }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`
  let url
  try {
    url = new URL(text)
  } catch {
    return { error: 'invalid' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'invalid' }
  if (!url.hostname) return { error: 'invalid' }
  if (!url.port) url.port = '3081'
  return { url: url.href.replace(/\/$/, '') }
}

let savedUrl = readSavedUrl()
const panelSubscribers = new Set()

function buildView(caps) {
  const en = String(caps?.locale ?? '').startsWith('en')
  const t = (zh, english) => (en ? english : zh)
  return {
    v: 2,
    type: 'stack',
    title: t('手机 DSH', 'Phone DSH'),
    children: [
      {
        type: 'keyValue',
        items: [[t('已保存地址', 'Saved address'), { $: 'data.savedText' }]],
      },
      {
        type: 'text',
        text: t(
          '先在手机 DSH Go 本机引擎启用「手机主机」插件，再填手机与电脑同一 Wi-Fi 下的地址。点「打开手机 DSH」会复制地址，粘贴到浏览器打开。',
          'Enable the Phone host plugin in the on-device DSH Go engine first. Enter its LAN address below. "Open Phone DSH" copies the address for your browser.',
        ),
        tone: 'muted',
      },
      {
        type: 'form',
        submit: 'save',
        submitLabel: t('保存地址', 'Save address'),
        children: [
          {
            type: 'textField',
            label: t('手机主机地址', 'Phone host address'),
            bind: 'data.form.url',
            required: true,
            maxLength: 300,
            placeholder: 'http://192.168.1.5:3081',
          },
        ],
      },
      {
        type: 'actions',
        items: [
          { label: t('打开手机 DSH', 'Open Phone DSH'), action: 'open', icon: 'globe', style: 'primary' },
        ],
      },
      { type: 'text', text: { $: 'data.feedback' }, tone: 'muted' },
    ],
  }
}

function buildData(locale) {
  const en = String(locale ?? '').startsWith('en')
  return {
    savedText: savedUrl || (en ? 'Not set yet' : '还没设置'),
    feedback: savedUrl
      ? (en ? 'Ready: the address is saved on this host.' : '已保存，可以点「打开手机 DSH」复制地址。')
      : (en ? 'Save a phone host address first.' : '先填手机主机地址并保存。'),
    form: { url: savedUrl },
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (dshCtx) => {
    const en = (event) => String(event?.locale ?? '').startsWith('en')
    const t = (event, zh, english) => (en(event) ? english : zh)

    dshCtx.dshGo.panel('phone-view', {
      view: (_scope, caps) => buildView(caps),
      data: (_scope, emit, caps) => {
        const sub = { emit, locale: caps?.locale }
        panelSubscribers.add(sub)
        emit(buildData(sub.locale))
        return () => panelSubscribers.delete(sub)
      },
      actions: {
        save: (_scope, event) => {
          const value = event?.value
          const raw = value && typeof value === 'object'
            ? (value.values?.['data.form.url'] ?? value['data.form.url'] ?? '')
            : ''
          const result = normalizeAddress(raw)
          if (result.error === 'empty') {
            return { toast: t(event, '先填手机主机地址', 'Enter the phone host address first') }
          }
          if (result.error) {
            return { toast: t(event, '地址不对，请输入 http://手机IP:3081', 'Use a URL like http://192.168.1.5:3081') }
          }
          savedUrl = result.url
          try {
            writeSavedUrl(savedUrl)
          } catch {
            return { toast: t(event, '地址保存失败，请检查权限', 'Could not save the address') }
          }
          for (const sub of [...panelSubscribers]) {
            try {
              sub.emit(buildData(sub.locale))
            } catch {
              // ignore closed panel
            }
          }
          return { toast: t(event, '已保存手机 DSH 地址', 'Phone DSH address saved'), refresh: true }
        },
        open: (_scope, event) => {
          if (!savedUrl) {
            return { toast: t(event, '先填地址并点「保存地址」', 'Save a phone host address first') }
          }
          return {
            copy: savedUrl,
            toast: t(event, '已复制手机 DSH 地址，粘贴到浏览器打开', 'Phone DSH address copied — paste it in your browser'),
          }
        },
      },
    })
  })
}
