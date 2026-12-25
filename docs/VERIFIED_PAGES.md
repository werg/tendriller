# Verified pages

On a verified page, whatever is written to the log is what a proved app sends. The app is written in Lean with
[chronolog-ledger](https://github.com/werg/chronolog-ledger), and its author proves what each change means in terms of what
stood on the screen and what somebody pressed. The page's log checks that proof and refuses a release without one.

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

The folder has `tendril.json` with `"verified": { "module", "topic", "releases" }`, and `verified/` with the app's rules
(`rules.mjs`), what each release is held to (`spec.json`), and the app with its proof (`app.release`). To release a new version,
make the folder again and publish. If the proof doesn't hold for this log, publishing ends with `release_refused`.

## What the page can't have

A verified page has no code of its own. `page.mjs`, `worker.mjs`, `domain.mjs`, `index.html`, and `worker`, `modules`, `copy` or
`publication` in `tendril.json` are refused with `verified_code`. The host also refuses a publication with any file but JSON,
images and fonts.

The document, its script and the Worker are Tendriller's, and the page's Content-Security-Policy lets no other script run. The
Worker gives the tab only the app's own calls, so code in the tab can't write to a topic, bind one or change who is a member. It could still
act as if somebody had pressed something, which is why no other script may run there.

## Components and libraries

An app is made of the components of a catalogue. Name the library that draws them in `tendril.json`:

```json
"verified": { "module": "Board", "topic": "tasks", "releases": "app", "components": "material" }
```

`"aria"` is React Aria, and what a page has that names none. `"material"` is Material UI. The app and its proof are the same with either.

The libraries are trusted. The code that joins them to the catalogue is in chronolog-ledger, where a check refuses it if it reaches
the document, the network, another component or an event's element, makes code of a text, or says that somebody did something when
nobody did. A page can't bring a library of its own: another one is added there, with that check and the tests in a browser.
For a component of your own, put it together in Lean out of those in the catalogue.

## What it doesn't cover

- The host delivers Tendriller's code, so you trust it for that.
- Members, access and releases are the owner's, and go through the `tendril` program, not through a proved app.
- Other people hold their own keys and can write to the log without the page. The rules hold for what they write; the promise
  about what was pressed doesn't.
- Apps over a ledger can't be pages here yet.
