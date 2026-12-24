# Blueprint — Muse Deck

## Architecture

```
┌──────────────────────── Muse Deck (Rust / Tauri 2) ─────────────────────┐
│  Shell webview (local UI: sidebar + route card) — only IPC-capable view │
│  Account child webviews (muse.ai) — no Tauri IPC capability at all   │
│    isolation: profile_identifier (Windows/macOS) / data_directory (Linux)│
│    proxy: one fixed local SOCKS5 forwarder (accounts + auth popups;    │
│           shell too on Windows), set once at creation                   │
│  Forwarder (forwarder.rs): Blocked / Direct / SOCKS5 upstream /         │
│           HTTP CONNECT upstream; switching aborts live connections      │
│  Store: state.json (metadata) + vault.json (AES-256-GCM, key in OS      │
│         keychain via `keyring`; plaintext fallback is flagged loudly)   │
│  Route state machine (route.rs) + serialized, generation-checked apply  │
│  Tunnel manager ── spawn ──► wireproxy sidecar (userspace WireGuard)    │
│                                 ├─ SOCKS5 127.0.0.1:<random port>        │
│                                 └─ health 127.0.0.1:<port>/readyz        │
└──────────────────────────────────────────────────────────────────────────┘
Frontend: vanilla TypeScript + Vite, no framework. It never receives
private keys, config contents, or proxy passwords.
```

Key modules (`src-tauri/src/`):

- `wgconf.rs` — strict `.conf` parser (attribute whitelist, rejects
  `PostUp`/`Table`/etc., validates base64 32-byte keys, endpoints, CIDRs)
  and wireproxy config generator. Pure and unit-tested, with fixtures
  shaped like Windscribe/Surfshark/NordVPN/Mullvad/Proton configs.
- `route.rs` — pure route state machine. `Connected` is reachable only
  via `Verified` from `Connecting`; a stale `Verified` never unblocks.
- `store.rs` — atomic JSON writes, corrupt-file backup, vault encryption.
- `tunnel.rs` — sidecar lifecycle; runtime config written 0600 and deleted
  on stop; waits for `/readyz` (real pong through the tunnel).
- `ip.rs` — public-IP probing direct or through a proxy (ureq).
- `forwarder.rs` — local SOCKS5 server with a switchable upstream
  (Blocked/Direct/SOCKS5/HTTP). Domains are forwarded unresolved in
  upstream modes (no local DNS leak); UDP ASSOCIATE is refused.
- `lib.rs` — window/webview management, commands, route application,
  tunnel monitor, navigation/download/permission policy.
- `isolation.rs` — privacy isolation: effective timezone/language/
  geolocation/WebRTC presentation per route + selected profile, and
  the initialization script that applies it in account pages.

## Why a local forwarder (the 0x8007139F lesson)

Tauri/wry sets a webview's proxy at creation time; there is no supported
dynamic proxy switch. The first design destroyed account webviews on
every toggle and recreated them with the new proxy. On Windows that
failed in the field: WebView2 rejects a webview whose environment
options differ from the browser process already serving the shared user
data folder (`ERROR_INVALID_STATE`, 0x8007139F), and `--proxy-server`
is a browser argument. The shell webview (no proxy) kept the shared
folder alive, so the first VPN account webview (with proxy) could not
be created — "VPN connected" but the account page never appeared.

Fix: account and auth-popup webviews are created exactly once with
the same fixed proxy — a local SOCKS5 forwarder on 127.0.0.1 — and on
Windows the shell webview uses that same proxy plus identical
additional browser args
(including `--disable-quic` and
`--webrtc-ip-handling-policy=disable_non_proxied_udp`, so UDP cannot
bypass the route). Route changes only flip the forwarder's upstream.
Webviews are never recreated for a route change, so the mismatched-
options state cannot occur. Chromium implicitly bypasses the proxy for
`*.localhost`, so Tauri IPC (`http://ipc.localhost`) is unaffected.
Off Windows the shell stays proxy-free: account data stores are
separate (no shared-environment conflict) and WebKitGTK would
otherwise route the local shell page itself through the forwarder.

## Route change sequence (fail-closed)

1. Persist the desired route (startup must restore and block on it).
2. Phase → Connecting; forwarder → Blocked (all connections refused,
   live ones aborted); account pages hidden.
3. VPN: probe direct IP baseline → start wireproxy → wait `/readyz` →
   probe public IP through the tunnel SOCKS5 → IP must differ from
   direct. Manual proxy: probe through the proxy, same proof.
   Direct: stop tunnel, probe direct IP.
4. Success → phase Connected/Off, forwarder upstream flips to the
   verified route, active account page shows, open pages reload.
   Failure → phase Failed, forwarder stays Blocked, pages stay hidden,
   plain-language reason, Retry / Use Direct actions.
5. Monitor thread checks tunnel health every 2s; 3 consecutive failures
   → forwarder Blocked, pages hidden, phase Failed, banner. Nothing
   silently falls back to the real IP.

Rapid toggles are serialized on a lock and generation-checked: a
superseded attempt stops its tunnel and never unblocks traffic. The
forwarder also aborts connections whose dial raced a mode switch.

## Privacy isolation

Account pages must not contradict the exit IP: a Singapore VPN with
an Asia/Jakarta browser timezone tells the site where the user really
is. `isolation.rs` computes the effective presentation from settings
(Auto/Custom/System per signal), the route, and the selected profile
(place detected from profile name/endpoint tokens on word
boundaries; unknown → UTC). Auto follows the selected profile at
all times, including Direct/VPN-off, so timezone and language are
always a consistent pair; with no profile at all Auto presents the
neutral UTC + en-US pair — Auto never presents real system
values; System mode is explicit opt-in only. It is
applied by an initialization script on account/auth webviews that
wraps `Intl.DateTimeFormat` (including `resolvedOptions().timeZone`),
`Date` local getters/`getTimezoneOffset`/`toString`/`toLocale*`,
`navigator.language(s)`, `navigator.geolocation` (block default,
fake = VPN city coordinates, system = real), `permissions.query`
(geolocation per setting, microphone/camera per the stored
per-account decision, notifications denied), `getUserMedia`
(rejected only when the stored decision is Block; otherwise the
native permission handler decides), and
`RTCPeerConnection` (blocked by default — granting the microphone
never unblocks it, so voice input cannot leak IPs via WebRTC;
Windows additionally
disables non-proxied UDP via browser args). The script also handles
Ctrl+R/F5/Alt+arrows inside the account page, where the shell never
sees keystrokes.

Settings/profile/route changes push the new config into loaded pages
(`localStorage` + live object) and reload — webviews are never
recreated for isolation either. On Windows the effective language
also becomes `--accept-lang` in the identical browser args built at
startup, so the Accept-Language header matches; changing language
needs a restart to update the header. macOS/Linux have no such
header control. Limits: the Muse account's server-side timezone is
the user's to change in Muse settings; hardware/screen fingerprint
signals are deliberately not spoofed.

## Bounds, reload, and the clipped-composer lesson

The frontend reports the account-pane rect; Rust clamps it inside
the window and below the toolbar (`clamp_bounds`; x may be 0 when
the sidebar is collapsed or the window is narrow-drawer width)
before applying, and asks the shell to re-measure on every window
resize/DPI/maximize (`refit-bounds` event). An unclamped rect from a
viewport that disagrees with the visible window makes the native
account view cover the toolbar (nav clicks land on the page —
"reload does nothing", field report v0.1.3) or extend past the
window edge (composer clipped). Toolbar reload falls back native →
JS → navigate and toasts, so it can never silently no-op. Page zoom
(0.5–1.5, persisted) is applied with `set_zoom` on account webviews.

The exit IP is re-probed through the forwarder every ~60s while
connected; a probe returning the direct IP blocks traffic
(fail-closed), covering sleep/resume and silent tunnel death.

`MUSE_DECK_HOME_URL` may point account pages at a loopback http URL
for local smoke tests only; any other value is ignored.

## Webview policy

- Navigation allowlist: `muse.ai` (+ subdomains) and identity-provider
  hosts (Google, Facebook, Apple, Microsoft, Meta, Instagram). Everything
  else opens in the system browser.
- `window.open` popups to allowed hosts become a real window sharing the
  account's profile and proxy; navigating to muse.ai closes it and
  reloads the account.
- Downloads go to the OS Downloads folder. Naming is layered
  (`src-tauri/src/download.rs`): the engine-suggested filename (from
  the page's `download` attribute / `Content-Disposition`) when it is
  meaningful, else a meaningful URL/query filename, else a
  placeholder that is renamed after completion by magic-byte
  sniffing to `muse-<kind>-<timestamp>.<real extension>`. Never name
  files after the last URL segment alone — Muse CDN URLs end in
  `/download`, which produced `download.bin` for every image/video
  (v0.1.5 field bug). Names are sanitized (no path escape, no
  Windows reserved names) and de-duplicated without overwriting;
  failed downloads delete their partial file; executables are never
  sniff-renamed to `.exe`.
- Microphone/camera permissions (`src-tauri/src/media.rs`): decided
  per account+host+kind. The native handler is synchronous, so an
  unknown request is denied once while the shell prompts (Allow once
  = memory-only grant, Always/Block stored and revocable in Privacy
  settings); the user retries the mic click after allowing. Only
  `muse.ai` hosts may prompt. Geolocation native-allow only when
  isolation geolocation is System. Everything else denied.
- Capabilities: `capabilities/default.json` grants IPC to the `shell`
  webview only. Account webviews match no capability and cannot call
  Tauri commands.

## Muse avatars

`src-tauri/src/avatar.rs` pulls each account's Muse picture for the
shell. Account pages still have no IPC: the monitor loop evaluates
`avatar/page.js` in the page (6 s after a load, backing off while
nothing is found, then every 30 minutes) and a second eval collects a
96x96 PNG. The page is untrusted, so Rust accepts only a small PNG data
URL of exactly that size, and any doubt (two different pictures, a
blank one, an unreadable image) means the shell keeps the initial.
Pictures live in `avatars/<account id>.txt` in the app data dir, outside
`state.json` and backups, and are removed with the account, its data or
its cookies. Snapshots carry a short revision only; the `account_avatar`
command returns the picture, and neither says anything while locked.
The avatar's markup is known only from the vendored auto approve script,
so this is unproven on live muse.ai.

## Auto approve

Optional, per account, off by default (`src-tauri/src/autoapprove.rs`,
`src-tauri/src/autoapprove/`). It clicks the allow button on approval
cards the user has trusted. The matching logic is
[Auto Approve for Muse](https://github.com/homieyangg/muse-auto-approve)
(homieyangg, MIT), vendored unmodified; version, commit and license are
in `autoapprove/vendor/`. It is not loaded as an extension because
WebView2 has no extension toolbar or popup and the macOS/Linux webviews
cannot load Chromium extensions.

- `vendor/shared.js`, `guard.js`, `content.js` decide and click;
  `vendor/bridge.js` reads muse's own approval data from React, which
  is how checkouts are recognised in any language.
- `shim.js` supplies an in-page stand-in for the few `chrome.*` calls
  those scripts make, and is the only place Muse Deck adapts them. The
  stand-in is a function-scope variable, never `window.chrome`.
- `init_script` joins them into one initialization script for account
  webviews (never auth popups). It installs only the hook
  `window.__museDeckApprove`, and only in the main frame of `muse.ai`
  or a subdomain over https. The host check runs before anything else,
  storage included. The vendored scripts start on the first settings
  with `enabled: true`.

Data flow keeps account pages free of IPC. Settings go shell → Rust
(sanitised, saved in `state.json`) → page through `eval`, after each
page load and on every change; webviews are not recreated. Status goes
the other way by pull only: while the dialog is open the shell polls
`auto_approve_status` and Rust evaluates `status()` with a callback.
The page's answer is untrusted: `parse_status` caps sizes and strips
control and bidi characters, and the shell escapes it.

Safety limits:

- Purchases need an explicit "just this once", in every mode and under
  every rule. An action card whose approval data cannot be read may be
  a checkout, so it waits as well.
- "Allow everything" covers website access only; other actions, file
  uploads included, need `includeActions`. Upstream counts uploads as
  website access; the shim does not.
- "Just this once" is accepted only for a card that is waiting, lives in
  page memory, is spent by one click, and is dropped after a minute or
  on reload.
- It is also bound to one approval. Upstream names a card by permission
  type plus chat, so two payments can share a key; the shim remembers
  the approval id that was shown and compares it on fresh data right
  before the click. Without an id, a purchase is refused (the user
  presses the button in muse) and any other card must keep its title.
- `pagehide` switches the page off. The back/forward cache would
  otherwise revive it with old settings; it stays off until the shell
  pushes the current ones after the load.
- A card whose text names two different source chats counts as having no
  chat, so no chat-based rule matches: message text could otherwise
  forge "This task is from ...". Remaining limit: a card with only a
  forged phrase, and no genuine one that upstream recognizes, still
  matches that chat.
- "Everything in this chat" goes by the id in the open page's address
  (`/thread/<uuid>`), which card text cannot forge. It covers only cards
  with a readable approval id on that chat's own surface, not the panel
  and not cards that name another source, or one that cannot be read. A
  chat must be open for three seconds first, and a card stays tied to
  the page it was first seen on, because muse changes the address before
  it replaces the old cards. Titles that read like paying are held even
  when muse's data does not call them a purchase. It always clicks
  "Allow once": muse's "Always allow" would reach other chats, so a card
  that offers nothing else is left to muse's own button. Remaining
  limits: a card of the previous chat that first appears after the
  address changed and stays over three seconds, and source phrases in
  languages neither upstream nor the shim knows.
- Importing a backup keeps the rules and forces `enabled` to false.

Limits: with "prefer always allow" (the default, as upstream) the click
may be muse's own "Always allow", which muse remembers; turning auto
approve off does not take that back. The hook is reachable by scripts running on muse.ai itself, as
is the page's allow button, so this is a convenience, not a boundary
against a compromised muse.ai. The activity log is kept in that page's
`localStorage`. A sleeping account has no page, so nothing is
approved. Android has no port. An extension copy under `extensions/`
(Windows) must not run alongside: both would click the same cards with
separate rules.

`tests/auto-approve.test.mjs` runs the assembled script against a small
fake DOM and pins the vendored files by SHA-256. It does not prove
that live muse.ai pages still look like that; only the owner can check
this with a signed-in account.

## Dialogs (the clipped-modal lesson)

Shell dialogs live in the shell webview; account webviews are native
views layered above it, so they hide while a dialog is open. Two field
bugs shaped the current layout:

- v0.1.0: the account webview covered the dialog — buttons unclickable.
- v0.1.2: the import dialog still extended below the Windows window
  with its footer unreachable. The cap was `max-height: calc(100dvh -
  32px)` inside a grid-centered backdrop. If the webview's viewport
  does not match the visible window (shell child webview not refit on
  resize, or no `dvh` support dropping the declaration), the modal is
  sized against a taller viewport than the user can see, and grid
  centering pushes the overflow past both edges.

Current rules: the shell webview is explicitly refit to the window
client size on every resize/DPI change (`fit_shell` in `lib.rs`, not
just `auto_resize`); the backdrop is a scrollable flex box and the
modal centers with `margin: auto`; the height cap has a `vh` fallback
before `dvh` and is additionally clamped in JS from
`window.innerHeight` on open and resize; long content (provider
guides) starts collapsed in `<details>` so it never decides the
dialog height. Smoke tests must click the real dialog and prove the
footer buttons are inside the viewport, not just that the UI renders.

## Vault persistence (the mock-keychain lesson)

v0.1.4 shipped `keyring = "3"` with no platform store features. The
keyring crate then silently uses an in-memory **mock** store: the
vault key was generated fresh on every launch, so profiles imported
in one session were undecryptable in the next ("Could not decrypt
the stored profile", route Blocked). Smoke tests never restarted
the app after importing, so nothing caught it.

Rules now:

- `keyring` must keep `apple-native` + `windows-native` +
  `sync-secret-service` features. Verify in `Cargo.lock` that the
  platform backends are present (e.g. `windows-sys` via
  `keyring`'s dependency list, `security-framework`,
  `secret-service`/`zbus`).
- A newly created vault key is read back from the store and compared
  before use; a store that drops writes is treated as unavailable
  (loud plaintext fallback) instead of orphaning sealed entries.
- Vault entries are prefixed per entry (`enc1:` / `plain1:`);
  unprefixed entries are legacy and follow the file-level flag.
  Writing one entry never changes how another decodes.
- Undecryptable/missing profile configs surface as **Needs
  re-import** with a working recovery action; never a Try again
  loop that cannot succeed. Importing the same config as a
  needs-re-import profile heals it in place.
- **Release gate:** no release without an import → full app restart
  → use-again smoke (twice), plus the unit tests in `store.rs`
  that simulate restarts against a persistent fake keychain.

## Tunnel health (the ICMP lesson)

wireproxy `/readyz` reports whether an ICMP pong from the
CheckAlive target (1.1.1.1) arrived within
CheckAliveInterval+2 s. It is *not* proof the tunnel lives or dies:
providers may drop/rate-limit ICMP while TCP flows fine. v0.1.4
declared "tunnel dropped" after 3 stale checks (~6 s) and looped
~1 minute after every connect in the field.

Monitor rules (`route.rs` HealthTracker/ReverifyTracker, unit
tested): wireproxy process exit = drop immediately; stale pong =
tolerate ~40 s, then cross-check with a quick TCP exit-IP probe
through the tunnel (probe OK with changed IP = stay connected);
CheckAliveInterval is 15 s with a single target (readiness fails if
*any* target is stale, so more targets = more false alarms).
Periodic exit-IP reverify tolerates failed probes (3 → cross-check
tunnel health) and requires two consecutive direct-IP results
before dropping. A confirmed drop blocks traffic first, then
auto-reconnects up to 3 times with backoff (2 s/4 s/8 s), staying
fail-closed throughout; a manual route action or 5 stable minutes
resets the budget. PersistentKeepalive (default 25) and MTU from
the provider config are always forwarded to wireproxy.

## Security notes

- Private keys exist only in: the user's `.conf`, the encrypted vault,
  the wireproxy runtime config (0600, deleted on stop), and Rust memory.
  Never in the frontend, logs, or git.
- SOCKS5 (forwarder, wireproxy) and health endpoints bind `127.0.0.1`
  on random ports. The forwarder accepts no-auth SOCKS5 from localhost
  only; other local processes could use it while a route is active,
  which is the same trust boundary as any local proxy.
- wireproxy is pinned (v1.1.3) and SHA-256-verified in
  `scripts/fetch-wireproxy.mjs`; the binary is gitignored and bundled as
  a Tauri sidecar (`externalBin`).
- Names are sanitized against path traversal and control characters.

## Build & release

- CI (`.github/workflows/ci.yml`): typecheck + frontend build, `cargo
  test`, and installer builds on Windows/macOS/Linux.
- Release (`.github/workflows/release.yml`): pushing a `v*` tag builds
  installers on all three OSes and publishes a GitHub Release with the
  assets plus `SHA256SUMS.txt`.
- macOS minimum 14.0 (required for webview proxy support); the
  `macos-proxy` Tauri feature is enabled for macOS targets only.

## Known limits

- Manual proxy authentication is handled by the forwarder (SOCKS5
  user/pass and HTTP Basic), not the webview, so it works uniformly.
- Google sign-in inside webviews is not guaranteed by Google; email
  sign-in is the fallback.
- Installers are unsigned in v0.1.
