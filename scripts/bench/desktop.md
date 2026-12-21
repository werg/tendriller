# Local Desktop interaction benchmarks

Use Node 24, the packed dist archives and installed OS images. Use disposable data. A local host accepts anonymous writes. Run from the Tendriller checkout.

```sh
node scripts/bench/desktop-host.mjs --port 19875 --local-terminal
```

For a persistent project, use `tendril up demo --port 19875 --json` instead. Run `tendril bench demo --peers 16 --workers 4 --scenario all --out /tmp/terminal.json` for the native suite. This writes into the named local project and ignores the selected context. Use `--json` to send the full report to stdout. Use the project's workspace and URL for the lower-level benchmarks. `tendril down demo` preserves data across runs.

For the temporary fixture, wait for WORKSPACE and READY. Reuse this process across runs. Enter redeploy for template changes or quit to delete the fixture. The initial image fill takes minutes on a cold host. A page reload reuses that work. Restart with rebuilt packages when changing the runtime or reducer.

In a second terminal, set DIR to the printed WORKSPACE and URL to READY. The preload configures the fixture certificate and loopback transport.

```sh
node --import "$DIR/../local-network.mjs" scripts/bench/desktop-native.mjs \
  --workspace "$DIR" --scenario all --peers 16 --workers 4 --runs 1 --out /tmp/terminal.json
node scripts/bench/desktop-interactions.mjs --url "$URL" --scenario shared-nano --out /tmp/browser.json
```

Choose shell for echo, pwd, listing, reads, pipeline, write, append, readback, removal, expected error and recovery. Choose nano for launch, typing, resize, exit prompt, explicit cancellation, write prompt, save and exit. Choose bc for arithmetic, assignment, continued state and exit. Use ls for a minimal control. The default all runs shell, Nano and bc in sequence. Use --runs to repeat on the same connections. Successful native runs close their own window unless --keep is set. Saved files, journal entries and history remain in the fixture. Failures leave the window available for inspection.

Run `tendril bench demo --scenario python --peers 2 --workers 2 --out python.json` separately to check Python startup, assignment, a division error, recovery with the saved variable and clean exit. Each step’s `readerTraffic` counts requests since setup or the preceding observation, including background catch-up. `readerTotalTraffic` includes `readerSetupTraffic`. The benchmark fails if read-only clients submit entries or upload content. Timings measure shared state visibility and exclude browser painting and local keystroke echo.

- One native writer attaches to the local workspace owner. By default each independent reader has its own temporary member identity, store, pushed host connection and native peer links. Use `--transport guest` to measure the host-only path. Use an isolated local project because the P2P run grants and removes temporary memberships. Readers in one worker share an event loop and compiled builtins. Zero workers shares the writer event loop. Zero peers gives a writer baseline.
- attachMs and connectMs are setup. Each operation starts before submission. submitMs, materializedMs and writerMs are cumulative. The last includes receipt or process validation. Each peerMs value ends when that client reads the expected journal row or process step and output. p50Ms, p95Ms and lastMs describe readers for that single operation. At 16 readers p95 is the slowest. A missing result or wrong output fails the run.
- clientCpuMs includes all harness threads. writerLoopMaxMs samples the writer event loop at 20 ms resolution. These exclude host and workspace agent CPU. Record machine load, room history, cold versus warm and browser activity. A single slow observation cannot establish causation.
- The browser runner uses visible xterm rows to measure the editor. It also covers startup, shared-ls, private-ls, private-nano, replay, game and app launch. Keep the native run and browser run separate for attribution. Use separate rooms when another person is testing.

### Shared editing

For interactive debugging, use the [integrated shell](../../docs/tools/CLI.md#run-a-shared-chronolog-os-terminal). Pass the printed WORKSPACE directory to `tendril --workspace "$DIR" --page desktop shell`. Use `--local-bridge` on the host to try the checkout OS bridge without rebuilding the packed engine.

Use --local-terminal on the host to load the working tree's xterm, provisional process and operation helpers. To measure a local preview followed by a shared commit, run

```sh
node scripts/bench/desktop-interactions.mjs --url "$URL" --scenario shared-staged-nano --workspace "$DIR" --out /tmp/preview.json
```

This scenario writes a uniquely named scratch file. It measures typing, the save prompt, cancellation and save through process exit. It checks that the editor is still on its initial shared step at the destination prompt, then reads the saved text back in the shell. With --workspace it also waits for an independent guest to read exactly the saved content. The peerSavedMs clock starts before Enter. Closing the browser immediately after a local success can strand an undelivered edit. Use the independent native clients for peer delivery measurements.

### CLI save and exit

Run from the checkout with current built kit helpers and a disposable local project.

```sh
node tools/cli/bin/tendril.mjs up cli-test --port 19875 --json
node tools/cli/bin/tendril.mjs bench cli-test --scenario cli-nano --peers 20 --workers 4 --runs 4 --out /tmp/cli-nano.json
node tools/cli/bin/tendril.mjs down cli-test
```

This runs the CLI's actual `commandJob` on an in-memory 100 × 24 terminal with a unique filename each time. It excludes shell startup, OS terminal rendering and human pauses. `launchMs` ends at Nano readiness. `echoMs`, `promptMs` and `destinationMs` time synchronous output for typing, Ctrl-X and Y. Missing local feedback fails the run.

For each `cli-nano-save-exit` sample the shared clock starts just before Enter. `submitMs`, `materializedMs` and the operation IDs refer to the final CLI submission. `cliExitMs` ends at the job's return. The writer and each independent reader must observe both a successful process exit and the exact saved line including its newline. The readers can still be catching up with launch. Each entry in `launchStages`, `inputStages` and `stages` records a call's offset from launch, first typing or Enter respectively, and its own duration. A capability query can overlap Enter. Use the IDs to match simulation, submission and materialization.

For a one-second visibility target, check each sample’s `p95Ms` against 1000, and report setup, local prompts and writer time separately. A reader that has yet to see the new process-tree binding stays on the observation clock. A failed operation or a missing observation fails the run. The report retains the partial observations, last observed process status and interrupted fold reasons on timeout. `directReaders` counts readers that received the measured fact over a peer link. Service catch-up can race that delivery.

### Reusing a local image

Desktop host starts from a copy of a filled host's image store when an earlier host with the same admitted roots left one in `.cache/host-images/<key>` (scripts/lib/fixture-host-images.mjs; the Desktop browser e2e uses the same copies). The copy holds only the shared image store and the Desktop's assets, never accounts, page references, logs or signing keys; each file is checked against its recorded SHA-256 as it is copied, and the host must then answer that it holds every admitted root whole, or the standard fill provides the rest and the set is saved again. Use `--cold-images` to exercise the full image upload. Two copies are kept; delete that directory to reclaim disk.

For a runtime update, use a disposable checkout with the desired Chronolog packages and run `npm run build:artifacts` before starting the host. A template redeploy preserves the existing bindings. Check the bound programs from the native client with

```sh
node --import "$DIR/../local-network.mjs" scripts/bench/desktop-native.mjs \
  --workspace "$DIR" --scenario guards --peers 2 --workers 2 --out /tmp/guards.json
```

This requires both new reducer capabilities. It checks a sibling write, conflicting input, a stale file, atomic rollback and continued interaction. It creates scratch files and a bc job in the local fixture. Use higher peer counts to profile delivery separately.

## Shared visibility targets

Run against a disposable, running project. The checked-in targets are goals in milliseconds. An over-budget run exits unsuccessfully and keeps the report. Repeat with the same project and workload when comparing changes.

```sh
for peers in 2 8 16 32 64; do
  tendril bench demo --peers "$peers" --workers 4 --scenario all --runs 3 \
    --budget scripts/bench/desktop-targets.json --out "visibility-$peers.json"
done
```

The first run on these connections uses the cold overrides. Named steps take precedence. Setup budgets can limit `attachMs` and `connectMs`. Each sample separates submission, materialization, verification and independent visibility. `verifyMs` is the part of writer time after materialization. The `readerTrace` entries include background activity. The first socket message can belong to another operation. Reader and writer intervals overlap, so avoid adding them. Use the matching reader query to decide when the change was visible. For a local comparison, pass `--reader-root` to the underlying desktop-native script with a trusted alternate installation of the reader packages. This leaves the writer and shipping dependencies unchanged.
