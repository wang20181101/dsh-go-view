# Notice

This plugin's reverse-proxy implementation (`index.js`) and browser polyfill are adapted from
[`@xiazhi88/dshgo`](https://github.com/xiazhi88/dshgo) v2.0.5, which is distributed under the MIT License.

- Copyright (c) 2026 dsh-lan contributors
- License text: `LICENSES/dshgo-MIT.txt`

Changes made here: the proxy is bundled as a host-only plugin for the DSH Go on-device engine; it reads the
DSH launch token from the `webserver/entry-url` WebServer event instead of the older
`connection.authenticatedUrl` API; it drops the password gate, QR codes, settings UI and session-deletion
patches; and it adds the `/__dshgo_phone_host__/info` and `/__dshgo_phone_host__/login` endpoints.

## Experimental phone gateway (PoC)

`lib/gateway/{gateway,noise,wire,firewall}.js` are copied from
[`ccch1mneyyy/dsh-Go`](https://github.com/ccch1mneyyy/dsh-Go) `runtime/agent-host/lib/gateway/` (AGPL-3.0-only)
to prototype running the desktop pairing Gateway inside the phone plugin. See `LICENSES/dsh-go-AGPL-3.0.txt`.

The phone-side adapter in `lib/phone-gateway.js` is original to this plugin. It validates the
pairing/Noise handshake and adds a minimal Agent Host compatible HTTP facade so a paired desktop DSH Go
can discover and connect to the phone's existing DSH Web. It is not a complete standalone Agent Host.

## Pairing QR code

`lib/vendor/qrcode-generator.mjs` is the standalone ESM build of
[`qrcode-generator`](https://github.com/kazuhikoarase/qrcode-generator) v2.0.4 by Kazuhiko Arase,
distributed under the MIT License. See `LICENSES/qrcode-generator-MIT.txt`.
