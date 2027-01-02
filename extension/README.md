# Tendriller code check

A browser extension that compares the code a Tendriller host serves with the platform's signed release log
(`shell/tendriller-platform/files`, [Verified pages](../docs/VERIFIED_PAGES.md#verifying-the-code-the-host-serves)) and shows the result in
the toolbar, where no page can draw. It is `tendril verify` for the copy that *your* browser gets.

You pin the release log in the settings: its ID and its address. Get them from whoever runs the log, never from the site you want to check.
A build can bring a pin of its own. Without a pin, nothing is verified.

## What the toolbar says

| Badge | Meaning |
| :-- | :-- |
| ✓ | **Verified.** Firefox only. The document, its policy and every platform file it needs were the signed ones, and the log confirmed the release within the last ten minutes |
| ≈ | **Weaker check.** Chrome's best answer: second copies of the files match |
| … | Something that has to be seen hasn't been yet |
| ? | Not checked, or not wholly: no pin, no answer from the log, a page of its author's own code, a page from a saved copy, or a document that looks other than this extension knows |
| ! | Something is not the signed release. Firefox blocked it. Chrome can't |

## What is checked

**Firefox** holds back every document, script, Worker script and WebAssembly file of the configured hosts that is the platform's or is for a
verified page. It compares the decoded bytes that the page would get (`webRequest.filterResponseData`), and lets go only what matches.

- A **verified page**'s document is judged by `verifyVerifiedDocument`, as in the CLI: pure-JSON configuration, pinned inline scripts, the exact
  Content-Security-Policy. The extension also notices text and styles that a host adds around the app.
- The **approval window** (`/passkey/approve`, and `/` on a host of its own) is held to its digest and to its policy (`contract/approval-document.ts`).
- `/verify/` is held to its digest.
- On **any other page** only the platform's files are compared. Files of another platform release are let through there.
- A verified page's **service worker is not installed**, since it would answer later loads from storage that nothing can read on the way. Such a page
  doesn't open offline or get notifications while the extension checks it. If one is installed already, the badge is `?`, and "Load again from the
  network and check" in the popup removes it.

**Chrome** lets no extension read the code that ran. There the extension reads the policy that came with the document and the scripts that stand in
the open page, and fetches a second copy of each platform file the page loaded, without your cookies. A host could serve the two differently. So it never says
"verified", and it blocks nothing.

## What is not checked

- Code that a page makes while it runs, from `data:` or `blob:` addresses, such as the app's own Worker on a verified page. It never comes as a
  response. The signed code that starts it has to check it.
- A page's title, its settings and which log it opens. They come from the host.
- A host can serve an ordinary page where a verified one was. The badge is then `?`, so look at it.
- A small window without a toolbar, such as the approval window, shows no badge. Firefox still blocks in it.
- Private windows, until you allow the extension there. Tabs opened before the extension started, until they are loaded again.
- Other extensions, which can change a page after the check, and the browser itself.

Right after a deployment, and until its release is signed and final in the log, its files are not the signed ones, and Firefox blocks them.

All signatures are the release log's own, checked by `@chronolog/peer-session`. The extension adds no signature scheme, and compares by SHA-256.

## Build and test

```sh
TENDRIL_RELEASE_CHANNEL_LOG_ID=<64-hex> TENDRIL_RELEASE_CHANNEL_URL=https://…/_tendril/log node extension/build.ts
npm run test:extension
npm run typecheck
```

The pin is optional. Load `extension/dist/firefox/manifest.json` at `about:debugging`, or the folder `extension/dist/chrome` at `chrome://extensions`.
Browsers take only numbers as a version: `0.3.0-rc.17` becomes `0.3.0.17`, which they hold to be newer than `0.3.0`.

`src/verdict.ts` decides what the toolbar says. `src/documents.ts` and `src/files.ts` compare, `src/release.ts` holds the release, which
`src/platform-release.ts` reads with the same code as the CLI (`contract/platform-release.ts`), `src/tabs.ts` the
state of each tab, and `src/firefox.ts` and `src/chrome.ts` are the two browsers.
