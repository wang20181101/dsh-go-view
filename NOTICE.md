# Notice

This plugin's reverse-proxy implementation (`index.js`) and browser polyfill are adapted from
[`@xiazhi88/dshgo`](https://github.com/xiazhi88/dshgo) v2.0.5, which is distributed under the MIT License.

- Copyright (c) 2026 dsh-lan contributors
- License text: `LICENSES/dshgo-MIT.txt`

Changes made here: the proxy is bundled as a host-only plugin for the DSH Go on-device engine; it reads the
DSH launch token from the `webserver/entry-url` WebServer event instead of the older
`connection.authenticatedUrl` API; it drops the password gate, QR codes, settings UI and session-deletion
patches; and it adds the `/__dshgo_phone_host__/info` and `/__dshgo_phone_host__/login` endpoints.
