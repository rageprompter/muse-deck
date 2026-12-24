# Vendored: Auto Approve for Muse

`shared.js`, `guard.js`, `content.js` and `bridge.js` are unmodified copies from
<https://github.com/homieyangg/muse-auto-approve>, version 1.6.0, commit
`41a1469b5625134ae1b0ae7fe02432f909ec6aae` (MIT, see `LICENSE`).

Do not edit them here. Muse Deck specifics live in `../shim.js`, which
stands in for the `chrome.*` APIs these scripts expect. To update, copy the
four files again, change the version and commit above, and run
`node tests/auto-approve.test.mjs`.
