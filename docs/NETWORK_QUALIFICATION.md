# Network qualification lab

This lab uses a disposable Linux Docker network namespace. It never changes the
host firewall, publishes a host port, or touches permanent reviewer/idle-soak
processes. `NET_ADMIN` is granted only to that container. Run it on a disposable
CI worker if local Docker policy prohibits that capability.

```sh
node --test test/e2e/network-qualification/*.test.mjs
docker build -t tendriller-network-lab:playwright-1.65 test/e2e/network-qualification
node test/e2e/network-qualification/run.mjs --output /absolute/new-evidence-directory
node test/e2e/network-qualification/run.mjs --browser-controls --output /absolute/new-browser-evidence-directory
```

The lab mounts a Node into its Linux container. It uses the Node running the command when that is
an official Linux build. A distribution's Node that loads a shared libnode (Debian/Ubuntu's
`nodejs`), or a macOS Node, cannot start there; the lab then uses the official Node pinned in
`scripts/sea-node.json`, downloaded once into `.cache/node-downloads/` and checked against its
pinned SHA-256 on every run. `--node-binary` names another official Linux build.

The packet-control probe exercises real IPv4 **and** IPv6 UDP echo before,
during, and after an OUTPUT firewall block. DNS remains permitted, and real TCP
echo must continue during the block. Real `tc netem` qdiscs on `lo` and `eth0` apply
60 ms delay and 1% random loss. The probe requires an observed delayed TCP
exchange and removes its own rules. Noble's iproute2 has no netem seed option;
loss selection is stochastic. This covers local host and outgoing reflexive paths
in the default single-bridge Docker namespace; custom multi-interface layouts are
not qualified. UDP blocking is deterministic. Unsupported IPv6,
firewall, qdisc or Docker privileges fail the probe rather than produce a pass.
Local defaults cap the entire container at one CPU and 1 GiB RAM, with no
additional swap allowance. Heavy qualification normally runs in remote CI, which
explicitly selects `--cpus 2 --memory-mib 2048`. Resource values are bounded and
recorded in `run.json`; the runner never silently increases them. A large local
suite may exceed its small default cap: use remote CI rather than starting
parallel labs on a shared workstation. Containers use `--rm`, have a
`com.tendriller.network-lab=true` ownership label, and are removed on normal exit,
errors, interruption, and deadline. The packet probe is bounded to 90 seconds.
The image is based on a digest-pinned Playwright image. The selected Node binary
is mounted read-only; its actual version is recorded.

`control-probe.json` is **packet-controls-only** evidence. It does not qualify
application recovery. A successful UDP block is not evidence of NAT behaviour.

Application integration consumes a restored immutable first-app kit and verifies
its source, composition, runtime and archive hashes using the maintained
first-app verifier. It must not rebuild release bytes. A page's data path is its
log service: the browser and the native agent each sync with it, and it relays
their live signals (requests, photo analysis). Each profile faults the browser's
way to that service, then requires the two devices to converge through it.

With a clean restored graph, run the complete suite once against the same
retained test application:

```sh
node test/e2e/network-qualification/run.mjs --artifact-root /absolute/qualified-root --profile suite --output /absolute/new-application-evidence-directory
```

Available individual profiles are `offline`, `impaired`, `freeze`, `background`,
and `idle`. The complete ordinary first-app qualification runs first with all
existing assertions, then the selected faults run before native shutdown.

- **offline** partitions the browser from application TCP port 8790 and takes it
  offline. The browser still saves a note (stored and accepted on this device,
  not settled), and the agent cannot see it. Once restored, both devices sync
  again and the offline note reaches the agent and is settled.
- **impaired** shapes the browser's traffic and requires the same work through it.
- **freeze** freezes the page and requires it to sync again on resume.
- **background** hides the page; a signal request still answers and the agent's
  note reaches the hidden page's notes without replacing the document.
- **idle** requires zero host requests and zero relay bytes over a closed window:
  sessions keep one signal watch open and sync on the service's pushed notices
  of new facts instead of polling.

"Synced" means the agent reports a fresh sync with no error, the browser is ready
to author, and a new agent note reaches the browser. Every supported profile then
requires native and browser commands, remote materialized reads, exact retained
operation IDs settled by the log service, real signal request/reply and encrypted
PNG sensor evidence, then reload and further application work. Work must reach
the log service and add zero bytes to the old host relay. The PNG and native
inference result are deterministic fixtures, not physical camera/model-provider
qualification. DevTools control remains accessible so restoration does not depend
on a healthy application connection. A profile that cannot actually
background/freeze the browser fails qualification.
The lab uses an owned headed Chromium under Xvfb. It attaches to its ephemeral
default context with `connectOverCDP({noDefaults:true})`, because ordinary
Playwright focus emulation can suppress visibility and freeze transitions. Actual
freeze/resume event handlers and paused timer counts are checked by the browser
control probe. The lab creates no persistent browser profile.

`.github/workflows/network-controls.yml` runs unit and real control probes on
changes. `.github/workflows/network-qualification.yml` is the application CI job:
`service.yml` calls it after `artifacts` and requires its success before publication.
It receives the exact product `source` and artifact job's `manifest_sha256`.
Alternatively dispatch it with the artifact run ID, exact source and manifest hash.
It restores that run's `public-packages`,
binds the manifest source, and runs `--profile suite`; it never builds product
bytes. Harness checkout source and restored product source are distinct. The
graph must include the recovery API before this required gate can succeed.
Both workflows are unprivileged and receive no deployment credentials.

Application execution is bounded to 25 minutes plus the requested idle interval
for each selected profile (six intervals for `suite`).
`--idle-ms` selects an exact requested observation duration (default 15000,
minimum 1000, maximum 48 hours) for each profile. Reports retain actual elapsed
time and all overruns. Do not run a long suite on the existing 48-hour observer;
use a new output directory and the independent lab container.

For an independent 48-hour local lab, first require a successful short `suite`
against the exact frozen graph, then use `--profile idle --idle-ms 172800000` in a
separate one-shot unit. Use `Restart=no`, no boot enablement and a unique output
directory: the runner refuses an existing output directory, so a manual restart
cannot silently recreate the application. Freeze separate harness/dependency and
release copies before starting; preserve their hashes and unit configuration.
This lab does not resume an interrupted idle segment or reuse the live soak.
`run.json` records the observer PID, container name, requested profile/duration,
Node/entry hashes, resource bounds and verified product source, runtime,
composition, manifest and package hashes. `network-progress.json` records the
actual idle start/planned end, baseline counters and elapsed observer liveness
every minute. These progress writes are local file operations, with no app,
transport or host-counter polling. Counters are measured only at the closed
segment endpoints; an interrupted segment stays incomplete. Final evidence
retains nonzero endpoints, exact deltas and elapsed overruns even on failure.

Browser offline/online, CDP freeze/resume and background-page cases qualify those
browser mechanisms only. Mobile viewport/network emulation does not qualify a
physical mobile radio handover or operating-system sleep. Hardware/carrier cases
remain explicitly unsupported until separately exercised.

The background profile performs real work before restoring the foreground: a
five-second signal request/reply and a native command whose note must reach the
hidden page's notes within fifteen seconds, without navigation. The page's host
requests during hidden work are recorded. The normal DOM check follows foreground
restoration, so paused hidden painting is not treated as replication failure.

An idle segment starts after application work settles, the native setup watch
reports ready, and the host has received no request for two seconds (the requests
waited out are kept as evidence). Counter snapshots
must share one epoch and be monotonic. Its exact host-request and relay-payload
deltas must both be zero; no overrun is subtracted. A short observed segment does
not establish long-idle behavior. Model turns are `null` when not observed;
network silence does not prove no internal kernel work, provider work, or future
conversation wake. Timeline records contain UTC receipt times, fixed phase/event
labels and bounded numeric counters only, capped at 256 with a dropped count.
URLs, peer identifiers, tokens and application data are discarded. A stop-request
marker precedes interruption so shutdown activity cannot silently enter a claimed
closed idle segment. Historical 48-hour soak evidence is independent and untouched.
