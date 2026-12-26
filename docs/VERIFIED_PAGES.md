# Verified pages

On a verified page nothing writes to the log but the page's app, and the device sends a command only if the words that the
log's owner has for it stood, readable, where somebody acted. The app is written in Lean with
[chronolog-ledger](https://github.com/werg/chronolog-ledger) (Spec 19 there). What a command means in words is the owner's to
say; what the app does over time is proved by its author. The page's log checks that proof and refuses a release without one.

## Make one

Start from the template:

```sh
tendril page new board --template verified-board
```

It has a task board. For an app of your own, write it in chronolog-ledger (`formal/ui/README.md` there) and make the folder:

```sh
pnpm ui page Board <workspace>/pages/board
tendril page new board --name "Tasks"
tendril page publish board --init     # the first time; then without --init
```

The folder has `tendril.json` with `"verified": { "module", "topic", "releases" }` (plus optional `"theme"` and, for an app with money, `"currency"`), and
`verified/` with the app's rules (`rules.mjs`), what each release is held to (`spec.json`), and the app with its proof
(`app.release`). To release a new version, make the folder again and publish. If the proof doesn't hold for this log,
publishing ends with `release_refused`. A Tendriller update that brings another version of the app language needs a new release
of each app too: until then the page says what its app lacks.

## What the page can't have

A verified page has no code of its own. `page.mjs`, `worker.mjs`, `domain.mjs`, `index.html`, and `worker`, `modules`, `copy` or
`publication` in `tendril.json` are refused with `verified_code`. The host also refuses a publication with any file but JSON,
images and fonts.

The document, its script and the Worker are Tendriller's, and the page's Content-Security-Policy lets no other script run. The
Worker has the page's key and log, and the Guard beside them. The app runs in a Worker of its own, which has no origin and
reaches nothing but the Guard. Code in the tab gets only the app's own calls (`open`, `did`, `confirm`, `cancel`, `propose`,
`answer`, `passkey`, `usePasskey`, `picture`, `close`), and hands over the invitation that somebody came with
(`admission.redeem`), which lets their device in and does nothing else. So it can't write to a topic, bind one or change who is a member. `propose` asks for a command from any
code; the Guard's own sheet over the page says what it is, and only a hand on that sends it.

## Money

An app can have a ledger beside its topic (`Ui.Together` in chronolog-ledger; `formal/pay/Money.lean` is one that is ready to
use). `pnpm ui page Money <workspace>/pages/money` makes it, with `"currency": "points"` in `"verified"`: what the page's own
money is called. That name is part of what the money is, so choose it before the page is first published.

- **Beginning.** The page's owner says in the page how much there is to be. It is all theirs at first, and stays that much.
- **Whose it is.** Money belongs to a passkey and not to a device. A window of Tendriller's own (`/passkey/approve`, on the
  service's address) shows each transaction, read from its own bytes, and signs it. The page never gets the passkey.
- **Small payments.** People can set some aside for the device they are at, for 30 days. What fits is then paid without the
  window. The ledger lets the device have no more than that, whatever it signs, and it can be taken back from any device with
  the passkey.
- **Removing people.** The owner sees who is on the page and can remove somebody, on a sheet that says who. All their devices are
  out at once. Their money stays theirs, but they can't pay with it on the page until they are let back in.
- **Who is who.** People are paid once they said, on a sheet, which passkey is theirs. Whoever is to do so needs to write
  (`tendril page invite money --email … --role writer`).

An app that signs payments and has no topic of its own (`Pay` or `Account`) can't be a page. `pnpm ui page` says so.

## Components, themes, and fallback display

An app is drawn with Material UI (charts and trees included) or Radix UI (`@radix-ui/react-*`, lazy-loaded only when a page
uses it). If a component library ever fails to load or throws during render — or if a visitor opens the page with
`?fallback=1` — the tab automatically switches to a zero-library plain HTML fallback display while keeping every Guard
check active. Its colours, font and sizes can be the page's own:

```json
"verified": { "module": "Board", "topic": "tasks", "releases": "app", "theme": {
  "light": { "background": "#f6f6f5", "surface": "#ffffff", "text": "#191919", "textSecondary": "#575757", "primary": "#7b1fa2", "primaryContrast": "#ffffff", "error": "#c62828", "border": "#deddd9" },
  "dark": { "background": "#121212", "surface": "#1b1b1e", "text": "#f2f2f2", "textSecondary": "#b3b3b8", "primary": "#ce93d8", "primaryContrast": "#1a0b1e", "error": "#ef9a9a", "border": "#323238" },
  "fontStack": "system", "baseFontPx": 16, "radiusPx": 8 } }
```

`fontStack` is `system`, `editorial`, `mono` or `rounded`: fonts that a device has, since one that is loaded could draw other
letters than are written. Publishing ends with what is wrong if some text couldn't be read.

## Verifying the code the host serves

Every Tendriller release builds a canonical `platform-manifest.json` (`tendriller-platform-files/v1`) listing the
SHA-256 and byte length of every served platform file — `/_tendril/sdk/*` (the verified-page renderer
`kit-verified-page.mjs`, the verified Worker `kit-verified-worker.mjs` carrying the Guard, React, Material UI, and
shared chunks), `/_tendril/runtime/<id>/*`, `/_tendril/sw.js`,
`/_tendril/receipt-verifier.wasm`, `/verify/*`, optional runtime resources, and the exact hashes of the fixed inline
scripts injected by the host — along with the `sourceCommit`. That manifest's hash (`platformId`) and its public CAS
blob are signed into the Chronolog release log under `shell/tendriller-platform/files`, and the host serves the same
manifest at `/_tendril/platform-manifest.json` and reports `build.platformId` in `/api/readiness`.

Anyone can check a live host or a verified page against a pinned release log (or against a local reproducible build):

```sh
tendril verify https://tendriller.dev --channel-log-id <64-hex> --channel-url https://…/_tendril/log
tendril verify https://<page>.tendriller.site/ --require-verified-page --channel-log-id <64-hex> --channel-url https://…/_tendril/log
tendril verify --compare-build /path/to/tendriller --channel-log-id <64-hex> --channel-url https://…/_tendril/log
```

`tendril verify` fetches the signed manifest from the release log's CAS (never trusting the host to name its own log),
downloads every served platform file from the target origin and checks its SHA-256, and on a verified page also checks
that the HTML document contains only pure-JSON `window.__TENDRIL__` configuration, pinned inline scripts, and the
expected strict Content-Security-Policy.

## What it doesn't cover

- Checking from the CLI confirms what the host serves to you right now, not that a dishonest host couldn't serve
  different bytes to a single visitor's browser. Enforcing the same `shell/tendriller-platform/files` record inside the
  browser requires a browser extension (like Meta's Code Verify) or a browser standard such as WAICT; the signed
  manifest and `@tendriller/core/platform-manifest` validator are designed to feed those directly.
- Other people hold their own keys and can write to the log without the page. The rules hold for what they write; what is said
  here about what was pressed doesn't.
