# Vendored libraries

Third-party scripts the app needs, served from this site rather than a CDN. The page keeps
the shared password in localStorage, so it should only ever run scripts that ship with it.

| File | Library | Version | License | Used for |
|------|---------|---------|---------|----------|
| `pako.min.js` | [pako](https://github.com/nodeca/pako) | 2.1.0 | MIT and Zlib | Compressing the device-transfer link |
| `qrcode.min.js` | [qrcode](https://github.com/soldair/node-qrcode) | 1.5.4 | MIT | Drawing the transfer QR code |

## Updating

`pako.min.js` is `dist/pako.min.js` from the npm package, unchanged.

The npm package for `qrcode` does not include a browser build, so `qrcode.min.js` is bundled
from `lib/browser.js`:

```bash
npm install esbuild qrcode@1.5.4
npx esbuild node_modules/qrcode/lib/browser.js --bundle --minify --format=iife \
  --global-name=QRCode --target=es2018 --legal-comments=none \
  --banner:js='/*! qrcode 1.5.4 (MIT) https://github.com/soldair/node-qrcode, bundled with esbuild */' \
  --outfile=qrcode.min.js
```

It exposes the global `QRCode` with `toCanvas`, `toDataURL` and `toString`.
