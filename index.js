// dsh-go-view：手机 DSH 合并插件。
// Windows（电脑 DSH Go）：只提供「手机 DSH」入口面板，保存并复制手机主机地址。
// 手机（非 Windows）：启动局域网反向代理，提供「手机主机」状态面板。
import * as phoneHost from './lib/phone-host.js'
import * as phoneOpen from './lib/phone-open.js'

export const name = 'dsh-go-view'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  if (process.platform === 'win32') {
    phoneOpen.apply(ctx)
    return
  }
  phoneHost.apply(ctx, config)
}
