# Verified pages

On a verified page, whatever is written to the log is what a proved app sends, and the device's Guard enforces that
every command carries the exact owner-authored `means` sentence that stood unobstructed in the sending place when the
gesture landed. The app is written in Lean with
[chronolog-ledger](https://github.com/werg/chronolog-ledger) (Spec 19), and its author proves what each command's
`means` sentence promises in terms of the log's or ledger's actual effect. The page's log checks that proof and
refuses a release without one.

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

The folder has `tendril.json` with `"verified": { "module", "topic", "releases" }` (or `"ledger": true` in place of
`"topic"` for a verified ledger app), and `verified/` with the app's rules (`rules.mjs`, omitted for ledger apps), what
each release is held to (`spec.json`), and the app with its proof (`app.release`). To release a new version, make the
folder again and publish. If the proof doesn't hold for this log, publishing ends with `release_refused`.

## What the page can't have

A verified page has no code of its own. `page.mjs`, `worker.mjs`, `domain.mjs`, `index.html`, and `worker`, `modules`, `copy` or
`publication` in `tendril.json` are refused with `verified_code`. The host also refuses a publication with any file but JSON,
images and fonts.

The document, its script and the Worker are Tendriller's, and the page's Content-Security-Policy lets no other script run. The
Worker hosts the Guard (and ships the Rattle-proved `guard.wasm`) and gives the tab only the app's own calls (`open`,
`did`, `close`, `confirm`, `cancel`, `propose`), so code in the tab can't write to a topic, bind one or change who is a
member. Every sending place (`action`, `form`, `input`, `sheet`) is populated directly from the owner's `means` sentence
and verified against visual occlusion, CSS text injection, synthetic events, and dwell manipulation before the Guard
will emit a command.

## Components, styling and Library Packs

An app is drawn through a hash-pinned Library Pack named in `tendril.json`:

```json
"verified": { "module": "Board", "topic": "tasks", "releases": "app", "pack": "mui" }
```

Supported packs are `"mui"` (Material UI + React Aria, the default), `"radix-tailwind"` (WAI-ARIA + CSS design tokens),
and `"safe-mode"` (minimal deterministic HTML fallback). The app, its Guard, and its proof are identical across every
pack, and a user can run a device-locally verified alternative UI over any of them without publisher rights on the log.

Apps may apply open visual styling outside sending places and validated WCAG AA themes; sending places forbid custom
fonts, background images, and CSS pseudo-element text (`::before`/`::after`) so the words the Guard checks are the exact
words the person sees.

## Verifying the code the host serves

Every Tendriller release builds a canonical `platform-manifest.json` (`tendriller-platform-files/v1`) listing the
SHA-256 and byte length of every served platform file — `/_tendril/sdk/*` (the verified-page renderer, Worker, React,
React Aria, Material UI, Radix+Tailwind pack, `guard.wasm`, and shared chunks), `/_tendril/runtime/<id>/*`, `/_tendril/sw.js`,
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
- Other people hold their own keys and can write to the log without the page. The rules (and freshness preconditions)
  hold for what they write; the promise about what was pressed doesn't.
