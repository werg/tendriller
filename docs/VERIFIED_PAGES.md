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

It has a task board, and under it what its owner does to the page ([below](#what-its-owner-does-in-the-page)). `verified-money` is a page with money of its own ([Money](#money)), and its settings are what the page and
its money are called:

```sh
tendril page new club --template verified-money --param title="Our club" --param currency=points
```

For an app of your own, write it in Lean with `@chronolog/ui` (its README says how) and make the folder:

```sh
npx chronolog-ui page Tasks <workspace>/pages/board
tendril page new board --name "Tasks"
tendril page publish board --init     # the first time; then without --init
```

The folder has `tendril.json` with `"verified": { "module", "topic", "releases" }` (plus optional `"theme"`, `"currency"` for an app with money, and `"owner": true` for one without that has its owner's acts in it), and
`verified/` with the app's rules (`rules.mjs`), what each release is held to (`spec.json`), and the app with its proof
(`app.release`). To release a new version, make the folder again and publish. If the proof doesn't hold for this log,
publishing ends with `release_refused`. A Tendriller update that brings another version of the app language needs a new release
of each app too: until then the page says what its app lacks.

### New versions

`tendril page publish` binds the page's rules and releases the app in one go, for whoever may bind topics. Somebody who may only
write hands a version in instead:

```sh
tendril page publish money --hand-in
```

A page made from a template runs the template's app. Run `tendril page eject money` first, so that the page has files of its own
to change.

The page's log checks nothing yet, and the page stays as it is. Where the app has
[its owner's acts](#what-its-owner-does-in-the-page), the owner sees there that a version waits, with who handed it in, and lets it in or turns it down. The sheet for that gives two numbers: the version's, and that of the
words that it is held to. The command prints the same two for whoever handed it in, so compare them in another way than on
the page. The sheet also says if the words change, that is, what the page's sheets say of each act. That is the one thing for
which the topic is bound anew. Then the log checks the proof, as with any release, and if it doesn't hold the page stays as it was.

What the numbers don't say is whether the new words are true to what they do. That is proved where the version is made
(`same_effect`), and an owner who wants to see it makes the folder from the same source and compares. A version for another build of
the app language can't be let in that way. Publish it.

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

## What its owner does in the page

`verified-board`, `verified-money` and every app with `Owner.beside` or `Keeper` in it (the README of `@chronolog/ui`)
let the page's administrators do this in the app itself, each act on a sheet that says who and what. Nobody else sees any of it. An
app without money says `"owner": true` in `"verified"` for it, and `chronolog-ui page` writes that. On any other verified page these
acts are done with `tendril page invite`, `tendril page publish` and in Home.

- **People.** Whoever may let others in sees who is on the page. They can make somebody an administrator, let them edit or only
  read, and remove them, each on a sheet that says who and what. It holds for all devices of that person at once, with one
  exception: a device that came by signing in alone does no more than write until somebody confirms that it is theirs. The page says
  so then, but can't confirm a device yet. Nobody can do it to
  themselves or to the page's creator, so the page always keeps an administrator. A role that comes from a Home's list, from
  owning the page or from an organization is changed there, and the page says so. On a page with money, whoever is removed keeps
  theirs, but can't pay with it on the page until they are let back in.
- **Invitations.** They also make links, for one, ten or a hundred people and for a day, a week or a month. The sheet says that
  whoever has the link can join, and as what. The link is shown once, to whoever made it, and isn't in the log. The list
  has each one that still lets people in, and takes it back.
- **New versions.** One that somebody handed in waits there ([New versions](#new-versions)).

## Money

An app can have a ledger beside its topic (`Ui.Together` in chronolog-ledger; `formal/pay/Money.lean` is one that is ready to
use, and `formal/pay/README.md` says how these are built). `pnpm ui page Money <workspace>/pages/money`, run in chronolog-ledger, makes it, with `"currency": "points"` in `"verified"`: what the page's own
money is called. That name is part of what the money is, so choose it before the page is first published.

- **Beginning.** The page's owner says in the page how much there is to be. It is all theirs at first, and stays that much.
- **Whose it is.** Money belongs to a passkey and not to a device. A window of Tendriller's own (`/passkey/approve`, on a
  host of its own if the service has one, else on the service's address) shows each transaction, read from its own bytes, and signs it. The page never gets the passkey.
- **A daily limit.** With their passkey, people can let the device they are at pay by itself: up to so much a day, for 30 days,
  out of what they put in for that. A payment that fits goes out at once, without the window. The ledger lets no more go in a
  day, whatever the device signs. The page lists each device that can pay so, with what is left today. Any device with the
  passkey can end one, or take back everything that was put in. A day ends at midnight UTC.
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
`/verify/*`, the approval window `/passkey/approve`, optional runtime resources, and the exact hashes of the fixed inline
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
expected strict Content-Security-Policy. The document of a visit that signs in may also have the one script that takes
the sign-in code out of the address.

### In the browser

Three things check the code that a browser itself gets, all against the same signed list:

- **The extension** ([Tendriller code check](https://github.com/werg/tendriller/blob/main/extension/README.md)) reads the release log that you pin. In Firefox
  it holds back every document and script until its bytes match, and blocks what doesn't. In Chrome it can only compare second copies.
- **WAICT.** Verified pages, and the approval window on the service's address, are served with `Integrity-Policy-WAICT-v1`, which names a list of the hashes of
  all platform scripts and WebAssembly (`/_tendril/waict/…`). A browser that knows the draft compares what it runs with it. For now it only reports
  and remembers nothing. The list comes from the host, so this finds files changed on their way, and not a dishonest host.
- **WEBCAT.** An approval window on a host of its own can be enrolled there, with a manifest that the host's owner signs. WEBCAT's extension then
  refuses any other code on that host ([how to set it up](DEPLOYMENT_GUIDE.md#the-approval-windows-own-host)).

## What it doesn't cover

- Checking from the CLI confirms what the host serves to you right now, not that a dishonest host couldn't serve
  different bytes to a single visitor's browser. Only what checks [in the browser](#in-the-browser) sees those, and for that it has to be
  installed.
- WAICT does not cover images, since people upload their own, nor the service worker of a page that shares its origin (`/s/…`).
- Other people hold their own keys and can write to the log without the page. The rules hold for what they write; what is said
  here about what was pressed doesn't.
