# Desktop peer qualification

Run these commands from Tendriller with Chromium installed for the pinned Playwright version. Use Node 24. Build again after changing shared kit helpers. The fixture copies the Desktop template from source and installs its dependencies from the archives.

```sh
npm run build:artifacts
node scripts/desktop-e2e-ci.mjs run --variant life --out test-results/desktop-e2e-life
```

Each integration scenario creates a new packed HTTPS service, page log, agent and browser profiles on loopback. A writer signs in using a separate account and key from the owner. The direct case admits the writer to the live channel and observes native RTCDataChannel sends. Other shared edits travel through the signed log and converge on browser replicas. The runner never writes to the public demo. Loopback exercises the actual protocol but cannot establish connectivity across arbitrary NATs.

| Case | What to check |
| --- | --- |
| direct | Join the same Game of Life window on both devices. The pointer crosses the data channel as a cursor before any step is saved. Leaving previews still allows durable steps. Compare the board after reload. Join the Shared Terminal and write from the other device. |
| shell | Switch writers across Python and the shell, change directory, append to a file and reopen. Check both transcripts for duplicate commands and failed folds. |
| life | Clear Life, seed a glider, take a browser offline while advancing the board and continue from that device. |
| excalidraw | Hold a real submission at the UI boundary. Two peers add different shapes and both land. Undo only the local edit. Restyle one shape on both, keep the later edit for review and recover the local version. |
| nethack | Start a character, alternate turns, reload at a narrow width, then verify the hidden game loads only on selection and resumes at the same turn. |
| pi | Answer Pi from a scripted OpenAI-compatible endpoint the test serves and check the Pi terminal layout, file write and second transcript. No paid inference. |
| startup | Hold configuration during a private puzzle edit, then release it. Check handoff, duplicate-launch prevention and private use during a permanent room failure. |

The runner writes TAP logs, failure screenshots and the result to `--out`. Each run takes a free port, so several can run side by side. To compare a compatible upstream peer archive with the default pinned session, repeat the same cases with an absolute `DESKTOP_TEST_SESSION` path and keep both reports.

## The browser e2e matrix in CI

`.github/workflows/desktop-e2e.yml` runs `scripts/test/browser/desktop-wm-e2e.test.mjs` once per variant, and `desktop-canvas-layout.test.mjs`, each in its own job on main: nightly and on demand (`workflow_dispatch`). One flag selects a variant (the test reads exactly one `DESKTOP_*` variable; none is the default scenario). To run one as CI does, after `npm run build:artifacts`:

```sh
node scripts/desktop-e2e-ci.mjs inputs --variant notebook
node scripts/desktop-e2e-ci.mjs run --variant notebook --out test-results/desktop-e2e-notebook
```

| Variant | Flag | Scenario |
| --- | --- | --- |
| default | none | private shell, Shared Terminal, Game of Life, forks and promotion |
| notebook | `DESKTOP_NOTEBOOK` | merged cell edits, one shared kernel, a forked kernel |
| chess | `DESKTOP_CHESS` | shared moves, a refused concurrent move, a verified engine move, a fork |
| moderation | `DESKTOP_MODERATION` | who can do what, terminals for members, kick, ban with undo, unban |
| stopped | `DESKTOP_STOPPED` | a page stopped at a command: who sees it, who may take it back |
| anon | `DESKTOP_ANON` | anonymous collaboration, links, Invite and closing |
| fork | `DESKTOP_FORK` | a private fork of an earlier moment, back to shared, and putting the history bar away, on a desktop and a phone |
| coop | `DESKTOP_COOP` | co-op, admission, replay and disconnect |
| a11y | `DESKTOP_A11Y` | keyboard only, axe-core, 200% zoom and forced colours |
| mobile | `DESKTOP_MOBILE` | a phone: one window at a time, swipes and the key bar |
| direct | `DESKTOP_DIRECT` | direct previews, durable edits, reconnect |
| shell | `DESKTOP_SHELL` | one shell across two browsers |
| files | `DESKTOP_FILES` | a long paste arrives, a silent program pauses and goes on, and what a program writes from a terminal is saved, watched, left or private |
| life | `DESKTOP_LIFE` | Life offline, reconnect and take-over |
| excalidraw | `DESKTOP_GUI_RECONCILE` | merged drawings and a recovered conflict |
| nethack | `DESKTOP_DUNGEON` | a shared dungeon |
| pi | `DESKTOP_PI` | connecting an agent and a shared Pi terminal |
| startup | `DESKTOP_STARTUP` | private start, handoff, an unavailable workspace |
| canvas-layout | none (its own file) | the canvas, taskbar and history layout |

A variant passes only on positive evidence: the TAP summary exists, every test the file declares passed, none failed, was cancelled, skipped or left todo, the variant's own scenario is among the passes (a flag that stops selecting its scenario cannot pass as the default one), and the process exited 0. A run that never finished, a file that declares no test and a variant that never reported all fail. The jobs use the OS packages pinned in `test/artifacts/external.json` and installed into `node_modules`; no sibling `chronolog-os` checkout is used, and the `inputs` step fails if the runtime would resolve from anywhere else. Each job's summary names the workflow step or scenario step it failed in, the last job lists every variant, and a failing job keeps its log, TAP and failure screenshots for seven days (`desktop-e2e-<variant>`). A new variant goes in `VARIANTS` in `scripts/desktop-e2e-ci.mjs` and in the workflow's matrix.

## Writing and reviewing a Desktop e2e step

Five kinds of test bug have made scenarios fail with nothing wrong in the Desktop. The helpers in `scripts/test/browser/desktop-terminal.mjs` and `desktop-windows.mjs` do the right thing by default; use them rather than a new ad hoc wait.

1. **Wait for the program's output, not for the command you typed.** The terminal echoes the command after its prompt, so a wait for text the command itself contains is met before the program ran. Match a whole output row: `waitForOutputLine(screen, 'ready-1')`, or `runInTerminal(page, win, 'cmd && echo done', 'done')`, which types the command and waits for a row that is exactly `done`. Have the command print something its own text does not spell as a whole row.
2. **Act only on a window that is shown.** A window that is off the stage or hidden pauses its app until it is shown, so reading it waits forever or reads stale state. `showWindow(page, id, title)` brings a window on stage (from its own tab, the taskbar or the stack menu); call it for the window you are about to act on, for a collaborator's as well as your own.
3. **Compare rendered text with rendered text.** `innerText` and `textContent` differ by layout line breaks and hidden text. Use `innerText` on both sides: `expectSameRenderedText(source, target)` polls until two locators render the same text, and `toContainText(text, { useInnerText: true })` pairs a read `innerText` with an assertion that would otherwise use `textContent`.
4. **Read a dialog once and always close it.** A dialog left open by a failed read is the next step's stale dialog, and a retry that reads the old one passes or fails on yesterday's content. `withDialog(open, read, close?)` closes it however the read ends (the read's failure wins over a failing close); open it fresh on every try and read inside the callback rather than holding its locator. A failed read closes its dialog, so a failure screenshot shows the page after it; the error carries what the read saw.
5. **Another person's new window may not land on your stage.** While you use the stage a collaborator's window goes to your taskbar with a notice (`docs/tutorial/templates/desktop/stage-arrivals.mjs`; at most two windows on the stage, one on a phone). Assert that it is on stage or in the taskbar, then `showWindow` the one you act on; do not wait for it to appear on stage.

When a scenario fails in a way that points at the Desktop, rule these five out first by looking at the failing step's wait or read.

## Diagnosing a stalled interaction

Compare the two screenshots and the final `[replica]` lines. Each reports pending writes, interrupted domains and the finality of the authority and OS domains (`session.finality(domain)`). A locally accepted input stays provisional until an anchor statement covers it; the interaction itself never waits for that. A data channel can show a peer's cursor before either side has a signed operation. The direct test checks native traffic, the saved cell and step, and the reopened board.

A signed-in guest can write to a public page without holding a member role. When the room admits guest writes to `procs`, new shared desktop processes let guests type into them, run their steps and fork them, and only a process's owner or an administrator ends it (`roomProcessPermissions`). A terminal's interrupt keys (^C, ^\) are typed input, so whoever may type into a process may interrupt it; SIGTERM, SIGKILL and closing its window stay with the signal rule. Otherwise all four stay with members. The process rule named `anyone` still requires the log to admit the operation. Sharing a private process (the `room` option) gives the copy the same rules. Existing processes retain the permissions recorded at spawn. Reopen a new instance to test a different policy. Guest editing alone does not grant live channel membership.
