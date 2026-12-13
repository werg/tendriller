# Desktop peer qualification

Run these commands from Tendriller with Chromium installed for the pinned Playwright version. Use Node 24. Build again after changing shared kit helpers. The fixture copies the Desktop template from source and installs its dependencies from the archives.

```sh
npm run build:artifacts
npm run test:desktop-peers
npm run test:desktop-peers -- direct life calc
```

Each integration scenario creates a new packed HTTPS service, page log, agent and browser profiles on loopback. A writer signs in using a separate account and key from the owner. The direct case admits the writer to the live channel and observes native RTCDataChannel sends. Other shared edits travel through the signed log and converge on browser replicas. The runner never writes to the public demo. Loopback exercises the actual protocol but cannot establish connectivity across arbitrary NATs.

| Case | What to check |
| --- | --- |
| layout | Check canvas and footer bounds at wide and phone widths without a service. |
| direct | Join the same Paint window on both devices. A stroke crosses the data channel before release. Leaving previews still allows durable edits. Compare pixels after reload. Join the terminal and data explorer and take turns writing. |
| shell | Switch writers across Python and the shell, change directory, append to a file and reopen. Check both transcripts for duplicate commands and failed folds. |
| life | Clear Life, seed a glider, take a browser offline while advancing the board and continue from that device. |
| calc | Keep a typed Calc formula through an incoming edit, apply it, reopen, export a CSV and read it from the other browser. |
| piskel | Hold a real submission at the UI boundary. Merge different pixels, undo only the local edit, conflict on one pixel and recover the local version. |
| nethack | Start a character, alternate turns, reload at a narrow width, then verify the hidden game loads only on selection and resumes at the same turn. |
| pi | Answer Pi from a scripted OpenAI-compatible endpoint the test serves and check the Pi terminal layout, file write and second transcript. No paid inference. |
| startup | Hold configuration during a private puzzle edit, then release it. Check handoff, duplicate-launch prevention and private use during a permanent room failure. |

The runner writes TAP logs, failure screenshots and results to a unique folder in `test-results/`. Failures do not suppress later scenarios. Missing, skipped and empty suites fail the run. Set `DESKTOP_E2E_PORT` to an unused port for a second runner. To compare a compatible upstream peer archive with the default pinned session, repeat the same cases with an absolute `DESKTOP_TEST_SESSION` path and keep both reports.

## Diagnosing a stalled interaction

Compare the two screenshots and the final `[replica]` lines. Each reports pending writes, interrupted domains and the finality of the authority and OS domains (`session.finality(domain)`). A locally accepted input stays provisional until an anchor statement covers it; the interaction itself never waits for that. A data channel can show an unfinished stroke before either side has a signed operation. The direct test checks native traffic, an unchanged committed shape count during the drag, subsequent saved history and the reopened picture.

A signed-in guest can write to a public page without holding a member role. New shared desktop processes opt into guest delivery and computation only when the room admits guest writes to `procs`. The process rule named `anyone` still requires the log to admit the operation. Signals and forks keep their previous permissions. Promoting a private process with the room-writers option keeps control restricted to members. Existing processes retain the permissions recorded at spawn. Reopen a new instance to test a different policy. Guest editing alone does not grant live channel membership.
