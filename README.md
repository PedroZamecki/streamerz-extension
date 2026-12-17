# Streamerz Bridge

The browser extension that connects [Streamerz](https://github.com/PedroZamecki/streamerz) to TikTok LIVE, using the account already signed in to your browser, with a popup that shows what is connected.

It ships as **Streamerz for TikTok** (Chrome, Edge and Firefox) and a separate **Streamerz Chat Moderation** (Chromium) for Twitch and YouTube moderator chats.

## What the popup shows

- The connection to Streamerz: Connected, Connecting, Disconnected or Version Mismatch, the local address, pairing and the measured heartbeat.
- The TikTok account: Ready, Login Needed, Offscreen Loading or Not Active, the handle, the live room and the send queue when Streamerz reports them.
- The last five diagnostic events, and a Copy diagnostics button for bug reports.

Opening the popup only reads. Nothing connects, signs in or opens a tab until you press a button. English and Brazilian Portuguese, light and dark.

## Privacy

- The extension talks only to Streamerz on this computer (`127.0.0.1`, `localhost` or `[::1]`) and to TikTok.
- The pairing token stays in the extension's storage and is never sent to another port than the one it was issued for.
- Diagnostics live in memory and hold fixed event codes only: no token, cookie, handle, address or error text.
- No analytics, no remote code, no third-party requests.

## Build

Node 22.2 or newer. There are no dependencies to install.

```sh
npm run check   # lint, build and test
npm run build   # build only
npm test        # tests only
```

| Output in `dist/` | What it is |
| --- | --- |
| `chromium-tiktok/` | Unpacked build for Chrome, Edge and other Chromium browsers. Keeps the manifest `key`, so the id stays `lhijoeeghjcohapolkfkacipklhbnecc`. This is what Streamerz bundles. |
| `firefox-tiktok/` | Unpacked Firefox build (Manifest V2, persistent background page). |
| `chromium-moderation/` | The separate moderation extension: its toolbar button attaches the current tab. |
| `chromium-unified/` | The TikTok extension with the optional moderation bridge in its popup. Unpacked only: publishing it would change what the store listing may ask for. |
| `streamerz-tiktok-{chrome,edge,firefox}.zip`, `streamerz-moderation-chrome.zip` | Store packages, without the `key`. |
| `manifest-checksums.json` | SHA-256 of every built file and package. |

To try a build, open `chrome://extensions`, turn on Developer mode and load `dist/chromium-tiktok` unpacked. In Firefox, load `dist/firefox-tiktok/manifest.json` from `about:debugging`. A hand-loaded copy pairs when Streamerz opens its setup page (Accounts > TikTok > Browser account > Set up).

## Layout

```
src/tiktok/      background bridge, TikTok frame, offscreen page, popup state, manifests
src/popup/       popup page, model, styles, Lucide icon sprite, Streamerz logo
src/moderation/  moderator chat controller, the separate extension and the optional module
_locales/        en and pt_BR messages
protocol/        v2.schema.json, the contract with the desktop app
scripts/         build, lint, ZIP and publish (Node built-ins only)
tests/           node --test, no browser or account needed
```

## Protocol

[`protocol/v2.schema.json`](protocol/v2.schema.json) is the contract. It stays protocol 2: everything new is optional and negotiated, so either side can be older.

| Direction | Message | Purpose |
| --- | --- | --- |
| extension | `hello` | Token, protocol, version, features (`relay`, `moderation_handoff`, `telemetry`) |
| Streamerz | `hello_ack` | Accepted, with the supported protocol range and features |
| Streamerz | `hello_refused` | `protocol` or `pairing`, so the popup can say what to do |
| both | `ping` with `seq`, `pong` | Measured heartbeat, on the 20 second ping that was already there |
| Streamerz | `desktop_state` | Live room, send queue and moderation counts |

## What Streamerz needs for this version

The desktop app keeps working with its current bundled files. To ship 1.6.0 with it:

- Bundle the files of `dist/chromium-tiktok/` (and `manifest.json` from `dist/firefox-tiktok/`) with their folders, in place of the flat list in `src/tiktok_bridge.rs`. `config.json` stays at the root.
- Send `hello_ack`, `pong`, `hello_refused` and `desktop_state`. Until then the popup shows the heartbeat and the queue as unavailable and a refusal as a lost connection.
- For the optional moderation bridge, add `"moderation": {"url": "ws://127.0.0.1:<port>/streamerz/moderation", "token": "..."}` to `config.json`.
- Bundle the separate moderation extension from `dist/chromium-moderation/`, whose scripts now live in `moderation/`.
- Download the signed Firefox add-on from the release this repository publishes (or set `RELEASE_REPO` when publishing).

## Releases

Releases are automatic. Every push to `main` runs the **release** workflow: it reads the commits since the last `tiktok-extension-vX.Y.Z` tag (`feat` is a minor version, `fix` and `perf` a patch, `type!:` a major one; anything else releases nothing), builds that version and creates the GitHub release with the store packages, the moderation package and the checksums. Don't bump `version` in `package.json` or tag by hand: the first release uses `package.json`'s version, later ones come from the commits.

The same run uploads to each store whose secrets are set; a store without them is skipped. Once Firefox is published, the release also gets the signed add-on. Run the workflow by hand to publish the last version again, or tick *check* to only verify the credentials. Each store's first submission is done on its dashboard.

| Store | Secrets |
| --- | --- |
| Chrome Web Store (API v2) | `CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, `CHROME_REFRESH_TOKEN`, `CHROME_PUBLISHER_ID`, `CHROME_EXTENSION_ID` |
| Edge Add-ons (API v1.1) | `EDGE_CLIENT_ID`, `EDGE_API_KEY`, `EDGE_PRODUCT_ID` |
| Mozilla AMO | `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` |

## License

MIT, see [LICENSE](LICENSE). Icons from [Lucide](https://lucide.dev) (ISC).
