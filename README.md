# 手机 DSH（dsh-go-view）

一个 DSH Go 原生插件，同时承担原来两个插件的职责：

- **电脑端 DSH Go（Windows）**：输入框「＋」里的 **go-view** 按钮打开入口面板，填写并保存手机「手机主机」的局域网地址，点「手机 DSH Go 网页端」直接用默认浏览器打开。
- **手机端 DSH Go（本机引擎）**：同一个按钮自动变成「手机主机」功能——启动 DSH 网页版到局域网的 HTTP 反向代理，并在面板里显示运行状态、局域网地址，提供「复制地址」「刷新」。
- **与手机 App 的会话列表保持一致**：手机主机代理会过滤 `session/list` 响应，隐藏已归档会话、子代理会话和空会话（规则对齐 DSH Go 手机端的「全部对话」列表）；「重新回答」等生成的历史分支不会在网页端多出来。

按钮统一叫 **go-view**；运行平台决定它执行哪套功能。DSH Go 的插件清单没有平台条件字段，所以按钮文案不能自动切换，但两端的代码、包名、仓库都合并到了这一个插件里。

## 安装

### 电脑端

1. 把本目录打包成 `dsh-go-view-0.3.3.tgz`。
2. 在电脑 DSH Go 的插件管理里从本地导入/安装这个 tgz（或在电脑本机引擎执行 `dsh plugin --profile web add <路径>`）。
3. 重启 DSH Go 本机引擎后，输入框「＋」里出现 **go-view**。
4. 打开面板填手机「手机主机」的地址（如 `http://192.168.1.5:3081`，只填 IP 会自动补 `http://` 和 `:3081`），保存后点「手机 DSH Go 网页端」直接用默认浏览器打开。
5. 如果想让手机像电脑主机一样出现在 DSH Go 的「切换主机」里：保存地址后点 **连接手机主机**，复制得到的配对链接，再到 DSH Go **切换主机 → 管理远程主机 → 扫码配对电脑** 里粘贴并确认。配对完成后，手机会出现在切换主机列表里，可直接查看手机上的会话。

电脑端不会启动反向代理。

### 手机端

1. 把同一个 `dsh-go-view-0.3.3.tgz` 传到手机，在 DSH Go 本机引擎的插件管理里安装（安装前先卸载旧的「手机主机」插件），然后重启本机引擎。
2. 手机和电脑连同一个 Wi-Fi。
3. 打开输入框「＋」→ **go-view**，面板会显示手机主机正在运行和 `http://<手机IP>:3081` 地址。
4. 把地址复制到电脑浏览器即可看到手机上的 DSH 网页版。默认端口 3081；被占用时自动往后试。

手机端不会读取电脑端的手机地址配置；地址配置保存在 `$DSH_HOME/dsh-go/phone-open.json`。

## 说明

- 「手机 DSH Go 网页端」是用默认浏览器打开手机上的 DSH 网页版，这是目前稳定的手机访问方式。电脑端 DSH Go「切换主机」里的手机主机配对在 0.3.4 仍是实验性 PoC，见下文。
- 手机主机代理提供 `POST /__dshgo_phone_host__/pair` 端点：电脑端 go-view 面板调用它，手机端旧版会尝试向独立 Agent Host 的 `/dsh-go/v1/gateway` 取配对链接，但手机 DSH Go 实际没有这个独立网关。0.3.4 改为插件内自带实验性网关。
- 旧插件 `dshgo-phone-open`、`dshgo-phone-host` 已合并到本仓库并归档。
- 手机主机的反向代理实现基于 MIT 许可的 dshgo 作品，署名见 `NOTICE.md` 和 `LICENSES/dshgo-MIT.txt`。
- 0.3.4 的实验性网关复用了 AGPL-3.0 许可的 DSH Go 网关协议代码，署名与许可证见 `NOTICE.md` 和 `LICENSES/dsh-go-AGPL-3.0.txt`；整体按 `MIT AND AGPL-3.0-only` 分发。

## 实验性：手机端主机网关 PoC（0.3.4）

手机 DSH Go 的 Agent Host 内嵌在 `dsh-go-bridge` 中，没有电脑版独立的 `~/.dsh-go/agents/host.json` 与 `/dsh-go/v1/gateway`。因此 0.3.3 的「连接手机主机」在真机上会报找不到 `host.json`。

0.3.4 在手机端 `lib/phone-gateway.js` 中内嵌了一份电脑版配对网关协议（`lib/gateway/`，来自 DSH Go 的 AGPL-3.0 实现），点「连接手机主机」时由手机插件自己：

1. 在局域网监听随机 TCP 端口（PoC 关闭 UDP 发现，配对链接直接带地址）；
2. 生成真实的 `dshgo://pair?v=1&k=…&s=…&n=…&a=…` 链接并复制到电脑剪贴板；
3. 接受电脑 DSH Go 的 Noise IK 握手，把配对电脑记录到 `$DSH_HOME/dsh-go/phone-gateway/gateway/devices.json`。

**PoC 边界**：只验证配对/握手链路。手机桥接尚无独立 Agent Host HTTP 面，`lib/phone-gateway.js` 里 `agents` 流暂时指向手机现有 DSH Web 端口，所以电脑端完成配对后，读取 Agent 会话等功能不保证可用；不要把它当稳定版。测试：`node --test test/gateway-poc.test.mjs`。
