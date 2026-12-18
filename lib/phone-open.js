// 手机 DSH：DSH Go 原生插件的「＋」入口。保存手机主机的局域网地址，
// 点「打开手机 DSH」时把地址复制到剪贴板（DSH Go 的 link 效果只接受 https）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export const name = 'dshgo-phone-open'
const execFileAsync = promisify(execFile)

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

async function requestHostPairing(baseUrl) {
  const url = `${baseUrl.replace(/\/$/, '')}/__dshgo_phone_host__/pair`
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(12000),
    })
  } catch (error) {
    throw new Error(`连不上手机主机：${error?.message ?? error}`)
  }
  let body = null
  try {
    body = await response.json()
  } catch {
    // 旧版手机插件会把请求转发给 DSH 网页，返回 HTML。
  }
  if (response.status === 404 && !body) {
    throw new Error('手机端 go-view 需要更新到 0.3.1 或更新版本')
  }
  if (!response.ok || !body?.ok) {
    throw new Error(body?.error || `HTTP ${response.status}`)
  }
  if (typeof body.link !== 'string' || !body.link.startsWith('dshgo://pair?')) {
    throw new Error('手机主机没有返回配对链接')
  }
  return body
}

async function openInBrowser(url) {
  const escaped = String(url).replace(/'/g, "''")
  await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Start-Process '${escaped}'`,
  ], { windowsHide: true, timeout: 12000 })
}

function toastText(value) {
  return Array.from(String(value ?? '')).slice(0, 40).join('')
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
          '先在手机 DSH Go 本机引擎装好并启用 go-view，再填手机与电脑同一 Wi-Fi 下的地址。保存后点「连接手机主机」，把复制的配对链接粘贴到 DSH Go「切换主机 → 管理远程主机 → 扫码配对电脑」确认；之后手机会出现在切换主机里。点「手机 DSH Go 网页端」可直接用默认浏览器打开手机网页。',
          'Install and enable go-view on the phone, then enter its LAN address. After saving, tap "Connect phone host" and paste the copied pairing link into DSH Go: Switch host → Manage remote hosts → Scan to pair a computer. The phone will then appear in the host switcher. "Phone DSH Go web" opens the phone web app in your default browser.',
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
          { label: t('连接手机主机', 'Connect phone host'), action: 'pair', icon: 'link', style: 'primary' },
          { label: t('手机 DSH Go 网页端', 'Phone DSH Go web'), action: 'open', icon: 'globe' },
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
      ? (en ? 'Ready. Connect the phone host for host switching, or open the web app.' : '已保存，可以连接手机主机或打开手机 DSH Go 网页端。')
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
            pending: {
              label: t(event, '正在打开浏览器', 'Opening browser'),
              timeoutMs: 10000,
            },
            result: async () => {
              try {
                await openInBrowser(savedUrl)
                return { toast: t(event, '已在默认浏览器打开手机 DSH Go 网页端', 'Opened Phone DSH Go web in your browser') }
              } catch {
                return {
                  copy: savedUrl,
                  toast: t(event, '默认浏览器没打开，已复制地址', 'Could not open the browser — address copied'),
                }
              }
            },
          }
        },
        pair: (_scope, event) => {
          if (!savedUrl) {
            return { toast: t(event, '先填地址并点「保存地址」', 'Save a phone host address first') }
          }
          return {
            pending: {
              label: t(event, '正在连接手机主机', 'Connecting phone host'),
              timeoutMs: 30000,
            },
            result: async () => {
              try {
                const result = await requestHostPairing(savedUrl)
                return {
                  copy: result.link,
                  toast: t(event, '已复制配对链接，请到「扫码配对电脑」粘贴', 'Pairing link copied — paste it in Scan to pair a computer'),
                }
              } catch (error) {
                return {
                  toast: toastText(t(event, `连接手机主机失败：${error?.message ?? error}`, `Could not connect phone host: ${error?.message ?? error}`)),
                }
              }
            },
          }
        },
      },
    })
  })
}
